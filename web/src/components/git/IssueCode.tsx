import { For, Show, createSignal } from 'solid-js';
import { A } from '@solidjs/router';
import { Check, Copy, GitBranch, GitCommitHorizontal } from 'lucide-solid';
import { type IssueDetail } from '../../lib/api';
import { ago, dateTime } from '../../lib/format';
import { now, toast } from '../../lib/store';
import { Group } from '../ui';
import { ChangeStateBadge, OutLink, PlusMinus } from './GitBits';

const COMMITS_SHOWN = 5;

/** The issue's code: its branch (with the command to work on it), its changes and the commits that name it. */
export function IssueCode(props: { issue: IssueDetail }) {
  const code = () => props.issue.code!;
  const [all, setAll] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const command = () => `dfly work ${props.issue.key}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command());
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast('Couldn’t copy; select the command instead', 'error');
    }
  };
  const commits = () => (all() ? code().commits : code().commits.slice(0, COMMITS_SHOWN));
  const nothing = () => !code().branches.length && !code().changes.length && !code().commits.length;
  return (
    <Group title="Code">
      <Show when={nothing()}>
        <p class="px-4 py-3 text-[15px] text-ink-3">No branch yet. Claiming the ticket makes one.</p>
      </Show>
      <For each={code().branches}>
        {(b) => (
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5" data-branch={b.name}>
            <GitBranch class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
            <span class="min-w-0 flex-1">
              <A href={`/git?repo=${b.repo_id}&tab=commits&ref=${encodeURIComponent(b.name)}&project=${encodeURIComponent(props.issue.project)}`} class="font-mono text-[13.5px] font-medium hover:underline">
                {b.name}
              </A>
              <span class="ml-2 text-[13px] text-ink-3">
                {b.repo}
                {b.archived_at ? ' · archived' : ''}
              </span>
            </span>
            <Show when={!b.archived_at}>
              <span class="inline-flex items-center gap-1 rounded-lg bg-fill py-0.5 pr-0.5 pl-2 font-mono text-[12px] text-ink-2">
                {command()}
                <button type="button" class="rounded-md p-1 hover:bg-fill-strong" onClick={() => void copy()} aria-label={`Copy ${command()}`}>
                  <Show when={copied()} fallback={<Copy class="size-3.5" aria-hidden="true" />}>
                    <Check class="size-3.5 text-emerald-600 dark:text-emerald-300" aria-hidden="true" />
                  </Show>
                </button>
              </span>
            </Show>
          </div>
        )}
      </For>
      <For each={code().changes}>
        {(c) => (
          <A href={`/git/changes/${c.id}`} class="flex items-start gap-3 px-4 py-2.5 hover:bg-fill/60" data-change={c.id}>
            <ChangeStateBadge state={c.state} class="mt-px" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-[15px]">
                <span class="font-mono text-ink-3">#{c.number}</span> {c.title}
              </span>
              <span class="block text-sm text-ink-2">{c.status_line}</span>
            </span>
            <span class="mt-0.5 hidden sm:block">
              <PlusMinus additions={c.additions} deletions={c.deletions} />
            </span>
          </A>
        )}
      </For>
      <Show when={code().commits.length}>
        <div class="px-4 py-2.5">
          <p class="mb-1 text-[13px] text-ink-3">Commits naming {props.issue.key}</p>
          <ul class="flex flex-col gap-1">
            <For each={commits()}>
              {(c) => (
                <li class="flex items-baseline gap-2 text-sm" data-commit={c.sha}>
                  <GitCommitHorizontal class="size-3.5 shrink-0 translate-y-0.5 text-ink-3" aria-hidden="true" />
                  <OutLink href={c.url} class="font-mono text-[12.5px]">
                    {c.sha.slice(0, 7)}
                  </OutLink>
                  <span class="min-w-0 flex-1 truncate">{c.message_head}</span>
                  <span class="shrink-0 text-xs text-ink-3" title={dateTime(c.committed_at)}>
                    {ago(c.committed_at, now())}
                  </span>
                </li>
              )}
            </For>
          </ul>
          <Show when={code().commits.length > COMMITS_SHOWN}>
            <button type="button" class="mt-1 text-[13px] font-medium text-accent-text hover:underline" onClick={() => setAll(!all())}>
              {all() ? 'Show fewer' : `Show all ${code().commits.length}`}
            </button>
          </Show>
        </div>
      </Show>
    </Group>
  );
}
