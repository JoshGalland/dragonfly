import { For, Show, createMemo, createResource, createSignal, type JSX } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { Ban, CircleCheck, CircleDashed, Clock, GripVertical, Hourglass, Inbox, ListChecks } from 'lucide-solid';
import { api, ApiError, BOARD_STATUSES, PRE_WORK_STATUSES, TICKET_TYPES, enc, type Flow, type Issue, type IssueDetail, type Project, type SearchResult, type Status } from '../lib/api';
import { dateTime, label, shortAge } from '../lib/format';
import { TagChip } from './Issues';
import { canWrite, isAgent, now, store, toast } from '../lib/store';
import { movesFor, patchCard } from '../lib/board';
import { Avatar, ClaimBadge, EmptyState, ErrorBox, PageHeader, PriorityBadge, SelectChip, SeverityBadge, Spinner, TypeBadge, cx, statusDot } from '../components/ui';
import { Occurrences } from '../components/IssueRow';
import { safe } from '../lib/resource';

type BoardParams = {
  project?: string; col?: string; type?: string; tag?: string; handler?: string; kind?: string; blocked?: string; waiting?: string; done?: string;
};
const OPEN_COLUMNS = BOARD_STATUSES.filter((s) => s !== 'resolved' && s !== 'closed');

/**
 * Triage board. Filters live in the URL (?project, type, tag, handler, kind=human|agent, blocked=1, waiting=1, done=1), so a
 * filtered board survives a reload and can be shared. Resolved and closed are hidden unless done=1.
 */
export function Board() {
  const [params, setParams] = useSearchParams<BoardParams>();
  const showDone = () => params.done === '1';
  const columns = () => (showDone() ? BOARD_STATUSES : OPEN_COLUMNS);
  const [issuesRes, { refetch, mutate }] = createResource(
    () => ({
      project: params.project || undefined,
      type: params.type || undefined,
      tag: params.tag || undefined,
      handler: params.handler || undefined,
      handler_kind: params.kind === 'human' || params.kind === 'agent' ? params.kind : undefined,
      blocked: params.blocked === '1' ? true : undefined,
      status: params.waiting === '1' ? ['feedback'] : [...columns()],
    }),
    (q) => api.get<SearchResult>('/issues', { ...q, limit: 200, sort: 'priority' }),
  );
  const issues = safe(issuesRes);
  // WIP limits belong to a project: shown when the board is filtered to one (or there is only one).
  const flowKey = () => params.project || (store.projects()?.length === 1 ? store.projects()![0]!.key : undefined);
  const [flowRes, { refetch: refetchFlow }] = createResource(flowKey, (key) => api.get<Project>(`/projects/${enc(key)}`).then((p) => p.flow));
  const flow = safe(flowRes);
  const wip = (s: Status) => (flow.latest as Flow | undefined)?.columns.find((c) => c.status === s && c.limit !== null);
  const byStatus = createMemo(() => {
    const m = new Map<Status, Issue[]>(BOARD_STATUSES.map((s) => [s, []]));
    for (const i of issues.latest?.issues ?? []) m.get(i.status)?.push(i);
    return m;
  });
  const [dragging, setDragging] = createSignal<Issue | null>(null);
  const [over, setOver] = createSignal<Status | null>(null);
  // Cards with a move in flight. Several can be moving at once; each one's failure undoes only that card.
  const [moving, setMoving] = createSignal<ReadonlySet<string>>(new Set());
  const me = () => store.me()?.username;
  const moves = (i: Issue) => (canWrite() ? movesFor(i, me()) : []);
  const phoneCol = () => ((columns() as readonly string[]).includes(params.col ?? '') ? (params.col as Status) : 'new');

  const move = async (issue: Issue, to: Status) => {
    if (issue.status === to) return;
    if (!moves(issue).includes(to)) {
      toast(`Can't move ${issue.key} from ${label(issue.status)} to ${label(to)}`, 'error');
      return;
    }
    if (moving().has(issue.key)) return;
    setMoving((m) => new Set(m).add(issue.key));
    // Optimistic: show the card in its new column straight away.
    const was = { status: issue.status, status_changed_at: issue.status_changed_at };
    const set = (patch: Partial<Issue>) => {
      const cur = issues.latest;
      if (cur) mutate({ ...cur, issues: patchCard(cur.issues, issue.key, patch) });
    };
    set({ status: to, status_changed_at: new Date().toISOString() });
    try {
      const d = await api.post<IssueDetail>(`/issues/${enc(issue.key)}/transition`, { status: to, expected_revision: issue.revision });
      toast(`${issue.key} moved to ${label(to)}`);
      for (const w of d.warnings ?? []) if (w.code.startsWith('WIP')) toast(`${w.message}.`, 'info');
    } catch (e) {
      set(was);
      const msg = e instanceof ApiError && e.code === 'REVISION_CONFLICT' ? `${issue.key} changed since the board loaded. Refreshed; try again.` : e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : String(e);
      toast(msg, 'error');
    } finally {
      const left = new Set(moving());
      left.delete(issue.key);
      setMoving(left);
      // Reload once the last move lands, so a reload doesn't show a card still moving in its old column.
      if (!left.size) {
        void refetch();
        void refetchFlow();
      }
    }
  };

  const projectOpts = () => [{ value: '', label: 'All projects' }, ...(store.projects() ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))];
  const filtersActive = () => !!(params.project || params.type || params.tag || params.handler || params.kind || params.blocked || params.waiting);
  const clearFilters = () => setParams({ project: undefined, type: undefined, tag: undefined, handler: undefined, kind: undefined, blocked: undefined, waiting: undefined });
  const toggle = (key: 'blocked' | 'waiting' | 'done') => setParams({ [key]: params[key] === '1' ? undefined : '1' });
  const subtitle = () => {
    const r = issues.latest;
    if (!r) return ' ';
    const what = showDone() ? 'tickets' : 'open tickets';
    return `${r.total} ${r.total === 1 ? what.replace(/s$/, '') : what}${params.project ? ` in ${params.project}` : ''}${filtersActive() ? ' match these filters' : ''}`;
  };

  return (
    <div class="animate-page">
      <PageHeader
        title="Board"
        subtitle={subtitle()}
        actions={
          // The Factory view and Git are desktop-only in the sidebar; phones reach them from here.
          <>
            <A href={`/git${params.project ? `?project=${encodeURIComponent(params.project)}` : ''}`} class="inline-flex h-8 items-center rounded-full bg-fill px-3 text-[13px] font-medium text-ink hover:bg-fill-strong lg:hidden">
              Git
            </A>
            <A href={`/factory${params.project ? `?project=${encodeURIComponent(params.project)}` : ''}`} class="inline-flex h-8 items-center rounded-full bg-fill px-3 text-[13px] font-medium text-ink hover:bg-fill-strong lg:hidden">
              Factory
            </A>
          </>
        }
      >
        <div class="-mx-4 mt-3 flex items-center gap-2 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0" role="group" aria-label="Board filters">
          <SelectChip label="Project" value={params.project ?? ''} options={projectOpts()} onChange={(v) => setParams({ project: v || undefined })} />
          <SelectChip
            label="Type"
            value={params.type ?? ''}
            options={[{ value: '', label: 'Any type' }, ...TICKET_TYPES.map((t) => ({ value: t, label: label(t) }))]}
            onChange={(v) => setParams({ type: v || undefined })}
          />
          <SelectChip
            label="Handler"
            value={params.handler ?? ''}
            options={[
              { value: '', label: 'Anyone' },
              { value: 'me', label: 'Assigned to me' },
              { value: 'none', label: 'Unassigned' },
              ...(store.users() ?? []).map((u) => ({ value: u.username, label: u.username })),
            ]}
            onChange={(v) => setParams({ handler: v || undefined })}
          />
          <SelectChip
            label="People or agents"
            value={params.kind ?? ''}
            options={[
              { value: '', label: 'People and agents' },
              { value: 'human', label: 'Handled by people' },
              { value: 'agent', label: 'Handled by agents' },
            ]}
            onChange={(v) => setParams({ kind: v || undefined })}
          />
          <TagChip value={params.tag ?? ''} onChange={(v) => setParams({ tag: v || undefined })} />
          <ToggleChip pressed={params.blocked === '1'} onClick={() => toggle('blocked')} icon={<Ban class="size-3.5" aria-hidden="true" />}>
            Blocked
          </ToggleChip>
          <ToggleChip pressed={params.waiting === '1'} onClick={() => toggle('waiting')} icon={<Hourglass class="size-3.5" aria-hidden="true" />}>
            Waiting on a person
          </ToggleChip>
          <ToggleChip pressed={showDone()} onClick={() => toggle('done')} icon={<CircleCheck class="size-3.5" aria-hidden="true" />}>
            Show resolved and closed
          </ToggleChip>
          <Show when={filtersActive()}>
            <button type="button" onClick={clearFilters} class="h-8 shrink-0 rounded-full px-3 text-[13px] font-medium text-accent-text hover:bg-accent-soft">
              Clear
            </button>
          </Show>
          <Show when={issues.loading}>
            <Spinner class="size-4 shrink-0 text-ink-3" />
          </Show>
        </div>
        {/* Phone: pick a column instead of dragging */}
        <div class="-mx-4 mt-3 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] lg:hidden" role="tablist" aria-label="Status column">
          <For each={columns()}>
            {(s) => (
              <button
                type="button"
                role="tab"
                aria-selected={phoneCol() === s}
                onClick={() => setParams({ col: s }, { replace: true })}
                class={cx(
                  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors',
                  phoneCol() === s ? 'bg-ink text-canvas' : 'bg-surface text-ink-2 ring-1 ring-line',
                )}
              >
                <span class={cx('size-1.5 rounded-full', statusDot(s))} aria-hidden="true" />
                {label(s)}
                <span class={cx('tabular-nums', phoneCol() === s ? 'opacity-70' : 'text-ink-3')}>{byStatus().get(s)?.length ?? 0}</span>
                <Show when={wip(s)}>{(w) => <WipCount count={w().count} limit={w().limit!} over={w().over} compact />}</Show>
              </button>
            )}
          </For>
        </div>
      </PageHeader>

      <Show when={issues.error}>
        <ErrorBox error={issues.error} class="mt-5" />
      </Show>

      <Show when={issues.latest}>
        {/* Phone and tablet: one column at a time */}
        <div class="mt-4 flex flex-col gap-2.5 lg:hidden">
          <For
            each={byStatus().get(phoneCol())}
            fallback={<EmptyState icon={<Inbox class="size-7" aria-hidden="true" />} title={`Nothing ${label(phoneCol()).toLowerCase()}`} body="Pick another column above." />}
          >
            {(i) => <Card issue={i} moves={moves(i)} onMove={move} busy={moving().has(i.key)} />}
          </For>
        </div>

        {/* Desktop: all columns, drag cards between them */}
        <div class="mt-5 hidden gap-3 overflow-x-auto pb-4 lg:grid lg:auto-cols-[minmax(176px,1fr)] lg:grid-flow-col">
          <For each={columns()}>
            {(s) => {
              const allowed = () => !!dragging() && dragging()!.status !== s && moves(dragging()!).includes(s);
              return (
                <section
                  aria-label={`${label(s)} column`}
                  class={cx(
                    'flex min-h-48 flex-col rounded-2xl p-2 transition-colors',
                    over() === s && allowed() ? 'bg-accent-soft ring-2 ring-accent' : allowed() ? 'bg-fill ring-1 ring-accent/40 ring-dashed' : 'bg-fill/60',
                    dragging() && !allowed() && dragging()!.status !== s && 'opacity-60',
                  )}
                  onDragOver={(e) => {
                    if (!allowed()) return;
                    e.preventDefault();
                    e.dataTransfer!.dropEffect = 'move';
                    setOver(s);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const d = dragging();
                    const ok = allowed();
                    setOver(null);
                    setDragging(null);
                    if (d && ok) void move(d, s);
                  }}
                >
                  <h2 class="flex items-center gap-2 px-2 pt-1 pb-2.5 text-[13px] font-semibold text-ink-2">
                    <span class={cx('size-2 rounded-full', statusDot(s))} aria-hidden="true" />
                    {label(s)}
                    <Show when={wip(s)} fallback={<span class="ml-auto font-normal text-ink-3 tabular-nums">{byStatus().get(s)?.length ?? 0}</span>}>
                      {(w) => <WipCount count={w().count} limit={w().limit!} over={w().over} />}
                    </Show>
                  </h2>
                  <div class="flex flex-col gap-2">
                    <For each={byStatus().get(s)} fallback={<p class="px-2 py-6 text-center text-sm text-ink-3">No tickets</p>}>
                      {(i) => (
                        <Card
                          issue={i}
                          moves={moves(i)}
                          onMove={move}
                          busy={moving().has(i.key)}
                          draggable={moves(i).length > 0 && !moving().has(i.key)}
                          onDragStart={() => setDragging(i)}
                          onDragEnd={() => {
                            setDragging(null);
                            setOver(null);
                          }}
                        />
                      )}
                    </For>
                  </div>
                </section>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}

function Card(props: {
  issue: Issue;
  /** Columns this user can move the card to. */
  moves: Status[];
  onMove: (i: Issue, to: Status) => void;
  busy?: boolean;
  draggable?: boolean;
  onDragStart?: () => void;
  onDragEnd?: () => void;
}) {
  const i = () => props.issue;
  return (
    <article
      draggable={props.draggable}
      onDragStart={(e) => {
        e.dataTransfer!.effectAllowed = 'move';
        e.dataTransfer!.setData('text/plain', i().key);
        props.onDragStart?.();
      }}
      onDragEnd={() => props.onDragEnd?.()}
      class={cx(
        'group relative rounded-xl bg-surface p-3 shadow-card ring-1 ring-line transition-[box-shadow,opacity]',
        props.draggable && 'cursor-grab active:cursor-grabbing',
        props.busy && 'opacity-60',
      )}
    >
      <div class="flex items-start gap-2">
        <div class="min-w-0 flex-1">
          <span class="font-mono text-xs font-medium text-ink-3">{i().key}</span>
          <A draggable={false} href={`/issues/${i().key}`} class="mt-0.5 line-clamp-3 block text-[14px] leading-snug font-medium text-ink hover:underline">
            {i().summary}
          </A>
        </div>
        <Show when={props.draggable}>
          <GripVertical class="mt-0.5 hidden size-4 shrink-0 text-ink-3 opacity-0 group-hover:opacity-100 lg:block" aria-hidden="true" />
        </Show>
      </div>
      <div class="mt-2 flex flex-wrap items-center gap-1">
        <Show when={i().status_changed_at}>
          {(at) => (
            <span
              class="inline-flex h-6 items-center gap-1 rounded-full bg-fill px-2 text-xs font-medium text-ink-2 tabular-nums"
              title={`${label(i().status)} since ${dateTime(at())}`}
              data-age
            >
              <Clock class="size-3" aria-hidden="true" />
              <span class="sr-only">In {label(i().status)} for </span>
              {shortAge(at(), now())}
            </span>
          )}
        </Show>
        <TypeBadge type={i().type} quiet />
        <SeverityBadge severity={i().severity} quiet />
        <PriorityBadge priority={i().priority} withLabel={false} />
        <Occurrences n={i().occurrences} />
        <Show when={i().claim}>{(c) => <ClaimBadge claim={c()} now={now()} />}</Show>
        <ReadyChip issue={i()} />
      </div>
      <div class="mt-2 flex items-center justify-between gap-2">
        <Avatar name={i().handler} agent={isAgent(i().handler)} class="size-6! text-[10px]!" />
        <Show when={props.moves.length}>
          <label class="relative">
            <span class="sr-only">Move {i().key} to</span>
            <select
              class="h-7 max-w-32 cursor-pointer appearance-none rounded-full bg-fill px-2.5 text-xs font-medium text-ink-2 outline-none hover:bg-fill-strong focus:ring-2 focus:ring-accent"
              value=""
              disabled={props.busy}
              onChange={(e) => {
                const to = e.currentTarget.value as Status;
                e.currentTarget.value = '';
                if (to) props.onMove(i(), to);
              }}
            >
              <option value="">Move to…</option>
              <For each={props.moves}>{(s) => <option value={s}>{label(s)}</option>}</For>
            </select>
          </label>
        </Show>
      </div>
    </article>
  );
}

function ToggleChip(props: { pressed: boolean; onClick: () => void; icon?: JSX.Element; children: JSX.Element }) {
  return (
    <button
      type="button"
      aria-pressed={props.pressed}
      onClick={() => props.onClick()}
      class={cx(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium whitespace-nowrap transition-colors',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
        props.pressed ? 'bg-accent-soft text-accent-text' : 'bg-surface text-ink-2 ring-1 ring-line hover:bg-fill',
      )}
    >
      {props.icon}
      {props.children}
    </button>
  );
}

/** A column's count against its WIP limit, e.g. "4 / 3", highlighted when the column is over its limit. */
function WipCount(props: { count: number; limit: number; over: boolean; compact?: boolean }) {
  return (
    <span
      class={cx(
        'inline-flex items-center rounded-full font-medium tabular-nums',
        props.compact ? 'text-xs' : 'ml-auto h-6 px-2 text-xs',
        props.over ? 'bg-red-50 text-red-700 ring-1 ring-red-300 dark:bg-red-400/15 dark:text-red-300 dark:ring-red-400/40' : props.compact ? 'opacity-70' : 'text-ink-3',
      )}
      title={`WIP limit ${props.limit}${props.over ? `: over by ${props.count - props.limit}` : ''}`}
      data-wip={props.over ? 'over' : 'ok'}
    >
      {props.count} / {props.limit}
      <span class="sr-only">{props.over ? ', over the work-in-progress limit' : ', work-in-progress limit'}</span>
    </span>
  );
}

/**
 * Readiness, on cards that haven't started: a check when Ready; when the project only hands out Ready work, a dashed
 * circle on the ones that aren't, with the reasons in its title.
 */
function ReadyChip(props: { issue: Issue }) {
  const r = () => props.issue.ready;
  const show = () => PRE_WORK_STATUSES.includes(props.issue.status) && r() && (r()!.ready || r()!.required);
  return (
    <Show when={show()}>
      <span
        class={cx(
          'inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium',
          r()!.ready ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300' : 'bg-fill text-ink-3',
        )}
        title={r()!.ready ? 'Ready: acceptance criteria, no open blockers' : `Not ready: ${r()!.reasons.map((x) => x.message.toLowerCase()).join('; ')}`}
        data-ready={r()!.ready ? 'yes' : 'no'}
      >
        {r()!.ready ? <ListChecks class="size-3" aria-hidden="true" /> : <CircleDashed class="size-3" aria-hidden="true" />}
        {r()!.ready ? 'Ready' : 'Not ready'}
      </span>
    </Show>
  );
}
