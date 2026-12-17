// In-process fan-out of chat writes to open SSE streams (GET /api/v1/chat/stream). Dragonfly is one process, so an
// EventEmitter is enough. Events carry ids only: each stream renders them for its own reader (reactions' "mine",
// issue_refs and unread counts differ per user) after checking the reader can see the channel.
import { EventEmitter } from 'node:events';
import { afterCommit } from './db.js';

export type ChatEvent =
  | { type: 'message' | 'message_updated'; channelId: number; messageId: number; /** The poster's Idempotency-Key, echoed to their own streams. */ clientKey?: string }
  /** Created, renamed, archived; with userId, a membership change that only that user hears about. */
  | { type: 'channel'; channelId: number; userId?: number }
  /** The user's own read marker moved (other tabs clear badges). */
  | { type: 'read'; channelId: number; userId: number; slug: string; lastReadId: number };

export interface StreamHandle {
  userId: number;
  close(): void;
}

/** Open streams per user before the oldest is closed. */
export const MAX_STREAMS_PER_USER = 10;

export class ChatHub {
  private emitter = new EventEmitter();
  private streams = new Map<number, StreamHandle[]>();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  /** Announce a write. Inside a transaction it waits for the commit (and is dropped on a rollback), so a stream never
   * renders a message that isn't there yet or never will be. */
  emit(e: ChatEvent) {
    afterCommit(() => this.emitter.emit('chat', e));
  }

  /** Listen to every chat event; returns the unsubscribe function. */
  subscribe(fn: (e: ChatEvent) => void): () => void {
    this.emitter.on('chat', fn);
    return () => void this.emitter.off('chat', fn);
  }

  /** Track an open stream; closes the user's oldest streams beyond the limit. */
  addStream(h: StreamHandle) {
    const list = this.streams.get(h.userId) ?? [];
    list.push(h);
    this.streams.set(h.userId, list);
    while (list.length > MAX_STREAMS_PER_USER) list.shift()!.close();
  }

  removeStream(h: StreamHandle) {
    const list = this.streams.get(h.userId);
    if (!list) return;
    const i = list.indexOf(h);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) this.streams.delete(h.userId);
  }

  streamCount(userId?: number) {
    if (userId !== undefined) return this.streams.get(userId)?.length ?? 0;
    let n = 0;
    for (const l of this.streams.values()) n += l.length;
    return n;
  }

  listenerCount() {
    return this.emitter.listenerCount('chat');
  }

  /** Close every open stream (server shutdown). */
  closeAll() {
    for (const list of [...this.streams.values()]) for (const h of [...list]) h.close();
  }
}
