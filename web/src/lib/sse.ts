// A Server-Sent Events parser for fetch() streams (EventSource can't send an Authorization header).
// Feed it decoded text in whatever chunks the network delivers; it calls onEvent once per complete event.
// Follows the WHATWG event-stream rules: CRLF, LF or CR line endings, `:` comments, `field: value` with one optional
// space, multi-line data joined with "\n", events without data are dropped, the event name defaults to "message".

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

export class SseParser {
  private buf = '';
  private event = '';
  private data: string[] = [];
  private id: string | undefined;

  constructor(private onEvent: (e: SseEvent) => void) {}

  push(chunk: string) {
    this.buf += chunk;
    let start = 0;
    const b = this.buf;
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c !== '\n' && c !== '\r') continue;
      // A CR as the very last character might be the first half of a CRLF split across chunks: wait for more.
      if (c === '\r' && i + 1 >= b.length) break;
      this.line(b.slice(start, i));
      if (c === '\r' && b[i + 1] === '\n') i++;
      start = i + 1;
    }
    this.buf = b.slice(start);
  }

  /** The stream ended: an unterminated event is discarded, as the spec requires. */
  end() {
    this.buf = '';
    this.event = '';
    this.data = [];
  }

  private line(line: string) {
    if (line === '') {
      if (this.data.length) this.onEvent({ event: this.event || 'message', data: this.data.join('\n'), ...(this.id !== undefined ? { id: this.id } : {}) });
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return; // comment, e.g. ": ping"
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
    else if (field === 'id' && !value.includes('\0')) this.id = value;
    // "retry" and unknown fields are ignored: the client runs its own backoff.
  }
}
