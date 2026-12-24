// What a text says that the page around it doesn't show (DF-57): agents are given the raw text, so whoever approves it
// reads that, with the parts the page leaves out or disguises marked.
import { For, Show } from 'solid-js';
import { EyeOff } from 'lucide-solid';
import { visible } from '../../lib/invisible';
import type { HiddenPart } from '../../lib/brain';

const KIND: Record<HiddenPart['kind'], string> = {
  link_definition: 'a link definition', link_title: 'a link title', link_target: 'where a link goes', fence_info: 'words after a code fence', image: 'an image', table_cell: 'a table cell past the last column',
  invisible: 'characters that show nothing or turn the text around', dropped: 'words the page leaves out',
};
const FIELD: Record<string, string> = { body: 'Text', title: 'Title', read_when: 'Read when', source: 'Source', tags: 'Tags' };

/** The text cut at the parts, each part marked. */
function pieces(text: string, parts: HiddenPart[]): { text: string; kind?: HiddenPart['kind'] }[] {
  const out: { text: string; kind?: HiddenPart['kind'] }[] = [];
  let at = 0;
  for (const p of [...parts].sort((a, b) => a.start - b.start)) {
    if (p.end <= at) continue;
    if (p.start > at) out.push({ text: text.slice(at, p.start) });
    out.push({ text: text.slice(Math.max(at, p.start), p.end), kind: p.kind });
    at = p.end;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

export function HiddenSource(props: { parts: HiddenPart[]; fields: Record<string, string> }) {
  const fields = () => [...new Set(props.parts.map((p) => p.field))].filter((f) => props.fields[f] !== undefined);
  const kinds = () => [...new Set(props.parts.map((p) => KIND[p.kind]))].join('; ');
  return (
    <Show when={props.parts.length}>
      <section class="rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200 dark:bg-amber-400/10 dark:ring-amber-400/20" data-testid="hidden-parts" aria-label="Text this page does not show">
        <h2 class="flex items-center gap-2 text-[15px] font-semibold">
          <EyeOff class="size-4 shrink-0 text-amber-800 dark:text-amber-200" aria-hidden="true" /> Agents are given text this page does not show
        </h2>
        <p class="mt-1 text-sm text-ink-2">Read it before you approve. Marked below: {kinds()}.</p>
        <For each={fields()}>
          {(f) => (
            <div class="mt-3">
              <p class="text-xs font-medium text-ink-3">{FIELD[f] ?? f}, as agents get it</p>
              <pre dir="ltr" class="mt-1 max-h-96 overflow-auto rounded-xl bg-surface p-3 font-mono text-[13px] break-words whitespace-pre-wrap text-ink ring-1 ring-line">
                <For each={pieces(props.fields[f]!, props.parts.filter((p) => p.field === f))}>
                  {(x) => (
                    <Show when={x.kind} fallback={visible(x.text)}>
                      <mark class="rounded bg-amber-200 px-0.5 font-semibold text-amber-950 dark:bg-amber-300 dark:text-amber-950" title={KIND[x.kind!]} data-hidden={x.kind}>
                        {visible(x.text)}
                      </mark>
                    </Show>
                  )}
                </For>
              </pre>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}
