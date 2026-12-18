import express, { Request, Response } from 'express';
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryEventStore } from './event-store.js';
import cors from 'cors';
import { MCPServer } from '../src/servers/mcp-server';
import { getSessionInfo as fetchSessionInfo } from '../src/services/clients/thoughtspot-client';
import type { ClientContext } from '../src/services/types';

/**
 * This example server demonstrates backwards compatibility with:
 * 2. The Streamable HTTP transport (protocol version 2025-03-26)
 *
 * It maintains a single MCP server instance but exposes two transport options:
 * - /mcp: The new Streamable HTTP endpoint (supports GET/POST/DELETE)
 */

// The ThoughtSpot instance this server is bound to; the startup guard below ensures it's set.
const INSTANCE_URL = process.env.THOUGHTSPOT_INSTANCE_URL as string;

// Limits that keep memory bounded, each overridable via env.
const envInt = (name: string, fallback: number): number => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};
const MAX_SESSIONS = envInt("MCP_MAX_SESSIONS", 1000);
const MAX_SESSIONS_PER_USER = envInt("MCP_MAX_SESSIONS_PER_USER", 20);
const SESSION_IDLE_TTL_MS = envInt("MCP_SESSION_IDLE_TTL_MS", 4 * 60 * 60 * 1000); // 4 hours
const SESSION_SWEEP_INTERVAL_MS = envInt("MCP_SESSION_SWEEP_INTERVAL_MS", 60 * 1000); // 1 minute
const EVENT_STORE_MAX_BYTES = envInt("MCP_EVENT_STORE_MAX_BYTES", 256 * 1024); // 256 KB per session
const EVENT_REPLAY_WINDOW_MS = envInt("MCP_EVENT_REPLAY_WINDOW_MS", 5 * 60 * 1000); // 5 minutes

const getServer = async (accessToken: string) => {
    const server = new MCPServer({
        props: {
            accessToken: accessToken,
            instanceUrl: INSTANCE_URL,
            clientName: {
                clientId: 'express-mcp-server',
                clientName: 'Express MCP Server',
                registrationDate: Date.now()
            }
        }
    });
    await server.init();
    return server;
}

const getAccessTokenFromAuthorizationHeader = (authorizationHeader: string) => {
    if (!authorizationHeader) {
        throw new Error("Authorization header not found");
    }

    const accessToken = authorizationHeader.split(" ")[1];
    if (!accessToken) {
        throw new Error("Access token not found in authorization header");
    }
    return accessToken;
}

// The token's user ID, or undefined if the token is invalid. Check this before creating
// a session: MCPServer.init() ignores auth failures.
const getTokenUserId = async (accessToken: string): Promise<string | undefined> => {
    // Only instanceUrl + token matter for the preauth check.
    const ctx: ClientContext = {
        instanceUrl: INSTANCE_URL,
        token: accessToken,
        tenantId: "",
        orgId: "",
        userId: "",
    };
    try {
        const info = await fetchSessionInfo(ctx);
        return info?.userGUID || undefined;
    } catch (error) {
        console.error("Access token validation failed:", error);
        return undefined;
    }
}


// Create Express application
const app = express();
app.use(express.json());

// Configure CORS to expose Mcp-Session-Id header for browser-based clients
app.use(cors({
    origin: '*', // Allow all origins - adjust as needed for production
    exposedHeaders: ['Mcp-Session-Id']
}));

// Store transports by session ID
const transports: Record<string, StreamableHTTPServerTransport | SSEServerTransport> = {};

// Owner, token hash and last-seen time of every session, including ones still starting up.
const sessions = new Map<string, { userId: string; tokenHash: Buffer; lastSeen: number }>();
const touchSession = (sessionId: string): void => {
    const session = sessions.get(sessionId);
    if (session) session.lastSeen = Date.now();
};

const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

// True if the request carries the token the session was created with.
const tokenMatchesSession = (sessionId: string, authorizationHeader: string | undefined): boolean => {
    const session = sessions.get(sessionId);
    const token = authorizationHeader?.split(" ")[1];
    return Boolean(session && token && timingSafeEqual(session.tokenHash, hashToken(token)));
};

// Log only a prefix of a session ID, never the full value.
const sessionPrefix = (sessionId: string): string => `${sessionId.slice(0, 8)}…`;

// A user's session count, and their least recently used session that has finished starting.
const getUserSessions = (userId: string): { count: number; leastRecentlyUsed?: string } => {
    let count = 0;
    let leastRecentlyUsed: string | undefined;
    let oldestSeen = Infinity;
    for (const [sessionId, session] of sessions) {
        if (session.userId !== userId) continue;
        count++;
        if (transports[sessionId] && session.lastSeen < oldestSeen) {
            leastRecentlyUsed = sessionId;
            oldestSeen = session.lastSeen;
        }
    }
    return { count, leastRecentlyUsed };
};

// Close and forget a session. It leaves both maps right away, before the close finishes.
const dropSession = async (sessionId: string): Promise<void> => {
    const transport = transports[sessionId];
    delete transports[sessionId];
    sessions.delete(sessionId);
    try {
        await transport?.close();
    } catch (error) {
        console.error(`Error closing transport for session ${sessionPrefix(sessionId)}:`, error);
    }
};

// Evict idle sessions on a timer; unref() so it never keeps the process alive.
setInterval(() => {
    const now = Date.now();
    for (const [sessionId, { lastSeen }] of sessions) {
        if (now - lastSeen > SESSION_IDLE_TTL_MS) {
            console.log(`Evicting idle session ${sessionPrefix(sessionId)}`);
            void dropSession(sessionId);
        }
    }
}, SESSION_SWEEP_INTERVAL_MS).unref();

//=============================================================================
// STREAMABLE HTTP TRANSPORT (PROTOCOL VERSION 2025-03-26)
//=============================================================================

// Handle all MCP Streamable HTTP requests (GET, POST, DELETE) on a single endpoint
app.all('/mcp', async (req: Request, res: Response) => {
    console.log(`Received ${req.method} request to /mcp`);

    // Slot reserved for a new session; released in `finally` if setup fails.
    let reservedSessionId: string | undefined;
    try {
        // Check for existing session ID
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        let transport: StreamableHTTPServerTransport;

        // Every request must carry the token its session was created with; a missing or
        // different token is treated like an unknown session (404 below).
        if (sessionId && transports[sessionId] && tokenMatchesSession(sessionId, req.headers['authorization'])) {
            // Check if the transport is of the correct type
            const existingTransport = transports[sessionId];
            if (existingTransport instanceof StreamableHTTPServerTransport) {
                // Reuse existing transport
                transport = existingTransport;
                touchSession(sessionId);
            } else {
                // Transport exists but is not a StreamableHTTPServerTransport (could be SSEServerTransport)
                res.status(400).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Bad Request: Session exists but uses a different transport protocol',
                    },
                    id: null,
                });
                return;
            }
        } else if (!sessionId && req.method === 'POST' && isInitializeRequest(req.body)) {
            // Authenticate before allocating anything for the session.
            let accessToken: string;
            try {
                accessToken = getAccessTokenFromAuthorizationHeader(req.headers['authorization'] as string);
            } catch {
                res.status(401).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Unauthorized: missing access token',
                    },
                    id: null,
                });
                return;
            }

            const userId = await getTokenUserId(accessToken);
            if (!userId) {
                res.status(401).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Unauthorized: invalid or expired access token',
                    },
                    id: null,
                });
                return;
            }

            // No await between checking the limits and reserving a slot, so concurrent
            // requests can't all get past the checks at once.
            const { count, leastRecentlyUsed } = getUserSessions(userId);
            if (count >= MAX_SESSIONS_PER_USER) {
                // At the per-user limit: make room by closing the user's least recently used session.
                if (!leastRecentlyUsed) {
                    // All of the user's sessions are still starting; nothing to close yet.
                    res.status(429).json({
                        jsonrpc: '2.0',
                        error: {
                            code: -32000,
                            message: 'Too many sessions starting for this user, try again shortly',
                        },
                        id: null,
                    });
                    return;
                }
                console.log(`Closing session ${sessionPrefix(leastRecentlyUsed)}: user reached the ${MAX_SESSIONS_PER_USER}-session limit`);
                void dropSession(leastRecentlyUsed);
            }
            if (sessions.size >= MAX_SESSIONS) {
                res.status(503).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Server at capacity: too many active sessions, try again later',
                    },
                    id: null,
                });
                return;
            }
            const newSessionId = randomUUID();
            sessions.set(newSessionId, { userId, tokenHash: hashToken(accessToken), lastSeen: Date.now() });
            reservedSessionId = newSessionId;

            const eventStore = new InMemoryEventStore({
                maxBytes: EVENT_STORE_MAX_BYTES,
                maxAgeMs: EVENT_REPLAY_WINDOW_MS,
            });
            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => newSessionId,
                eventStore, // Enable resumability
                onsessioninitialized: (sessionId) => {
                    // Store the transport by session ID when session is initialized
                    console.log(`StreamableHTTP session initialized with ID: ${sessionId}`);
                    transports[sessionId] = transport;
                }
            });

            // Set up onclose handler to clean up transport when closed
            transport.onclose = () => {
                const sid = transport.sessionId;
                if (sid && transports[sid]) {
                    console.log(`Transport closed for session ${sid}, removing from transports map`);
                    delete transports[sid];
                    sessions.delete(sid);
                }
            };

            // Connect the transport to the MCP server
            const server = await getServer(accessToken);
            await server.connect(transport);
        } else if (sessionId) {
            // Unknown or expired session, or the wrong token for it. Per the MCP spec, 404 tells
            // the client to start a new one.
            res.status(404).json({
                jsonrpc: '2.0',
                error: {
                    code: -32001,
                    message: 'Session not found',
                },
                id: null,
            });
            return;
        } else {
            // Invalid request - no session ID or not initialization request
            res.status(400).json({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided',
                },
                id: null,
            });
            return;
        }

        // Handle the request with the transport
        await transport.handleRequest(req, res, req.body);
    } catch (error: any) {
        console.error('Error handling MCP request:', error);
        if (!res.headersSent) {
            res.status(500).json({
                jsonrpc: '2.0',
                error: {
                    code: -32603,
                    message: error?.message || 'Internal server error',
                },
                id: null,
            });
        }
    } finally {
        // Release the reserved slot if the session never finished starting.
        if (reservedSessionId && !transports[reservedSessionId]) {
            sessions.delete(reservedSessionId);
        }
    }
});

app.use((err: any, req: Request, res: Response, next: Function) => {
    console.error(err.stack)
    res.status(500).json({
        jsonrpc: '2.0',
        error: {
            code: -32603,
            message: err?.message || 'Internal server error',
        },
        id: null,
    });
})


if (!process.env.THOUGHTSPOT_INSTANCE_URL) {
    throw new Error("THOUGHTSPOT_INSTANCE_URL environment variable is not set");
}

// Start the server
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
app.listen(PORT, () => {
    console.log(`MCP server listening on port ${PORT}`);
    console.log(`
==============================================
SUPPORTED TRANSPORT OPTIONS:

1. Streamable Http(Protocol version: 2025-03-26)
   Endpoint: /mcp
   Methods: GET, POST, DELETE
   Usage: 
     - Initialize with POST to /mcp
     - Establish SSE stream with GET to /mcp
     - Send requests with POST to /mcp
     - Terminate session with DELETE to /mcp

==============================================
`);
});

// Handle server shutdown
process.on('SIGINT', async () => {
    console.log('Shutting down server...');

    // Close all active transports to properly clean up resources
    for (const sessionId in transports) {
        try {
            console.log(`Closing transport for session ${sessionId}`);
            await transports[sessionId].close();
            delete transports[sessionId];
        } catch (error) {
            console.error(`Error closing transport for session ${sessionId}:`, error);
        }
    }
    console.log('Server shutdown complete');
    process.exit(0);
});