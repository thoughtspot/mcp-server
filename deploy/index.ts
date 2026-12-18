import express, { Request, Response } from 'express';
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryEventStore } from './event-store.js';
import cors from 'cors';
import { MCPServer } from '../src/servers/mcp-server';
import { getSessionInfo as fetchSessionInfo } from '../src/services/clients/thoughtspot-client';
import { type ClientContext, ThoughtSpotApiError } from '../src/services/types';

/**
 * Self-hosted MCP server on /mcp (Streamable HTTP). One MCPServer per session, tied to the
 * token it started with. Sessions are capped and closed when idle (limits below).
 */

// URL of the ThoughtSpot instance to connect to. Required: the server won't start without it
const INSTANCE_URL = process.env.THOUGHTSPOT_INSTANCE_URL as string;

// Limits, overridable via env. Missing, non-numeric or non-positive values use the default.
const envInt = (name: string, fallback: number): number => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};
const MAX_SESSIONS = envInt("MCP_MAX_SESSIONS", 1000);
const MAX_SESSIONS_PER_USER = envInt("MCP_MAX_SESSIONS_PER_USER", 20);
const SESSION_IDLE_TTL_MS = envInt("MCP_SESSION_IDLE_TTL_MS", 60 * 60 * 1000); // 1 hour
const SESSION_SWEEP_INTERVAL_MS = envInt("MCP_SESSION_SWEEP_INTERVAL_MS", 60 * 1000); // 1 minute
const EVENT_STORE_MAX_BYTES = envInt("MCP_EVENT_STORE_MAX_BYTES", 256 * 1024); // 256 KB per session
const EVENT_REPLAY_WINDOW_MS = envInt("MCP_EVENT_REPLAY_WINDOW_MS", 5 * 60 * 1000); // 5 minutes
const MAX_PENDING_TOKEN_CHECKS = envInt("MCP_MAX_PENDING_TOKEN_CHECKS", 100); // waiting on ThoughtSpot at once

// Give up on a token check after this and answer 503.
const TOKEN_CHECK_TIMEOUT_MS = 10 * 1000; // 10 seconds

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

type TokenCheck =
    | { ok: true; userId: string }
    | { ok: false; reason: "rejected" | "unavailable" | "busy" };

const TOKEN_CHECK_FAILURES = {
    rejected: [401, 'Unauthorized: invalid or expired access token'],
    unavailable: [503, 'Could not validate the access token with ThoughtSpot, try again later'],
    busy: [503, 'Too many access tokens being validated, try again shortly'],
} as const;

// Token checks waiting on ThoughtSpot
let pendingTokenChecks = 0;

// Asks ThoughtSpot who owns the token. Needed because MCPServer.init() doesn't fail on a bad one.
const checkToken = async (accessToken: string): Promise<TokenCheck> => {
    if (pendingTokenChecks >= MAX_PENDING_TOKEN_CHECKS) {
        return { ok: false, reason: "busy" };
    }
    // Only instanceUrl + token matter for the preauth check.
    const ctx: ClientContext = {
        instanceUrl: INSTANCE_URL,
        token: accessToken,
        tenantId: "",
        orgId: "",
        userId: "",
    };
    pendingTokenChecks++;
    try {
        const info = await fetchSessionInfo(ctx, { signal: AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS) });
        return info?.userGUID ? { ok: true, userId: info.userGUID } : { ok: false, reason: "rejected" };
    } catch (error) {
        if (error instanceof ThoughtSpotApiError) {
            if (error.status === 401 || error.status === 403) {
                return { ok: false, reason: "rejected" };
            }
            // Status only: the error also holds ThoughtSpot's response body.
            console.error(`Token check failed: ThoughtSpot returned status ${error.status}`);
        } else {
            console.error("Token check failed: no usable reply from ThoughtSpot:", error);
        }
        return { ok: false, reason: "unavailable" };
    } finally {
        pendingTokenChecks--;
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

// Each session's MCP connection (its transport), keyed by session ID. A session is added
// only once its initialize request succeeds; `sessions` below also has ones still starting.
const transports: Record<string, StreamableHTTPServerTransport | SSEServerTransport> = {};

// Every session, including ones still starting: owner, token hash, last request time.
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

// Short session ID for logs.
const sessionPrefix = (sessionId: string): string => `${sessionId.slice(0, 8)}…`;

// Counts a user's sessions and picks the longest-idle one to close if they're at the limit.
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

// Removes the session from both maps immediately, then closes it.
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

    // A new session's reserved slot; the finally block frees it if the session never starts.
    let reservedSessionId: string | undefined;
    try {
        // Check for existing session ID
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        let transport: StreamableHTTPServerTransport;

        // Requests must carry the session's original token; otherwise 404 below.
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

            const tokenCheck = await checkToken(accessToken);
            if (!tokenCheck.ok) {
                const [status, message] = TOKEN_CHECK_FAILURES[tokenCheck.reason];
                res.status(status).json({
                    jsonrpc: '2.0',
                    error: { code: -32000, message },
                    id: null,
                });
                return;
            }
            const { userId } = tokenCheck;

            // No await from here to sessions.set(), so concurrent requests can't all pass the limits.
            const { count, leastRecentlyUsed } = getUserSessions(userId);
            if (count >= MAX_SESSIONS_PER_USER) {
                // At the per-user limit: close their least recently used session.
                if (!leastRecentlyUsed) {
                    // All still starting, so none to close yet.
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

            // When the transport closes, forget the session in both maps.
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
            // Unknown, closed or evicted session, or wrong token. A 404 tells the client to start over.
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
            // No session and not an initialize. The Dockerfile HEALTHCHECK relies on this 400.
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