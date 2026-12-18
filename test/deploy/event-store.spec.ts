import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryEventStore } from "../../deploy/event-store";

// Every message built here serializes to the same number of bytes (n is one digit).
const msg = (n: number): JSONRPCMessage => ({
	jsonrpc: "2.0",
	method: "notifications/message",
	params: { n },
});
const MSG_BYTES = new TextEncoder().encode(JSON.stringify(msg(0))).length;

// Replays from lastEventId; returns the stream the client is reattached to and the IDs sent.
const replay = async (store: InMemoryEventStore, lastEventId: string) => {
	const sent: string[] = [];
	const streamId = await store.replayEventsAfter(lastEventId, {
		send: async (eventId) => {
			sent.push(eventId);
		},
	});
	return { streamId, sent };
};

describe("InMemoryEventStore", () => {
	const roomy = { maxBytes: 1024 * 1024, maxAgeMs: 60_000 };

	afterEach(() => {
		vi.useRealTimers();
	});

	it("replays only the same stream's later events, in order", async () => {
		const store = new InMemoryEventStore(roomy);
		const a0 = await store.storeEvent("_GET_stream", msg(0));
		const b0 = await store.storeEvent("req-1", msg(1));
		const a1 = await store.storeEvent("_GET_stream", msg(2));
		const b1 = await store.storeEvent("req-1", msg(3));
		const a2 = await store.storeEvent("_GET_stream", msg(4));

		expect(await replay(store, a0)).toEqual({
			streamId: "_GET_stream",
			sent: [a1, a2],
		});
		expect(await replay(store, b0)).toEqual({ streamId: "req-1", sent: [b1] });
		expect(await replay(store, a2)).toEqual({
			streamId: "_GET_stream",
			sent: [],
		});
	});

	it("reattaches to the stream after the last event seen has aged out", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const store = new InMemoryEventStore({ ...roomy, maxAgeMs: 1000 });
		const lastSeen = await store.storeEvent("req-1", msg(0));
		await store.storeEvent("req-1", msg(1)); // missed, but will age out too
		vi.setSystemTime(900);
		const kept = await store.storeEvent("req-1", msg(2));
		vi.setSystemTime(1500); // the first two are now older than maxAgeMs; `kept` is not

		expect(await replay(store, lastSeen)).toEqual({
			streamId: "req-1",
			sent: [kept],
		});
	});

	it("reattaches a stream that has nothing left to replay", async () => {
		// A tool call's stream often holds only the SDK's priming event until the response. If that
		// event is dropped, resuming must still reattach the stream so a later response arrives.
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const store = new InMemoryEventStore({ ...roomy, maxAgeMs: 1000 });
		const priming = await store.storeEvent("req-1", {} as JSONRPCMessage);
		vi.setSystemTime(5000);

		expect(await replay(store, priming)).toEqual({
			streamId: "req-1",
			sent: [],
		});
	});

	it("reattaches to the stream after the byte budget pushed the last event seen out", async () => {
		const store = new InMemoryEventStore({ ...roomy, maxBytes: 2 * MSG_BYTES });
		const ids: string[] = [];
		for (let n = 0; n < 4; n++) {
			ids.push(await store.storeEvent("req-1", msg(n)));
		}

		// Only the last two fit in the budget.
		expect(await replay(store, ids[0])).toEqual({
			streamId: "req-1",
			sent: [ids[2], ids[3]],
		});
	});

	it("skips a message bigger than the budget without evicting others, and its ID still resumes", async () => {
		const store = new InMemoryEventStore({ ...roomy, maxBytes: 3 * MSG_BYTES });
		const first = await store.storeEvent("req-1", msg(0));
		const before = await store.storeEvent("req-1", msg(1));
		const huge = await store.storeEvent("req-1", {
			jsonrpc: "2.0",
			method: "notifications/message",
			params: { blob: "x".repeat(4 * MSG_BYTES) },
		});
		const after = await store.storeEvent("req-1", msg(2));

		expect(await replay(store, first)).toEqual({
			streamId: "req-1",
			sent: [before, after],
		});
		expect(await replay(store, huge)).toEqual({
			streamId: "req-1",
			sent: [after],
		});
	});

	it.each(["", "garbage", "req-1", "_0", "req-1_01", "req-1_-1", "req-1_99"])(
		"refuses to resume from %j, which it never handed out",
		async (eventId) => {
			const store = new InMemoryEventStore(roomy);
			await store.storeEvent("req-1", msg(0));

			await expect(replay(store, eventId)).rejects.toThrow("Cannot resume");
		},
	);
});
