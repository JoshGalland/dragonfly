// Search hits: text with matched words marked. Built from plain text and [start, end) ranges sent by the server, so
// nothing is ever parsed as HTML.
import { For } from 'solid-js';

export function splitRanges(text: string, ranges: readonly (readonly [number, number])[]): { text: string; hit: boolean }[] {
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const start = Math.max(at, Math.min(s, text.length));
    const end = Math.min(Math.max(e, start), text.length);
    if (start > at) out.push({ text: text.slice(at, start), hit: false });
    if (end > start) out.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}

export function Highlighted(props: { text: string; ranges?: readonly (readonly [number, number])[] }) {
  return (
    <For each={splitRanges(props.text, props.ranges ?? [])}>
      {(p) => (p.hit ? <mark class="rounded-sm bg-accent-soft px-px text-accent-text">{p.text}</mark> : <>{p.text}</>)}
    </For>
  );
}
