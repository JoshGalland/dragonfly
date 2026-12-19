import { For, Show } from 'solid-js';
import { A } from '@solidjs/router';
import { Repeat } from 'lucide-solid';
import type { Issue, SearchMatch } from '../lib/api';
import { ago, label } from '../lib/format';
import { Highlighted } from './Highlight';
import { isAgent, now } from '../lib/store';
import { Avatar, ClaimBadge, PriorityBadge, SeverityBadge, StatusPill, Tag, TypeBadge } from './ui';
import { VerificationBadge } from './IssueTests';

export function Occurrences(props: { n: number }) {
  return (
    <Show when={props.n > 1}>
      <span class="inline-flex h-6 items-center gap-1 rounded-full bg-fill px-2 text-xs font-medium text-ink-2" title={`Seen ${props.n} times`}>
        <Repeat class="size-3.5" aria-hidden="true" />
        {props.n}×
      </span>
    </Show>
  );
}

export function IssueRow(props: { issue: Issue & { match?: SearchMatch }; onTag?: (t: string) => void; showProject?: boolean }) {
  const i = () => props.issue;
  const match = () => i().match;
  return (
    <div class="group relative flex gap-3 px-4 py-3.5 transition-colors hover:bg-fill/60">
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-1.5 text-xs text-ink-3">
          <span class="font-mono font-medium text-ink-2">{i().key}</span>
          <span aria-hidden="true">·</span>
          <span>
            <span class="sr-only">Updated </span>
            {ago(i().updated_at, now())}
          </span>
        </div>
        <A
          href={`/issues/${i().key}`}
          class="mt-0.5 line-clamp-2 text-[15px] leading-snug font-medium text-ink after:absolute after:inset-0 after:content-[''] focus-visible:outline-none group-has-[a:focus-visible]:after:rounded-xl group-has-[a:focus-visible]:after:outline-2 group-has-[a:focus-visible]:after:-outline-offset-2 group-has-[a:focus-visible]:after:outline-accent"
        >
          <Highlighted text={i().summary} ranges={match()?.summary} />
        </A>
        <Show when={match() && match()!.field !== 'summary'}>
          <p class="mt-1 line-clamp-2 text-[14px] leading-snug text-ink-2" data-snippet>
            <span class="mr-1 text-xs font-medium tracking-wide text-ink-3 uppercase">{match()!.field === 'note' ? 'Note' : label(match()!.field)}</span>
            <Highlighted text={match()!.snippet} ranges={match()!.highlights} />
          </p>
        </Show>
        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <StatusPill status={i().status} />
          <TypeBadge type={i().type} quiet />
          <SeverityBadge severity={i().severity} quiet />
          <PriorityBadge priority={i().priority} />
          <Show when={i().claim}>{(c) => <ClaimBadge claim={c()} now={now()} />}</Show>
          <Occurrences n={i().occurrences} />
          <Show when={i().verification && i().verification.state !== 'untested'}>
            <VerificationBadge verification={i().verification} />
          </Show>
          <For each={i().tags.slice(0, 3)}>
            {(t) => (
              <span class="relative z-10">
                <Tag name={t} onClick={props.onTag ? () => props.onTag!(t) : undefined} />
              </span>
            )}
          </For>
        </div>
      </div>
      <div class="flex shrink-0 flex-col items-end justify-between">
        <Avatar name={i().handler} agent={isAgent(i().handler)} />
      </div>
    </div>
  );
}
