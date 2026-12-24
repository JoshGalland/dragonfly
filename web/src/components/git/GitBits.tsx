// Small pieces shared by the Git pages, the issue page's Code section and the project's Repos group.
import { visible } from '../../lib/invisible';
import { For, Show, createMemo, createSignal, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleX, ExternalLink, MessageSquarePlus } from 'lucide-solid';
import { type Change, type ChangeComment, type ChangeState, type ChangedFile, type GateItem } from '../../lib/api';
import { codeLines, parsePatch, type DiffRow } from '../../lib/diff';
import { ago, dateTime, label } from '../../lib/format';
import { now } from '../../lib/store';
import { Button, TextArea, cx } from '../ui';

// ------------------------------------------------------------------ change state

const STATE_STYLE: Record<ChangeState, { pill: string; dot: string; text: string }> = {
  draft: { pill: 'bg-slate-100 text-slate-700 dark:bg-slate-400/15 dark:text-slate-300', dot: 'bg-slate-400', text: 'Draft' },
  open: { pill: 'bg-sky-50 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300', dot: 'bg-sky-500', text: 'Open' },
  queued: { pill: 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300', dot: 'bg-amber-500', text: 'Queued' },
  merged: { pill: 'bg-violet-50 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300', dot: 'bg-violet-500', text: 'Merged' },
  closed: { pill: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-400/15 dark:text-zinc-400', dot: 'bg-zinc-400', text: 'Closed' },
};
export const changeDot = (s: ChangeState) => STATE_STYLE[s]?.dot ?? 'bg-zinc-400';

export function ChangeStateBadge(props: { state: ChangeState; class?: string }) {
  const s = () => STATE_STYLE[props.state] ?? STATE_STYLE.open;
  return (
    <span class={cx('inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap', s().pill, props.class)} data-change-state={props.state}>
      <span class={cx('size-1.5 rounded-full', s().dot)} aria-hidden="true" />
      {s().text}
    </span>
  );
}

/** The first 7 characters of a commit SHA, in mono. */
export function Sha(props: { sha: string | null | undefined; class?: string }) {
  return (
    <span class={cx('font-mono text-[12.5px] text-ink-2', props.class)} title={props.sha ?? undefined}>
      {(props.sha ?? '').slice(0, 7)}
    </span>
  );
}

/** Lines added and removed. */
export function PlusMinus(props: { additions: number; deletions: number; class?: string }) {
  return (
    <span class={cx('inline-flex gap-1.5 font-mono text-[12.5px] tabular-nums', props.class)}>
      <span class="text-emerald-700 dark:text-emerald-300">
        <span class="sr-only">Added </span>+{props.additions}
      </span>
      <span class="text-rose-700 dark:text-rose-300">
        <span class="sr-only">Removed </span>−{props.deletions}
      </span>
    </span>
  );
}

/** A link that leaves the app (GitHub). */
export function OutLink(props: { href: string | null | undefined; children: JSX.Element; class?: string }) {
  return (
    <Show when={props.href} fallback={<span class={props.class}>{props.children}</span>}>
      <a href={props.href!} target="_blank" rel="noopener noreferrer" class={cx('inline-flex items-center gap-1 text-accent-text hover:underline', props.class)}>
        {props.children}
        <ExternalLink class="size-3.5 shrink-0" aria-hidden="true" />
        <span class="sr-only">(opens GitHub)</span>
      </a>
    </Show>
  );
}

// ------------------------------------------------------------------ gate and checks

/** Pass, fail or waiting, as an icon with a text equivalent. */
export function OkIcon(props: { ok: boolean | null; class?: string }) {
  return (
    <span class={cx('inline-flex shrink-0', props.class)}>
      <Show
        when={props.ok !== null}
        fallback={<CircleDashed class="size-4.5 text-amber-600 dark:text-amber-300" aria-label="Waiting" role="img" />}
      >
        <Show when={props.ok} fallback={<CircleX class="size-4.5 text-rose-600 dark:text-rose-300" aria-label="Not met" role="img" />}>
          <CircleCheck class="size-4.5 text-emerald-600 dark:text-emerald-300" aria-label="Met" role="img" />
        </Show>
      </Show>
    </span>
  );
}

const RULE_TEXT: Record<string, string> = {
  ready: 'Ready for review',
  mergeable: 'Merges cleanly',
  reviewed: 'Reviewed',
  tests_verified: 'Tests verified',
  docs_linked: 'Docs linked',
  lesson_recorded: 'Lesson recorded',
  signoff: 'Sign-off',
};
export const gateRuleText = (rule: string) => (rule.startsWith('check:') ? `Check: ${rule.slice(6)}` : (RULE_TEXT[rule] ?? label(rule)));

/** The gate: one line per thing the merge waits for. */
export function GateList(props: { items: GateItem[] }) {
  return (
    <ul class="flex flex-col divide-y divide-line">
      <For each={props.items} fallback={<li class="px-4 py-3 text-[15px] text-ink-3">Nothing to wait for</li>}>
        {(i) => (
          <li class="flex gap-2.5 px-4 py-2.5 text-sm" data-rule={i.rule} data-ok={i.ok === null ? 'pending' : i.ok ? 'yes' : 'no'}>
            <OkIcon ok={i.ok} class="mt-px" />
            <span class="min-w-0">
              <span class="block font-medium text-ink">{gateRuleText(i.rule)}</span>
              <span class="block break-words text-ink-3">{i.detail}</span>
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

// ------------------------------------------------------------------ change row

/** One change in a list: state, number, title, issue, author, status line, size, age. */
export function ChangeRow(props: { change: Change; showRepo?: boolean }) {
  const c = () => props.change;
  return (
    <A href={`/git/changes/${c().id}`} class="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-fill/60" data-change={c().id}>
      <span class={cx('mt-2 size-2 shrink-0 rounded-full', changeDot(c().state))} aria-hidden="true" />
      <span class="min-w-0 flex-1">
        <span class="flex items-baseline gap-2">
          <span class="line-clamp-2 min-w-0 flex-1 text-[15px] font-medium break-words sm:line-clamp-1">{c().title}</span>
          <span class="hidden shrink-0 sm:block">
            <PlusMinus additions={c().additions} deletions={c().deletions} />
          </span>
        </span>
        <span class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] text-ink-3">
          <span class="font-mono">#{c().number}</span>
          <Show when={c().issue}>{(i) => <span class="font-mono text-ink-2">{i().key}</span>}</Show>
          <Show when={props.showRepo}>
            <span>{c().repo.name}</span>
          </Show>
          <span>{c().author?.username ?? c().author_external ?? 'unknown'}</span>
          <span title={dateTime(c().updated_at)}>{ago(c().updated_at, now())}</span>
        </span>
        <span class={cx('mt-1 block text-sm break-words', c().needs_you ? 'font-medium text-accent-text' : 'text-ink-2')}>
          <span class="sr-only">{STATE_STYLE[c().state]?.text}. </span>
          {c().needs_you ?? c().status_line}
        </span>
      </span>
      <ChevronRight class="mt-1 size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

// ------------------------------------------------------------------ diff viewer

const GENERATED = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]+\.lock|Cargo\.lock|go\.sum)$|(^|\/)(dist|build|vendor)\//;
const BIG = 400;

const ROW_STYLE: Record<DiffRow['kind'], string> = {
  add: 'bg-emerald-50 dark:bg-emerald-400/10',
  del: 'bg-rose-50 dark:bg-rose-400/10',
  ctx: '',
  hunk: 'bg-accent-soft/60 text-ink-3',
  note: 'text-ink-3 italic',
};
const SIGN: Record<DiffRow['kind'], string> = { add: '+', del: '−', ctx: ' ', hunk: '', note: '' };

const STATUS_TEXT: Record<ChangedFile['status'], string> = {
  added: 'Added',
  removed: 'Deleted',
  modified: 'Modified',
  renamed: 'Renamed',
  copied: 'Copied',
  changed: 'Changed',
  unchanged: 'Unchanged',
};

/**
 * One file's unified diff: old and new line numbers, added and removed lines coloured. Big and generated files start
 * collapsed. With onComment, a line number is a button that opens a comment box under the line.
 */
export function DiffFile(props: {
  file: ChangedFile;
  comments?: ChangeComment[];
  onComment?: (line: number, side: 'old' | 'new', body: string) => Promise<boolean>;
  htmlUrl?: string | null;
}) {
  const rows = createMemo(() => (props.file.patch ? parsePatch(props.file.patch) : []));
  const big = () => codeLines(rows()) > BIG || GENERATED.test(props.file.path);
  const [open, setOpen] = createSignal(!big());
  const [draft, setDraft] = createSignal<{ line: number; side: 'old' | 'new' } | null>(null);
  const [text, setText] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const id = () => `diff-${props.file.path.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const commentsAt = (r: DiffRow) =>
    (props.comments ?? []).filter((c) => !c.parent_id && c.path === props.file.path && !c.outdated && ((c.side ?? 'new') === 'old' ? c.line === r.old && r.kind === 'del' : c.line === r.new && r.kind !== 'del'));
  const replies = (c: ChangeComment) => (props.comments ?? []).filter((x) => x.parent_id === c.id);
  const send = async () => {
    const d = draft();
    if (!d || !text().trim() || !props.onComment) return;
    setBusy(true);
    try {
      if (await props.onComment(d.line, d.side, text().trim())) {
        setDraft(null);
        setText('');
      }
    } finally {
      setBusy(false);
    }
  };
  const LineNo = (p: { n: number | null; side: 'old' | 'new'; r: DiffRow }) => (
    <td class="w-0 min-w-9 border-r border-line px-2 text-right align-top font-mono text-[11.5px] text-ink-3 tabular-nums select-none">
      <Show when={p.n !== null && props.onComment && (p.side === 'new' ? p.r.kind !== 'del' : p.r.kind === 'del')} fallback={p.n ?? ''}>
        <button
          type="button"
          class="hover:text-accent-text hover:underline"
          aria-label={`Comment on line ${p.n} (${p.side === 'old' ? 'old' : 'new'} file)`}
          onClick={() => {
            setDraft({ line: p.n!, side: p.side });
            setText('');
          }}
        >
          {p.n}
        </button>
      </Show>
    </td>
  );
  return (
    <section class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line" aria-label={props.file.path} data-file={props.file.path}>
      <h3 class="m-0">
        <button
          type="button"
          class="flex w-full items-center gap-2 px-4 py-2.5 text-left hover:bg-fill/60"
          aria-expanded={open()}
          aria-controls={id()}
          onClick={() => setOpen(!open())}
        >
          <ChevronDown class={cx('size-4 shrink-0 text-ink-3 transition-transform', !open() && '-rotate-90')} aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate font-mono text-[13px] font-medium" title={props.file.path}>
            <Show when={props.file.previous_path && props.file.previous_path !== props.file.path}>
              <span class="text-ink-3">{props.file.previous_path} → </span>
            </Show>
            {props.file.path}
          </span>
          <span class="hidden text-xs text-ink-3 sm:inline">{STATUS_TEXT[props.file.status] ?? label(props.file.status)}</span>
          <PlusMinus additions={props.file.additions} deletions={props.file.deletions} class="shrink-0" />
        </button>
      </h3>
      <Show when={open()}>
        <div id={id()} class="border-t border-line">
          <Show
            when={props.file.patch}
            fallback={
              <p class="px-4 py-3 text-sm text-ink-3">
                No diff to show (a binary file, or too big for GitHub to send).{' '}
                <Show when={props.htmlUrl}>
                  <OutLink href={props.htmlUrl}>View on GitHub</OutLink>
                </Show>
              </p>
            }
          >
            <div class="overflow-x-auto">
              <table class="w-full border-collapse text-[12.5px] leading-5" aria-label={`Changes to ${props.file.path}`}>
                <thead class="sr-only">
                  <tr>
                    <th scope="col">Old line</th>
                    <th scope="col">New line</th>
                    <th scope="col">Kind</th>
                    <th scope="col">Line</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={rows()}>
                    {(r) => (
                      <>
                        <tr class={ROW_STYLE[r.kind]} data-kind={r.kind}>
                          <Show
                            when={r.kind !== 'hunk' && r.kind !== 'note'}
                            fallback={
                              <td colspan="4" class="px-3 py-1 font-mono text-[12px] break-all">
                                {r.text}
                              </td>
                            }
                          >
                            <LineNo n={r.old} side="old" r={r} />
                            <LineNo n={r.new} side="new" r={r} />
                            <td class={cx('w-0 pl-2 align-top font-mono select-none', r.kind === 'add' ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300')}>
                              <span aria-hidden="true">{SIGN[r.kind]}</span>
                              <span class="sr-only">{r.kind === 'add' ? 'Added' : r.kind === 'del' ? 'Removed' : ''}</span>
                            </td>
                            <td class="w-full pr-2 pl-1.5 font-mono break-all whitespace-pre-wrap [tab-size:4]">{visible(r.text) || ' '}</td>
                          </Show>
                        </tr>
                        <For each={commentsAt(r)}>
                          {(c) => (
                            <tr>
                              <td colspan="4" class="border-y border-line bg-canvas px-3 py-2">
                                <InlineComment comment={c} replies={replies(c)} />
                              </td>
                            </tr>
                          )}
                        </For>
                        <Show when={draft() && ((draft()!.side === 'old' && r.kind === 'del' && r.old === draft()!.line) || (draft()!.side === 'new' && r.kind !== 'del' && r.new === draft()!.line))}>
                          <tr>
                            <td colspan="4" class="border-y border-line bg-canvas px-3 py-2">
                              <form
                                class="flex flex-col gap-2"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void send();
                                }}
                              >
                                <label class="text-[13px] font-medium text-ink-2" for={`${id()}-c`}>
                                  Comment on line {draft()!.line}
                                </label>
                                <TextArea id={`${id()}-c`} class="min-h-20" value={text()} onInput={(e) => setText(e.currentTarget.value)} ref={(el) => queueMicrotask(() => el.focus())} />
                                <div class="flex justify-end gap-2">
                                  <Button size="sm" onClick={() => setDraft(null)}>
                                    Cancel
                                  </Button>
                                  <Button size="sm" type="submit" variant="primary" busy={busy()} disabled={!text().trim()} icon={<MessageSquarePlus class="size-3.5" aria-hidden="true" />}>
                                    Comment
                                  </Button>
                                </div>
                              </form>
                            </td>
                          </tr>
                        </Show>
                      </>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </div>
      </Show>
    </section>
  );
}

function InlineComment(props: { comment: ChangeComment; replies: ChangeComment[] }) {
  return (
    <div class="flex flex-col gap-1.5 font-sans text-sm">
      <For each={[props.comment, ...props.replies]}>
        {(c) => (
          <div>
            <p class="text-[13px] text-ink-3">
              <span class="font-medium text-ink-2">{c.author ?? 'Someone'}</span> · <span title={dateTime(c.created_at)}>{ago(c.created_at, now())}</span>
              <Show when={c.resolved}> · resolved</Show>
            </p>
            <p class="break-words whitespace-pre-wrap text-ink">{c.body}</p>
          </div>
        )}
      </For>
    </div>
  );
}

/** An error as one line for a toast: the message and its hint. */
export function errText(e: unknown): string {
  return e instanceof Error ? `${e.message}${(e as { hint?: string }).hint ? `. ${(e as { hint?: string }).hint}` : ''}` : String(e);
}
