import { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { EventStore } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'node:crypto';

type StoredEvent = { streamId: string; message: JSONRPCMessage; size: number; storedAt: number };

/**
 * In-memory EventStore for resuming after a dropped connection. Keeps at most
 * `maxBytes` of messages, none older than `maxAgeMs`; the oldest go first.
 */
export class InMemoryEventStore implements EventStore {
    // A Map keeps insertion order, so iterating it is oldest-first.
    private events = new Map<string, StoredEvent>();
    private totalBytes = 0;

    constructor(private readonly limits: { maxBytes: number; maxAgeMs: number }) {}

    async storeEvent(streamId: string, message: JSONRPCMessage): Promise<string> {
        const eventId = `${streamId}_${randomUUID()}`;
        const size = Buffer.byteLength(JSON.stringify(message));
        // Too big to keep: still delivered, just not replayable.
        if (size <= this.limits.maxBytes) {
            this.events.set(eventId, { streamId, message, size, storedAt: Date.now() });
            this.totalBytes += size;
        }
        this.prune();
        return eventId;
    }

    async replayEventsAfter(lastEventId: string,
        { send }: { send: (eventId: string, message: JSONRPCMessage) => Promise<void> }
    ): Promise<string> {
        this.prune();
        const last = this.events.get(lastEventId);
        if (!last) {
            return '';
        }

        // Send this stream's events that came after lastEventId, in order.
        let found = false;
        for (const [eventId, { streamId, message }] of this.events) {
            if (streamId !== last.streamId) {
                continue;
            }
            if (found) {
                await send(eventId, message);
            } else if (eventId === lastEventId) {
                found = true;
            }
        }
        return last.streamId;
    }

    // Drop the oldest events until under both limits.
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
