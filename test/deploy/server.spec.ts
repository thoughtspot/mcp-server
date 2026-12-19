import { type ChildProcess, spawn } from "node:child_process";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// Runs the real deploy server (deploy/index.ts) in a child process against a mock ThoughtSpot.
// Run with `npm run test:deploy`.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const CLOUDFLARE_STUB = path.join(HERE, "support/register-cloudflare-stub.mjs");

// Mock ThoughtSpot: /prism/preauth/info knows these tokens and returns 401 for any other;
// every other path returns 200 {}.
const USERS: Record<string, string> = {
	"token-alice": "user-alice",
	"token-bob": "user-bob",
};
let mockDelayMs = 0;
let tokenChecksReceived = 0;
let mockUrl = "";
const mock = http.createServer((req, res) => {
	if (req.url?.startsWith("/prism/preauth/info")) tokenChecksReceived++;
	setTimeout(() => {
		if (req.url?.startsWith("/prism/preauth/info")) {
			const token = req.headers.authorization?.split(" ")[1] ?? "";
			const userGUID = USERS[token];
			res.writeHead(userGUID ? 200 : 401, {
				"Content-Type": "application/json",
			});
			res.end(JSON.stringify(userGUID ? { info: { userGUID } } : {}));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end("{}");
	}, mockDelayMs);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const server = net.createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

const servers: ChildProcess[] = [];

// Ignore MCP_* limits from the developer's shell so each test starts from the defaults.
const baseEnv = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith("MCP_")),
);

// Starts deploy/index.ts with the given env and waits until it answers. Returns its /mcp URL.
async function startServer(
	env: Record<string, string> = {},
	instanceUrl = mockUrl,
): Promise<string> {
	const port = await freePort();
	const child = spawn(
		process.execPath,
		["--import", "tsx", "--import", CLOUDFLARE_STUB, "deploy/index.ts"],
		{
			cwd: ROOT,
			env: {
				...baseEnv,
				THOUGHTSPOT_INSTANCE_URL: instanceUrl,
				PORT: String(port),
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	servers.push(child);
	let output = "";
	child.stdout?.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		output += chunk;
	});

	const url = `http://127.0.0.1:${port}/mcp`;
	for (let i = 0; i < 150 && child.exitCode === null; i++) {
		try {
			await fetch(url);
			return url;
		} catch {
			await sleep(100);
		}
	}
	throw new Error(`deploy server didn't start:\n${output}`);
}

const stopServer = (child: ChildProcess) =>
	new Promise<void>((resolve) => {
		if (child.exitCode !== null) return resolve();
		child.once("exit", () => resolve());
		child.kill();
	});

type McpResponse = { status: number; sessionId?: string; message?: string };

async function post(
	url: string,
	body: unknown,
	headers: Record<string, string>,
): Promise<McpResponse> {
	const res = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify(body),
	});
	const text = await res.text();
	return {
		status: res.status,
		sessionId: res.headers.get("mcp-session-id") ?? undefined,
		message: res.status === 200 ? undefined : JSON.parse(text).error?.message,
	};
}

const auth = (token?: string): Record<string, string> =>
	token ? { authorization: `Bearer ${token}` } : {};

const initialize = (
	url: string,
	token?: string,
	headers: Record<string, string> = {},
) =>
	post(
		url,
		{
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "deploy-server-spec", version: "1" },
			},
		},
		{ ...auth(token), ...headers },
	);

const sessionHeaders = (sessionId: string, token?: string) => ({
	...auth(token),
	"mcp-session-id": sessionId,
	"mcp-protocol-version": "2025-03-26",
});

// Status of a tools/list call on an existing session.
const listTools = async (url: string, sessionId: string, token?: string) =>
	(
		await post(
			url,
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			sessionHeaders(sessionId, token),
		)
	).status;

const closeSession = async (url: string, sessionId: string, token?: string) =>
	(
		await fetch(url, {
			method: "DELETE",
			headers: sessionHeaders(sessionId, token),
		})
	).status;

const countStatuses = (responses: McpResponse[]) => {
	const counts: Record<number, number> = {};
	for (const { status } of responses)
		counts[status] = (counts[status] ?? 0) + 1;
	return counts;
};

// The distinct error messages among responses with this status.
const messagesWithStatus = (responses: McpResponse[], status: number) =>
	new Set(responses.filter((r) => r.status === status).map((r) => r.message));

// Each 503 has its own message, so tests can tell which limit turned a request away.
const AT_CAPACITY =
	"Server at capacity: too many active sessions, try again later";
const THOUGHTSPOT_UNAVAILABLE =
	"Could not validate the access token with ThoughtSpot, try again later";
const TOO_MANY_TOKEN_CHECKS =
	"Too many access tokens being validated, try again shortly";

describe("deploy server sessions and tokens", () => {
	beforeAll(async () => {
		await new Promise<void>((resolve) =>
			mock.listen(0, "127.0.0.1", () => resolve()),
		);
		mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map(stopServer));
		mockDelayMs = 0;
		tokenChecksReceived = 0;
	});

	afterAll(async () => {
		mock.closeAllConnections();
		await new Promise((resolve) => mock.close(resolve));
	});

	it("rejects initialize without a valid token, and rejected requests hold no session", async () => {
		const url = await startServer({ MCP_MAX_SESSIONS: "1" });

		const missing = await initialize(url);
		expect(missing).toMatchObject({
			status: 401,
			sessionId: undefined,
			message: "Unauthorized: missing access token",
		});
		const junk = await initialize(url, "junk-token");
		expect(junk).toMatchObject({
			status: 401,
			sessionId: undefined,
			message: "Unauthorized: invalid or expired access token",
		});

		// The only slot is still free for a valid token, and then full.
		expect((await initialize(url, "token-alice")).status).toBe(200);
		expect(await initialize(url, "token-bob")).toMatchObject({
			status: 503,
			message: AT_CAPACITY,
		});
	});

	it("asks ThoughtSpot for the session info once per new session", async () => {
		const url = await startServer();

		const { status, sessionId } = await initialize(url, "token-alice");
		expect(status).toBe(200);
		expect(await listTools(url, sessionId!, "token-alice")).toBe(200);
		expect(tokenChecksReceived).toBe(1);
	});

	it("answers 503, not 401, when ThoughtSpot can't be reached", async () => {
		const url = await startServer({}, `http://127.0.0.1:${await freePort()}`);

		expect(await initialize(url, "token-alice")).toMatchObject({
			status: 503,
			sessionId: undefined,
			message: THOUGHTSPOT_UNAVAILABLE,
		});
	});

	it("only accepts requests that carry the token the session was created with", async () => {
		const url = await startServer();
		const { sessionId } = await initialize(url, "token-alice");

		expect(await listTools(url, sessionId!, "token-alice")).toBe(200);
		expect(await listTools(url, sessionId!)).toBe(404);
		expect(await listTools(url, sessionId!, "token-bob")).toBe(404);
		expect(await listTools(url, sessionId!, "junk-token")).toBe(404);

		// Only the owner can close it.
		expect(await closeSession(url, sessionId!, "token-bob")).toBe(404);
		expect(await listTools(url, sessionId!, "token-alice")).toBe(200);
		expect(await closeSession(url, sessionId!, "token-alice")).toBe(200);
		expect(await listTools(url, sessionId!, "token-alice")).toBe(404);
	});

	it("at the per-user limit, closes that user's least recently used session", async () => {
		const url = await startServer({ MCP_MAX_SESSIONS_PER_USER: "2" });
		const first = (await initialize(url, "token-alice")).sessionId!;
		await sleep(5);
		const second = (await initialize(url, "token-alice")).sessionId!;
		await sleep(5);
		// Using the first session makes the second the least recently used.
		expect(await listTools(url, first, "token-alice")).toBe(200);

		const third = await initialize(url, "token-alice");
		expect(third.status).toBe(200);
		expect(await listTools(url, second, "token-alice")).toBe(404);
		expect(await listTools(url, first, "token-alice")).toBe(200);
		expect(await listTools(url, third.sessionId!, "token-alice")).toBe(200);

		// Other users are unaffected.
		expect((await initialize(url, "token-bob")).status).toBe(200);
	});

	it("holds the global session cap under concurrent initializes", async () => {
		mockDelayMs = 20; // so the token checks overlap
		const url = await startServer({ MCP_MAX_SESSIONS: "3" });

		const results = await Promise.all(
			Array.from({ length: 10 }, () => initialize(url, "token-alice")),
		);
		expect(countStatuses(results)).toEqual({ 200: 3, 503: 7 });
		expect(messagesWithStatus(results, 503)).toEqual(new Set([AT_CAPACITY]));
	});

	it("frees the reserved slot when a session fails to start", async () => {
		// Room for one session, so a single leaked slot would fill the server.
		const url = await startServer({ MCP_MAX_SESSIONS: "1" });

		// These requests are malformed on purpose: they pass the token check and the
		// session limits, so a slot is reserved, but the MCP SDK then refuses them (406)
		// because Accept lacks text/event-stream. The session never starts, so its slot
		// must be freed. If it weren't, the next request would get 503 instead of 406.
		for (let i = 0; i < 3; i++) {
			const failed = await initialize(url, "token-alice", {
				accept: "application/json",
			});
			expect(failed.status).toBe(406);
		}

		// All slots were freed, so a well-formed initialize still gets in.
		expect((await initialize(url, "token-alice")).status).toBe(200);
	});

	it("closes idle sessions; later requests to them get 404", async () => {
		const url = await startServer({
			MCP_SESSION_IDLE_TTL_MS: "500",
			MCP_SESSION_SWEEP_INTERVAL_MS: "100",
		});
		const { sessionId } = await initialize(url, "token-alice");
		expect(await listTools(url, sessionId!, "token-alice")).toBe(200);

		await sleep(1000);
		expect(await listTools(url, sessionId!, "token-alice")).toBe(404);
	});

	it("turns away token checks beyond MCP_MAX_PENDING_TOKEN_CHECKS without calling ThoughtSpot", async () => {
		mockDelayMs = 500; // keep the first checks waiting on ThoughtSpot
		const url = await startServer({ MCP_MAX_PENDING_TOKEN_CHECKS: "2" });

		const results = await Promise.all(
			Array.from({ length: 5 }, (_, i) => initialize(url, `junk-token-${i}`)),
		);
		expect(countStatuses(results)).toEqual({ 401: 2, 503: 3 });
		expect(messagesWithStatus(results, 503)).toEqual(
			new Set([TOO_MANY_TOKEN_CHECKS]),
		);
		expect(tokenChecksReceived).toBe(2);

		// Finished checks free their slots.
		mockDelayMs = 0;
		expect((await initialize(url, "token-alice")).status).toBe(200);
	});
});
