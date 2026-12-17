import { For, Show, createMemo, createResource, createSignal } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { GripVertical, Inbox } from 'lucide-solid';
import { api, ApiError, BOARD_STATUSES, enc, type Issue, type SearchResult, type Status } from '../lib/api';
import { label } from '../lib/format';
import { canWrite, isAgent, now, store, toast } from '../lib/store';
import { Avatar, ClaimBadge, EmptyState, ErrorBox, PageHeader, PriorityBadge, SelectChip, SeverityBadge, Spinner, cx, statusDot } from '../components/ui';
import { Occurrences } from '../components/IssueRow';
import { safe } from '../lib/resource';

export function Board() {
  const [params, setParams] = useSearchParams<{ project?: string; col?: string }>();
  const [issuesRes, { refetch, mutate }] = createResource(
    () => ({ project: params.project || undefined }),
    (q) => api.get<SearchResult>('/issues', { ...q, status: [...BOARD_STATUSES], limit: 200, sort: 'priority' }),
  );
  const issues = safe(issuesRes);
  const byStatus = createMemo(() => {
    const m = new Map<Status, Issue[]>(BOARD_STATUSES.map((s) => [s, []]));
    for (const i of issues.latest?.issues ?? []) m.get(i.status)?.push(i);
    return m;
  });
  const [dragging, setDragging] = createSignal<Issue | null>(null);
  const [over, setOver] = createSignal<Status | null>(null);
  const [moving, setMoving] = createSignal<string | null>(null);
  const phoneCol = () => ((BOARD_STATUSES as readonly string[]).includes(params.col ?? "") ? (params.col as Status) : 'new');

  const move = async (issue: Issue, to: Status) => {
    if (issue.status === to) return;
    if (!issue.allowed_transitions.includes(to)) {
      toast(`Can't move ${issue.key} from ${label(issue.status)} to ${label(to)}`, 'error');
      return;
    }
    setMoving(issue.key);
    // Optimistic: show the card in its new column straight away.
    const before = issues.latest;
    if (before) mutate({ ...before, issues: before.issues.map((i) => (i.key === issue.key ? { ...i, status: to } : i)) });
    try {
      await api.post(`/issues/${enc(issue.key)}/transition`, { status: to, expected_revision: issue.revision });
      toast(`${issue.key} moved to ${label(to)}`);
    } catch (e) {
      if (before) mutate(before);
      const msg = e instanceof ApiError && e.code === 'REVISION_CONFLICT' ? `${issue.key} changed since the board loaded. Refreshed; try again.` : e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : String(e);
      toast(msg, 'error');
    } finally {
      setMoving(null);
      void refetch();
    }
  };

  const projectOpts = () => [{ value: '', label: 'All projects' }, ...(store.projects() ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))];

  return (
    <div class="animate-page">
      <PageHeader title="Board" subtitle={issues.latest ? `${issues.latest.total} open or resolved${params.project ? ` in ${params.project}` : ''}` : ' '}>
        <div class="mt-3 flex items-center gap-2">
          <SelectChip label="Project" value={params.project ?? ''} options={projectOpts()} onChange={(v) => setParams({ project: v || undefined })} />
          <Show when={issues.loading}>
            <Spinner class="size-4 text-ink-3" />
          </Show>
        </div>
        {/* Phone: pick a column instead of dragging */}
        <div class="-mx-4 mt-3 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] lg:hidden" role="tablist" aria-label="Status column">
          <For each={BOARD_STATUSES}>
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
            {(i) => <Card issue={i} onMove={move} busy={moving() === i.key} />}
          </For>
        </div>

        {/* Desktop: all columns, drag cards between them */}
        <div class="mt-5 hidden gap-3 overflow-x-auto pb-4 lg:grid lg:auto-cols-[minmax(176px,1fr)] lg:grid-flow-col">
          <For each={BOARD_STATUSES}>
            {(s) => {
              const allowed = () => !!dragging() && dragging()!.status !== s && dragging()!.allowed_transitions.includes(s);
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
                    <span class="ml-auto font-normal text-ink-3 tabular-nums">{byStatus().get(s)?.length ?? 0}</span>
                  </h2>
                  <div class="flex flex-col gap-2">
                    <For each={byStatus().get(s)} fallback={<p class="px-2 py-6 text-center text-sm text-ink-3">No issues</p>}>
                      {(i) => (
                        <Card
                          issue={i}
                          onMove={move}
                          busy={moving() === i.key}
                          draggable={canWrite() && i.allowed_transitions.length > 0}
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
        <SeverityBadge severity={i().severity} quiet />
        <PriorityBadge priority={i().priority} withLabel={false} />
        <Occurrences n={i().occurrences} />
        <Show when={i().claim}>{(c) => <ClaimBadge claim={c()} now={now()} />}</Show>
      </div>
      <div class="mt-2 flex items-center justify-between gap-2">
        <Avatar name={i().handler} agent={isAgent(i().handler)} class="size-6! text-[10px]!" />
        <Show when={canWrite() && i().allowed_transitions.length}>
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
              <For each={i().allowed_transitions}>{(s) => <option value={s}>{label(s)}</option>}</For>
            </select>
          </label>
        </Show>
      </div>
    </article>
  );
}
