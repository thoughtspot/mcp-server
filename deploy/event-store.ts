import { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { EventStore } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

type StoredEvent = { streamId: string; seq: number; message: JSONRPCMessage; size: number; storedAt: number };

/**
 * Per-session, in-memory store that lets a client resume a dropped SSE stream.
 * Keeps at most `maxBytes` (as JSON) and nothing older than `maxAgeMs`; oldest go first.
 *
 * IDs are `<streamId>_<seq>`, so a resume finds its stream even if that event was dropped.
 * getStreamIdForEventId() is left out on purpose: it turns on the SDK's 409, which blocks
 * resuming after a network drop.
 */
export class InMemoryEventStore implements EventStore {
    // Map keeps insertion order: oldest first, which is also seq order.
    private events = new Map<string, StoredEvent>();
    private totalBytes = 0;
    private nextSeq = 0;

    constructor(private readonly limits: { maxBytes: number; maxAgeMs: number }) {}

    async storeEvent(streamId: string, message: JSONRPCMessage): Promise<string> {
        const seq = this.nextSeq++;
        const eventId = `${streamId}_${seq}`;
        const size = Buffer.byteLength(JSON.stringify(message));
        // Larger than the whole budget: not kept, so never replayed.
        if (size <= this.limits.maxBytes) {
            this.events.set(eventId, { streamId, seq, message, size, storedAt: Date.now() });
            this.totalBytes += size;
        }
        this.prune();
        return eventId;
    }

    async replayEventsAfter(lastEventId: string,
        { send }: { send: (eventId: string, message: JSONRPCMessage) => Promise<void> }
    ): Promise<string> {
        const last = this.parseEventId(lastEventId);
        if (!last) {
            // The SDK answers 500, instead of opening a stream that never sends.
            throw new Error('Cannot resume: not an event ID from this session');
        }
        this.prune();
        // Resend this stream's later events. lastEventId itself may already be gone.
        for (const [eventId, { streamId, seq, message }] of this.events) {
            if (streamId === last.streamId && seq > last.seq) {
                await send(eventId, message);
            }
        }
        return last.streamId;
    }

    // Splits `<streamId>_<seq>` at the last "_" (`_GET_stream` contains some).
    // Undefined if it isn't in that format or the seq was never issued.
    private parseEventId(eventId: string): { streamId: string; seq: number } | undefined {
        const match = /^(.+)_(0|[1-9]\d*)$/.exec(eventId);
        if (!match) {
            return undefined;
        }
        const seq = Number(match[2]);
        return seq < this.nextSeq ? { streamId: match[1], seq } : undefined;
    }

    // Drop the oldest events until within both limits.
    private prune(): void {
        const cutoff = Date.now() - this.limits.maxAgeMs;
        for (const [eventId, event] of this.events) {
            if (this.totalBytes <= this.limits.maxBytes && event.storedAt >= cutoff) {
                break;
            }
            this.events.delete(eventId);
            this.totalBytes -= event.size;
        }
    }
}
