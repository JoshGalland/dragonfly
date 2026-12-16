import { For, Show } from 'solid-js';
import { BookOpen, ExternalLink, FileText } from 'lucide-solid';
import type { IssueDetail, IssueDoc } from '../lib/api';
import { ago, dateTime, label } from '../lib/format';
import { now } from '../lib/store';

/** Only http(s) links are rendered as links (the API accepts nothing else, but never trust stored data with an href). */
const safeUrl = (u: string | null) => (u && /^https?:\/\//i.test(u) ? u : null);

function DocItem(props: { doc: IssueDoc }) {
  const d = () => props.doc;
  return (
    <li class="flex min-w-0 gap-3 px-4 py-3">
      <span class="mt-0.5 shrink-0 text-ink-3">
        <Show when={safeUrl(d().url)} fallback={<FileText class="size-5" aria-hidden="true" />}>
          <BookOpen class="size-5" aria-hidden="true" />
        </Show>
      </span>
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Show when={safeUrl(d().url)} fallback={<span class="text-[15px] leading-snug font-medium break-words text-ink">{d().title}</span>}>
            {(u) => (
              <a
                href={u()}
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex min-w-0 items-baseline gap-1 text-[15px] leading-snug font-medium break-words text-accent-text hover:underline"
              >
                <span class="min-w-0 break-words">{d().title}</span>
                <ExternalLink class="size-3.5 shrink-0 self-center" aria-hidden="true" />
                <span class="sr-only">(opens in a new tab)</span>
              </a>
            )}
          </Show>
          <span class="rounded-full bg-fill px-2 py-0.5 text-[11px] font-semibold tracking-wide text-ink-2 uppercase">{label(d().kind)}</span>
        </div>
        <Show when={d().path}>
          <code class="mt-1 block font-mono text-[12.5px] break-all text-ink-2">{d().path}</code>
        </Show>
        <Show when={d().note}>
          <p class="mt-1 text-sm break-words whitespace-pre-wrap text-ink-2">{d().note}</p>
        </Show>
        <p class="mt-1 text-xs text-ink-3">
          {d().added_by} · <span title={dateTime(d().added_at)}>{ago(d().added_at, now())}</span>
        </p>
      </div>
    </li>
  );
}

/** Documentation written or updated for the issue: links and repo paths. */
export function IssueDocs(props: { issue: IssueDetail }) {
  return (
    <section aria-labelledby="docs-h" class="flex flex-col gap-3">
      <h2 id="docs-h" class="flex items-center gap-2 px-1 text-[17px] font-semibold">
        <BookOpen class="size-4.5 text-ink-3" aria-hidden="true" />
        Documentation <span class="text-ink-3 tabular-nums">{props.issue.docs.length}</span>
      </h2>
      <Show
        when={props.issue.docs.length}
        fallback={<p class="px-1 text-[15px] text-ink-3">No documentation linked. Agents link docs they write or update with add_doc.</p>}
      >
        <ul class="divide-y divide-line overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line">
          <For each={props.issue.docs}>{(d) => <DocItem doc={d} />}</For>
        </ul>
      </Show>
    </section>
  );
}
