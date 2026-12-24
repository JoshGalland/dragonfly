import { For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { A } from '@solidjs/router';
import { Activity, RefreshCw } from 'lucide-solid';
import { api, type DfEvent } from '../lib/api';
import { ago, dateTime, dayLabel, label } from '../lib/format';
import { isAgent, now, store } from '../lib/store';
import { Avatar, Button, EmptyState, ErrorBox, Group, PageHeader, SelectChip, Skeleton, Spinner } from '../components/ui';
import { testEventText } from '../components/IssueTests';
import { createFeedPoller, prependNew } from '../lib/feed';
import { runEventText } from '../lib/runs';

interface Page {
  events: DfEvent[];
  next_after: number;
  next_before: number | null;
}
const PAGE = 50;
const POLL_MS = 20_000;

function sentence(e: DfEvent): string {
  switch (e.type) {
    case 'created':
      return `reported${e.data?.summary ? ` “${e.data.summary}”` : ''}`;
    case 'status_changed':
      return `moved it from ${label(e.old)} to ${label(e.new)}${e.data?.reason === 'regression' ? ' (regression)' : ''}`;
    case 'updated':
      return `changed ${label(e.field).toLowerCase()}${e.new && (e.new as string).length < 40 ? ` to ${e.new}` : ''}`;
    case 'note_added':
      return `added ${e.data?.visibility === 'private' ? 'a private ' : 'a '}${e.data?.kind ?? 'comment'} note`;
    case 'occurrence':
      return `reported another occurrence (#${e.new})`;
    case 'claimed':
      return 'claimed it';
    case 'claim_renewed':
      return 'renewed their claim';
    case 'claim_released':
      return 'released the claim';
    case 'tag_added':
      return `tagged it #${e.new}`;
    case 'tag_removed':
      return `removed tag #${e.old}`;
    case 'linked':
      return `linked it: ${String(e.new).replace(/_/g, ' ')}`;
    case 'agreement_updated':
      return `updated the working agreement (${label(e.field).toLowerCase()})`;
    case 'skill_saved':
      return `${e.data?.created ? 'added' : 'edited'} skill ${e.new}`;
    case 'skill_archived':
      return `archived skill ${e.new}`;
    case 'skill_restored':
      return `restored skill ${e.new}`;
    case 'brain_saved':
      return `${e.data?.created ? 'saved' : 'edited'} Brain ${e.data?.type ?? 'entry'} “${e.new}”`;
    case 'brain_proposed':
      return `proposed an edit to Brain entry “${e.new}”`;
    case 'brain_approved':
      return `approved Brain entry “${e.new}”`;
    case 'brain_rejected':
      return `rejected an edit to Brain entry “${e.new}”`;
    case 'brain_archived':
      return `archived Brain entry “${e.new}”`;
    case 'brain_marked':
      return `marked Brain entry “${e.new}” ${e.data?.mark === 'wrong' ? 'wrong' : 'helpful'}`;
    case 'brain_checked':
      return `checked Brain entry “${e.new}” and cleared what was said against it`;
    case 'lesson_replaced':
      return 'replaced an earlier lesson with a new one';
    case 'lesson_restored':
      return 'brought back a lesson that another had replaced';
    case 'no_lesson':
      return `said it holds no lesson: ${e.new}`;
    case 'brain_restored':
      return `restored Brain entry “${e.new}”`;
    case 'member_set':
      return `set ${e.data?.username ?? 'a member'}'s role to ${e.new}`;
    case 'review_requested':
      return 'asked for a review';
    case 'review_submitted':
      return e.new === 'approved' ? 'approved the work' : 'requested changes';
    case 'review_withdrawn':
      return 'withdrew the review request';
    case 'project_updated':
      return e.field === 'wip_limits'
        ? `set the WIP limits to ${Object.entries(JSON.parse(e.new ?? '{}') as Record<string, number>).map(([k, v]) => `${label(k)} ${v}`).join(', ') || 'none'}`
        : e.field === 'wip_mode'
          ? e.new === 'enforce' ? 'made full columns refuse agents' : 'made full columns only warn'
          : e.new === 'true' ? 'made next_issue hand out only Ready tickets' : 'turned off the Ready gate';
    default:
      return testEventText(e) ?? runEventText(e) ?? label(e.type).toLowerCase();
  }
}

export function ActivityFeed() {
  const [project, setProject] = createSignal('');
  const [events, setEvents] = createSignal<DfEvent[]>([]);
  const [before, setBefore] = createSignal<number | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);

  // Every request checks it still belongs to the feed on screen: a reload (Refresh, another project) makes earlier
  // answers stale, so an old project's events never land in the new feed.
  const poller = createFeedPoller<DfEvent>({
    fetchPage: (after, limit) => api.get<Page>('/events', { order: 'asc', limit, after, project: project() || undefined }),
    onNew: (newestFirst) => setEvents((x) => prependNew(x, newestFirst)),
  });

  const load = async () => {
    const t = poller.begin();
    setLoading(true);
    setError(null);
    try {
      const r = await api.get<Page>('/events', { order: 'desc', limit: PAGE, project: project() || undefined });
      if (!poller.current(t)) return;
      setEvents(r.events);
      setBefore(r.next_before);
      poller.caughtUp(r.next_after);
      setLoaded(true);
    } catch (e) {
      if (poller.current(t)) setError(e);
    } finally {
      if (poller.current(t)) setLoading(false);
    }
  };
  const older = async () => {
    const b = before();
    if (b == null) return;
    const t = poller.token();
    setLoading(true);
    try {
      const r = await api.get<Page>('/events', { order: 'desc', limit: PAGE, before: b, project: project() || undefined });
      if (!poller.current(t)) return;
      setEvents((x) => [...x, ...r.events.filter((e) => !x.some((y) => y.id === e.id))]);
      setBefore(r.next_before);
    } catch (e) {
      if (poller.current(t)) setError(e);
    } finally {
      if (poller.current(t)) setLoading(false);
    }
  };
  const poll = async () => {
    if (document.visibilityState !== 'visible' || !loaded()) return;
    try {
      await poller.poll();
    } catch {
      // keep the feed as it is; the next poll retries
    }
  };

  onMount(() => {
    void load();
    const t = setInterval(poll, POLL_MS);
    const vis = () => document.visibilityState === 'visible' && void poll();
    document.addEventListener('visibilitychange', vis);
    onCleanup(() => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', vis);
    });
  });

  const days = createMemo(() => {
    const out: { day: string; items: DfEvent[] }[] = [];
    for (const e of events()) {
      const d = dayLabel(e.at);
      const last = out[out.length - 1];
      if (last?.day === d) last.items.push(e);
      else out.push({ day: d, items: [e] });
    }
    return out;
  });

  return (
    <div class="animate-page">
      <PageHeader
        title="Activity"
        subtitle="What people and agents did, newest first. Updates every 20 seconds."
        actions={
          <Button size="sm" onClick={load} busy={loading() && loaded()} icon={<RefreshCw class="size-3.5" aria-hidden="true" />} aria-label="Refresh">
            <span class="hidden sm:inline">Refresh</span>
          </Button>
        }
      >
        <div class="mt-3">
          <SelectChip
            label="Project"
            value={project()}
            options={[{ value: '', label: 'All projects' }, ...(store.projects() ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))]}
            onChange={(v) => {
              setProject(v);
              void load();
            }}
          />
        </div>
      </PageHeader>
      <div class="mt-5 flex flex-col gap-6">
        <Show when={error()}>
          <ErrorBox error={error()} />
        </Show>
        <Show when={loaded()} fallback={<Show when={!error()}><Skeleton rows={6} /></Show>}>
          <For
            each={days()}
            fallback={
              <Group>
                <EmptyState icon={<Activity class="size-7" aria-hidden="true" />} title="No activity yet" body="Reports, status changes, notes and claims show up here as they happen." />
              </Group>
            }
          >
            {(d) => (
              <Group title={d.day}>
                <For each={d.items}>
                  {(e) => (
                    <div class="flex gap-3 px-4 py-3">
                      <Avatar name={e.actor} agent={isAgent(e.actor)} />
                      <p class="min-w-0 flex-1 text-[15px] leading-snug">
                        <span class="font-semibold">{e.actor}</span> <span class="text-ink-2">{sentence(e)}</span>
                        <Show when={e.issue}>
                          {' '}
                          <A href={`/issues/${e.issue}`} class="font-mono text-[13px] font-medium whitespace-nowrap text-accent-text hover:underline">
                            {e.issue}
                          </A>
                        </Show>
                        <Show when={!e.issue && e.project}>
                          {' '}
                          <A href={`/projects/${e.project}`} class="font-mono text-[13px] font-medium text-accent-text hover:underline">
                            {e.project}
                          </A>
                        </Show>
                      </p>
                      <span class="shrink-0 pt-0.5 text-xs text-ink-3" title={dateTime(e.at)}>
                        {ago(e.at, now())}
                      </span>
                    </div>
                  )}
                </For>
              </Group>
            )}
          </For>
          <Show when={before() != null}>
            <div class="flex justify-center">
              <Button onClick={older} busy={loading()}>
                Load older
              </Button>
            </div>
          </Show>
          <Show when={loading() && !loaded()}>
            <Spinner />
          </Show>
        </Show>
      </div>
    </div>
  );
}
