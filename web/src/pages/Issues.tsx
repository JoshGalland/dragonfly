import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { ArrowUpDown, Inbox, Plus, Search, X } from 'lucide-solid';
import { api, PRIORITIES, SEVERITIES, TICKET_TYPES, type Issue, type SearchResult } from '../lib/api';
import { label, plural } from '../lib/format';
import { store } from '../lib/store';
import { Button, EmptyState, ErrorBox, Group, PageHeader, Segmented, SelectChip, Skeleton, cx } from '../components/ui';
import { IssueRow } from '../components/IssueRow';
import { safe } from '../lib/resource';

type StatusFilter = 'open' | 'resolved' | 'closed' | 'all';
const STATUS_OPTS: { value: StatusFilter; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'closed', label: 'Closed' },
  { value: 'all', label: 'All' },
];
const SORTS = [
  { value: '', label: 'Most urgent' },
  { value: 'updated', label: 'Recently updated' },
  { value: 'created', label: 'Newest' },
  { value: 'severity', label: 'Severity' },
  { value: 'number', label: 'Number' },
];
const PAGE = 50;

export function Issues() {
  const [params, setParams] = useSearchParams<{
    q?: string; status?: string; project?: string; type?: string; severity?: string; priority?: string; handler?: string; tag?: string; sort?: string;
  }>();
  const status = () => (params.status as StatusFilter) || 'open';

  // Search box: debounced into the URL so filtered views can be shared and survive reloads.
  const [text, setText] = createSignal(params.q ?? '');
  let timer: number | undefined;
  const onSearch = (v: string) => {
    setText(v);
    clearTimeout(timer);
    timer = window.setTimeout(() => setParams({ q: v || undefined }, { replace: true }), 250);
  };
  onCleanup(() => clearTimeout(timer));

  const query = createMemo(() => ({
    text: params.q || undefined,
    open: status() === 'open' ? true : undefined,
    status: status() === 'resolved' || status() === 'closed' ? status() : undefined,
    project: params.project || undefined,
    type: params.type || undefined,
    min_severity: params.severity || undefined,
    min_priority: params.priority || undefined,
    handler: params.handler || undefined,
    tag: params.tag || undefined,
    sort: params.sort || undefined,
    limit: PAGE,
  }));

  const [firstRes] = createResource(query, (q) => api.get<SearchResult>('/issues', q));
  const first = safe(firstRes);
  const [more, setMore] = createSignal<Issue[]>([]);
  const [nextOffset, setNextOffset] = createSignal<number | null>(null);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [moreError, setMoreError] = createSignal<unknown>(null);
  createEffect(
    on(first, (r) => {
      setMore([]);
      setNextOffset(r?.next_offset ?? null);
    }),
  );
  const issues = () => [...(first.latest?.issues ?? []), ...more()];
  const loadMore = async () => {
    const off = nextOffset();
    if (off == null) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const r = await api.get<SearchResult>('/issues', { ...query(), offset: off });
      setMore((m) => [...m, ...r.issues]);
      setNextOffset(r.next_offset);
    } catch (e) {
      setMoreError(e);
    } finally {
      setLoadingMore(false);
    }
  };

  const projectOpts = () => [{ value: '', label: 'All projects' }, ...(store.projects() ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))];
  const filtersActive = () => !!(params.project || params.type || params.severity || params.priority || params.handler || params.tag || params.q);
  const clearFilters = () => {
    setText('');
    setParams({ project: undefined, type: undefined, severity: undefined, priority: undefined, handler: undefined, tag: undefined, q: undefined });
  };

  const emptyTitle = () => {
    const where = params.project ? ` in ${params.project}` : '';
    if (filtersActive() && (params.q || params.tag || params.type || params.severity || params.priority || params.handler)) return 'No tickets match these filters';
    return status() === 'open' ? `No open tickets${where}` : status() === 'all' ? `No tickets${where} yet` : `Nothing ${status()}${where}`;
  };

  return (
    <div class="animate-page">
      <PageHeader
        title="Tickets"
        subtitle={first.latest ? `${plural(first.latest.total, status() === 'open' ? 'open ticket' : 'ticket')}${params.project ? ` in ${params.project}` : ''}` : ' '}
        actions={
          <A
            href="/report"
            class="inline-flex h-9 items-center gap-1.5 rounded-full bg-accent px-3.5 text-[15px] font-medium text-on-accent shadow-sm hover:bg-accent-hover lg:hidden"
          >
            <Plus class="size-4.5" aria-hidden="true" />
            New ticket
          </A>
        }
      >
        <div class="mt-3 flex flex-col gap-3">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center">
            <label class="relative block flex-1">
              <span class="sr-only">Search tickets</span>
              <Search class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
              <input
                type="search"
                value={text()}
                onInput={(e) => onSearch(e.currentTarget.value)}
                placeholder="Search summaries, steps and notes"
                class="h-9 w-full rounded-[10px] bg-fill pr-3 pl-9 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
              />
            </label>
            <Segmented label="Status" options={STATUS_OPTS} value={status()} onChange={(v) => setParams({ status: v === 'open' ? undefined : v })} />
          </div>
          <div class="-mx-4 flex gap-2 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0">
            <SelectChip label="Project" value={params.project ?? ''} options={projectOpts()} onChange={(v) => setParams({ project: v || undefined })} />
            <SelectChip
              label="Type"
              value={params.type ?? ''}
              options={[{ value: '', label: 'Any type' }, ...TICKET_TYPES.map((t) => ({ value: t, label: label(t) }))]}
              onChange={(v) => setParams({ type: v || undefined })}
            />
            <SelectChip
              label="Severity"
              value={params.severity ?? ''}
              options={[{ value: '', label: 'Any severity' }, ...[...SEVERITIES].reverse().map((s) => ({ value: s, label: `${label(s)}+` }))]}
              onChange={(v) => setParams({ severity: v || undefined })}
            />
            <SelectChip
              label="Priority"
              value={params.priority ?? ''}
              options={[{ value: '', label: 'Any priority' }, ...[...PRIORITIES].reverse().map((s) => ({ value: s, label: `${label(s)}+` }))]}
              onChange={(v) => setParams({ priority: v || undefined })}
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
            <TagChip value={params.tag ?? ''} onChange={(v) => setParams({ tag: v || undefined })} />
            <SelectChip
              label="Sort"
              icon={<ArrowUpDown class="size-3.5" aria-hidden="true" />}
              value={params.sort ?? ''}
              options={SORTS}
              onChange={(v) => setParams({ sort: v || undefined })}
            />
            <Show when={filtersActive()}>
              <button type="button" onClick={clearFilters} class="h-8 shrink-0 rounded-full px-3 text-[13px] font-medium text-accent-text hover:bg-accent-soft">
                Clear
              </button>
            </Show>
          </div>
        </div>
      </PageHeader>

      <div class="mt-5">
        <Show when={first.error}>
          <ErrorBox error={first.error} />
        </Show>
        <Show when={!first.error}>
          <Show when={first.latest} fallback={<Skeleton rows={6} />}>
            <Show
              when={issues().length}
              fallback={
                <Group>
                  <EmptyState
                    icon={<Inbox class="size-7" aria-hidden="true" />}
                    title={emptyTitle()}
                    body={filtersActive() ? 'Try a different search or clear the filters.' : 'When people or agents raise tickets, they show up here.'}
                    action={
                      filtersActive() ? (
                        <Button onClick={clearFilters}>Clear filters</Button>
                      ) : (
                        <A href="/report" class="inline-flex h-10 items-center gap-1.5 rounded-full bg-accent px-4 text-[15px] font-medium text-on-accent">
                          <Plus class="size-4.5" aria-hidden="true" /> New ticket
                        </A>
                      )
                    }
                  />
                </Group>
              }
            >
              <div class={cx('transition-opacity', first.loading && 'opacity-60')}>
                <Group>
                  <For each={issues()}>{(i) => <IssueRow issue={i} onTag={(t) => setParams({ tag: t })} />}</For>
                </Group>
              </div>
              <Show when={moreError()}>
                <ErrorBox error={moreError()} class="mt-3" />
              </Show>
              <Show when={nextOffset() != null}>
                <div class="mt-4 flex justify-center">
                  <Button onClick={loadMore} busy={loadingMore()}>
                    Load more
                  </Button>
                </div>
              </Show>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  );
}

/** Tag filter: shows the active tag with a clear button, or a small input to type one. */
export function TagChip(props: { value: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = createSignal('');
  return (
    <Show
      when={props.value}
      fallback={
        <form
          class="shrink-0"
          onSubmit={(e) => {
            e.preventDefault();
            props.onChange(draft().trim().replace(/^#/, ''));
            setDraft('');
          }}
        >
          <label>
            <span class="sr-only">Filter by tag</span>
            <input
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              placeholder="#tag"
              class="h-8 w-20 rounded-full bg-surface px-3 text-[13px] font-medium text-ink ring-1 ring-line outline-none placeholder:text-ink-2 focus:w-32 focus:ring-2 focus:ring-accent motion-safe:transition-[width]"
            />
          </label>
        </form>
      }
    >
      <span class="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-accent-soft pr-1 pl-3 text-[13px] font-medium text-accent-text">
        #{props.value}
        <button type="button" class="rounded-full p-1 hover:bg-accent/10" aria-label={`Remove tag filter ${props.value}`} onClick={() => props.onChange('')}>
          <X class="size-3.5" aria-hidden="true" />
        </button>
      </span>
    </Show>
  );
}
