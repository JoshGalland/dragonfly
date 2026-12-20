// Skill change proposals (DF-45) in lists: Waiting on you, the Skills page and a skill's own page. One row shows the
// kind, the skill, its scope, who proposed it and when, the reason (clamped) and the evidence tickets as links. The row
// opens the proposal page; the ticket links stay separate links (no link inside a link).
import { For, Show, createResource } from 'solid-js';
import { A } from '@solidjs/router';
import { Bot, ChevronRight, GitMerge, PencilLine, Plus, Archive, TriangleAlert } from 'lucide-solid';
import { ago, dateTime } from '../../lib/format';
import { now } from '../../lib/store';
import { KIND_TEXT, proposals, type ProposalKind } from '../../lib/proposals';
import { Group, cx } from '../ui';

export interface ProposalRowData {
  id: number;
  kind: ProposalKind;
  name: string;
  scope: 'global' | 'project';
  project: string | null;
  proposed_by: string;
  proposed_at: string;
  reason: string;
  evidence: string[];
  stale?: boolean;
  from_run?: { id: number; schedule: { id: number; name: string } | null } | null;
  state?: string;
}

const ICON: Record<ProposalKind, typeof Plus> = { create: Plus, edit: PencilLine, archive: Archive, merge: GitMerge };

export function KindBadge(props: { kind: ProposalKind; class?: string }) {
  return (
    <span class={cx('inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium', props.kind === 'archive' ? 'bg-fill text-ink-2' : 'bg-accent-soft text-accent-text', props.class)}>
      {KIND_TEXT[props.kind]}
    </span>
  );
}

/** Plain text of a reason, for a clamped preview (Markdown marks removed). */
const plain = (s: string) => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_#>]+/g, '').replace(/\s+/g, ' ').trim();

export function ProposalRow(props: { p: ProposalRowData; showScope?: boolean }) {
  const Icon = () => {
    const I = ICON[props.p.kind];
    return <I class="size-4.5" />;
  };
  return (
    <div class="relative flex items-start gap-3 px-4 py-3 transition-colors hover:bg-fill/60" data-proposal={props.p.id}>
      <span class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-fill text-ink-2" aria-hidden="true">
        <Icon />
      </span>
      <span class="min-w-0 flex-1">
        <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <A href={`/skills/proposals/${props.p.id}`} class="text-[15px] font-medium after:absolute after:inset-0 after:content-['']">
            <span class="sr-only">Proposal #{props.p.id}: </span>
            <span class="font-mono">{props.p.name}</span>
          </A>
          <KindBadge kind={props.p.kind} />
          <Show when={props.showScope !== false}>
            <span class="text-xs text-ink-3">{props.p.scope === 'global' ? 'Global' : props.p.project}</span>
          </Show>
          <Show when={props.p.stale}>
            <span class="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-800 dark:bg-amber-400/15 dark:text-amber-300">
              <TriangleAlert class="size-3" aria-hidden="true" /> Skill changed since
            </span>
          </Show>
        </span>
        <span class="block text-[13px] text-ink-3">
          <Show when={props.p.from_run} fallback={<>{props.p.proposed_by}</>}>
            <Bot class="mr-0.5 inline size-3.5 align-[-2px]" aria-hidden="true" />
            {props.p.proposed_by} ({props.p.from_run!.schedule?.name ?? `run ${props.p.from_run!.id}`})
          </Show>{' '}
          · #{props.p.id} · <span title={dateTime(props.p.proposed_at)}>{ago(props.p.proposed_at, now())}</span>
        </span>
        <span class="mt-1 line-clamp-2 block text-sm text-ink-2">{plain(props.p.reason)}</span>
        <Show when={props.p.evidence.length}>
          <span class="relative z-10 mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
            <span class="text-ink-3">Evidence</span>
            <For each={props.p.evidence}>
              {(k) => (
                <A href={`/issues/${k}`} class="rounded-md bg-fill px-1.5 py-0.5 font-mono text-ink-2 hover:text-accent-text hover:underline">
                  {k}
                </A>
              )}
            </For>
          </span>
        </Show>
      </span>
      <ChevronRight class="mt-1.5 size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
    </div>
  );
}

/**
 * Open proposals as a group: on the Skills page (every one you can see) and on a skill's page (those about it). Shows
 * nothing when there are none.
 */
export function ProposedChanges(props: { skill?: number; title?: string }) {
  const [res] = createResource(
    () => (props.skill === undefined ? 'all' : `skill:${props.skill}`),
    () => proposals.list({ state: 'open', ...(props.skill !== undefined ? { skill: props.skill } : {}) }),
  );
  const list = () => (res.error ? [] : (res()?.proposals ?? []));
  return (
    <Show when={list().length}>
      <Group
        title={props.title ?? 'Proposed changes'}
        footer={list().some((p) => p.can_decide) ? 'Open one to see the diff and approve or reject it.' : 'A person who may write these skills decides each one.'}
      >
        <For each={list()}>{(p) => <ProposalRow p={p} showScope={props.skill === undefined} />}</For>
      </Group>
    </Show>
  );
}
