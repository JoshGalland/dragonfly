import { For, Show, createResource, createSignal, type JSX } from 'solid-js';
import { ProjectRepos } from '../components/git/ProjectRepos';
import { RunnerSettings } from '../components/runs/RunnerSettings';
import { Schedules } from '../components/runs/Schedules';
import { A, useParams, useSearchParams } from '@solidjs/router';
import { ChevronLeft, ChevronRight, Pencil, Plus, Rocket, Sparkles } from 'lucide-solid';
import {
  api, enc, FUNCTION_NAME, DONE_RULES, OPEN_STATUSES, ROLE_NAMES, SEVERITIES, STATUSES, TICKET_TYPES, type DoneMode, type DoneRule, type Project, type Status, type Summary, type VersionReport, type WipMode,
  type WorkingAgreement,
} from '../lib/api';
import { dateTime, label, plural } from '../lib/format';
import { can, isAgent, store, toast } from '../lib/store';
import { Avatar, Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Row, Segmented, Select, Skeleton, StatusPill, TextArea, TypeIcon, cx, opts, statusDot } from '../components/ui';
import { Markdown } from '../components/Markdown';
import { SkillAudience } from './Skills';
import { EditsSetting } from '../components/knowledge/KnowledgeBits';
import { safe } from '../lib/resource';

type Tab = 'overview' | 'roadmap' | 'changelog' | 'agents' | 'team';
const TABS: { value: Tab; label: string }[] = [
  { value: 'overview', label: 'Overview' },
  { value: 'roadmap', label: 'Roadmap' },
  { value: 'changelog', label: 'Changelog' },
  { value: 'agents', label: 'Agents' },
  { value: 'team', label: 'Setup' },
];

export function ProjectView() {
  const params = useParams<{ key: string }>();
  const [sp, setSp] = useSearchParams<{ tab?: string }>();
  const tab = () => (TABS.some((t) => t.value === sp.tab) ? (sp.tab as Tab) : 'overview');
  const [projectRes, { mutate }] = createResource(() => params.key, (k) => api.get<Project>(`/projects/${enc(k)}`));
  const [summaryRes] = createResource(() => params.key, (k) => api.get<Summary>('/summary', { project: k }));
  const [roadmapRes, { refetch: refetchRoadmap }] = createResource(() => params.key, (k) => api.get<VersionReport>(`/projects/${enc(k)}/roadmap`));
  const [changelogRes, { refetch: refetchChangelog }] = createResource(() => params.key, (k) => api.get<VersionReport>(`/projects/${enc(k)}/changelog`));
  const [project, summary, roadmap, changelog] = [safe(projectRes), safe(summaryRes), safe(roadmapRes), safe(changelogRes)];
  const refreshVersions = () => {
    void refetchRoadmap();
    void refetchChangelog();
  };

  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A href="/projects" class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> Projects
          </A>
        }
        title={project()?.name ?? params.key}
        subtitle={
          project() ? (
            <>
              <span class="font-mono">{project()!.key}</span>
              {project()!.parent ? ` · part of ${project()!.parent}` : ''} · you are {label(project()!.your_role).toLowerCase()}
            </>
          ) : (
            ' '
          )
        }
        actions={
          <A href={`/?project=${params.key}`} class="hidden h-9 items-center rounded-full bg-fill px-3.5 text-[15px] font-medium hover:bg-fill-strong sm:inline-flex">
            View tickets
          </A>
        }
      >
        <Segmented class="mt-3 w-full sm:w-auto" label="Section" options={TABS} value={tab()} onChange={(v) => setSp({ tab: v === 'overview' ? undefined : v }, { replace: true })} />
      </PageHeader>

      <div class="mt-5">
        <Show when={project.error}>
          <ErrorBox error={project.error} />
        </Show>
        <Show when={project()} fallback={<Show when={!project.error}><Skeleton rows={4} /></Show>}>
          {(p) => (
            <>
              <Show when={tab() === 'overview'}>
                <Overview project={p()} summary={summary()} roadmap={roadmap()} />
              </Show>
              <Show when={tab() === 'roadmap'}>
                <Versions report={roadmap()} error={roadmap.error} kind="roadmap" project={p().key} />
              </Show>
              <Show when={tab() === 'changelog'}>
                <Versions report={changelog()} error={changelog.error} kind="changelog" project={p().key} />
              </Show>
              <Show when={tab() === 'agents'}>
                <Agents project={p()} onChange={(next) => mutate((cur) => (cur ? { ...cur, ...next } : cur))} />
                <Schedules project={p()} />
              </Show>
              <Show when={tab() === 'team'}>
                <Setup
                  project={p()}
                  onChange={(next) => {
                    mutate((cur) => (cur ? { ...cur, ...next } : cur));
                    refreshVersions();
                  }}
                />
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}

function Stat(props: { label: string; value: number | undefined; href?: string }) {
  const body = (
    <>
      <span class="block text-[28px] leading-none font-bold tracking-tight tabular-nums">{props.value ?? '–'}</span>
      <span class="mt-1.5 block text-[13px] text-ink-3">{props.label}</span>
    </>
  );
  const cls = 'block rounded-2xl bg-surface px-4 py-4 shadow-card ring-1 ring-line';
  return (
    <Show when={props.href} fallback={<div class={cls}>{body}</div>}>
      <A href={props.href!} class={cx(cls, 'transition-colors hover:bg-fill/60')}>
        {body}
      </A>
    </Show>
  );
}

/** A labelled bar: the count is always printed, so the bar is never the only signal. */
function Bar(props: { label: JSX.Element; value: number; max: number; tone?: string; href?: string }) {
  const pct = () => (props.max ? Math.max(2, Math.round((props.value / props.max) * 100)) : 0);
  const inner = (
    <>
      <span class="w-28 shrink-0 truncate text-sm text-ink-2">{props.label}</span>
      <span class="h-2 flex-1 overflow-hidden rounded-full bg-fill" aria-hidden="true">
        <span class={cx('block h-full rounded-full', props.tone ?? 'bg-accent')} style={{ width: `${pct()}%` }} />
      </span>
      <span class="w-8 shrink-0 text-right text-sm font-medium tabular-nums">{props.value}</span>
    </>
  );
  return (
    <Show when={props.href} fallback={<div class="flex items-center gap-3 px-4 py-2.5">{inner}</div>}>
      <A href={props.href!} class="flex items-center gap-3 px-4 py-2.5 hover:bg-fill/60">
        {inner}
      </A>
    </Show>
  );
}

function Overview(props: { project: Project; summary: Summary | undefined; roadmap: VersionReport | undefined }) {
  const s = () => props.summary;
  const open = () => Object.values(s()?.open_by_project ?? {}).reduce((a, b) => a + b, 0);
  const types = () => TICKET_TYPES.filter((x) => s()?.open_by_type?.[x]);
  const maxType = () => Math.max(0, ...Object.values(s()?.open_by_type ?? {}));
  const sevs = () => [...SEVERITIES].reverse().filter((x) => s()?.open_by_severity[x]);
  const maxSev = () => Math.max(0, ...Object.values(s()?.open_by_severity ?? {}));
  const handlers = () => Object.entries(s()?.open_by_handler ?? {}).sort((a, b) => b[1] - a[1]);
  const maxH = () => Math.max(0, ...handlers().map(([, n]) => n));
  const key = props.project.key;
  return (
    <div class="flex flex-col gap-6">
      <Show when={props.project.description}>
        <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">{props.project.description}</p>
      </Show>
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Open" value={s() ? open() : undefined} href={`/?project=${key}`} />
        <Stat label="Unclaimed open" value={s()?.unclaimed_open} />
        <Stat label="Resolved" value={s() ? (s()!.by_status.resolved ?? 0) : undefined} href={`/?project=${key}&status=resolved`} />
        <Stat label="Closed" value={s() ? (s()!.by_status.closed ?? 0) : undefined} href={`/?project=${key}&status=closed`} />
      </div>
      <div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Group title="By status">
          <For each={STATUSES.filter((x) => s()?.by_status[x])} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No tickets yet</p>}>
            {(x) => (
              <Bar
                label={
                  <span class="inline-flex items-center gap-2">
                    <span class={cx('size-2 rounded-full', statusDot(x))} aria-hidden="true" />
                    {label(x)}
                  </span>
                }
                value={s()!.by_status[x]!}
                max={Math.max(...Object.values(s()!.by_status))}
                tone="bg-ink-3/60"
              />
            )}
          </For>
        </Group>
        <Group title="Open by type">
          <For each={types()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">Nothing open</p>}>
            {(x) => (
              <Bar
                label={
                  <span class="inline-flex items-center gap-2">
                    <TypeIcon type={x} />
                    {label(x)}
                  </span>
                }
                value={s()!.open_by_type[x]!}
                max={maxType()}
                href={`/?project=${key}&type=${x}`}
                tone="bg-ink-3/60"
              />
            )}
          </For>
        </Group>
        <Group title="Open by severity">
          <For each={sevs()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">Nothing open</p>}>
            {(x) => <Bar label={label(x)} value={s()!.open_by_severity[x]!} max={maxSev()} tone={x === 'crash' || x === 'block' ? 'bg-rose-500/80' : x === 'major' ? 'bg-amber-500/80' : 'bg-ink-3/60'} />}
          </For>
        </Group>
        <Group title="Open by handler">
          <For each={handlers()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">Nothing open</p>}>
            {([h, n]) => (
              <Bar
                label={h === 'none' ? 'Unassigned' : h}
                value={n}
                max={maxH()}
                href={`/?project=${key}&handler=${h === 'none' ? 'none' : enc(h)}`}
              />
            )}
          </For>
        </Group>
        <Group title="Next versions">
          <For each={props.roadmap?.versions.slice(0, 3)} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No upcoming versions</p>}>
            {(v) => <Progress name={v.name} done={v.done} total={v.total} />}
          </For>
        </Group>
      </div>
    </div>
  );
}

function Progress(props: { name: string; done: number; total: number }) {
  const pct = () => (props.total ? Math.round((props.done / props.total) * 100) : 0);
  return (
    <div class="px-4 py-3">
      <div class="mb-1.5 flex items-baseline justify-between gap-2">
        <span class="text-[15px] font-medium">{props.name}</span>
        <span class="text-sm text-ink-3 tabular-nums">
          {props.done} of {props.total} done · {pct()}%
        </span>
      </div>
      <div
        class="h-2 overflow-hidden rounded-full bg-fill"
        role="progressbar"
        aria-label={`${props.name} progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct()}
      >
        <div class="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct()}%` }} />
      </div>
    </div>
  );
}

function Versions(props: { report: VersionReport | undefined; error: unknown; kind: 'roadmap' | 'changelog'; project: string }) {
  return (
    <>
      <Show when={props.error}>
        <ErrorBox error={props.error} />
      </Show>
      <Show when={props.report} fallback={<Show when={!props.error}><Skeleton rows={3} /></Show>}>
        <Show
          when={props.report!.versions.length}
          fallback={
            <Group>
              <EmptyState
                icon={<Rocket class="size-7" aria-hidden="true" />}
                title={props.kind === 'roadmap' ? 'No upcoming versions' : 'Nothing released yet'}
                body={
                  props.kind === 'roadmap'
                    ? 'Add a version under Setup, then set it as the target version on tickets.'
                    : 'Release a version under Setup; tickets fixed in it appear here.'
                }
              />
            </Group>
          }
        >
          <div class="flex flex-col gap-6">
            <For each={props.kind === 'changelog' ? [...props.report!.versions].reverse() : props.report!.versions}>
              {(v) => (
                <section class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line">
                  <Show
                    when={props.kind === 'roadmap'}
                    fallback={
                      <div class="flex items-baseline justify-between gap-2 px-4 py-3">
                        <h3 class="text-[17px] font-semibold">{v.name}</h3>
                        <span class="text-sm text-ink-3">{v.released_at ? `Released ${dateTime(v.released_at)}` : ''}</span>
                      </div>
                    }
                  >
                    <Progress name={v.name} done={v.done} total={v.total} />
                  </Show>
                  <Show when={v.description}>
                    <p class="px-4 pb-3 text-sm text-ink-2">{v.description}</p>
                  </Show>
                  <div class="divide-y divide-line border-t border-line">
                    <For each={v.issues} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">{props.kind === 'roadmap' ? 'No tickets target this version yet' : 'No fixed tickets'}</p>}>
                      {(i) => (
                        <A href={`/issues/${i.key}`} class="flex items-center gap-3 px-4 py-2.5 hover:bg-fill/60">
                          <span class="w-14 shrink-0 font-mono text-[13px] text-ink-3">{i.key}</span>
                          <span title={`Type: ${label(i.type)}`} class="inline-flex">
                            <TypeIcon type={i.type} />
                            <span class="sr-only">{label(i.type)}</span>
                          </span>
                          <span class={cx('min-w-0 flex-1 truncate text-[15px]', (i.status === 'resolved' || i.status === 'closed') && props.kind === 'roadmap' && 'text-ink-3 line-through decoration-line-strong')}>
                            {i.summary}
                          </span>
                          <StatusPill status={i.status} />
                        </A>
                      )}
                    </For>
                  </div>
                </section>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </>
  );
}

function Setup(props: { project: Project; onChange: (p: Partial<Project>) => void }) {
  const manager = () => can(props.project.key, 'manager');
  const key = () => props.project.key;
  const [member, setMember] = createSignal('');
  const [role, setRole] = createSignal('developer');
  const [functions, setFunctions] = createSignal('');
  const [category, setCategory] = createSignal('');
  const [version, setVersion] = createSignal('');
  const [busy, setBusy] = createSignal<string | null>(null);

  const run = async (what: string, fn: () => Promise<Partial<Project>>, done: string) => {
    setBusy(what);
    try {
      props.onChange(await fn());
      toast(done);
      return true;
    } catch (e) {
      toast(e instanceof Error ? `${e.message}${(e as any).hint ? `. ${(e as any).hint}` : ''}` : String(e), 'error');
      return false;
    } finally {
      setBusy(null);
    }
  };

  return (
    <div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <div class="flex flex-col gap-6">
        <Group
          title="Members"
          footer={
            manager()
              ? 'Handlers need the developer role. You can grant roles up to your own. Functions (lead, web, ios...) say what someone does here: skills for a function go to its members.'
              : undefined
          }
        >
          <For each={props.project.members} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No members yet</p>}>
            {(m) => (
              <div class="flex items-center gap-3 px-4 py-2.5">
                <Avatar name={m.username} agent={m.kind === 'agent'} />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-[15px]">{m.username}</span>
                  <span class="block text-xs text-ink-3">{m.kind === 'agent' ? 'Agent' : 'Human'}</span>
                </span>
                <span class="flex flex-wrap justify-end gap-1" aria-label={`Functions of ${m.username}`}>
                  <For each={m.functions ?? []}>{(f) => <span class="rounded-full bg-accent-soft px-2 py-0.5 font-mono text-xs text-accent-text">{f}</span>}</For>
                </span>
                <span class="text-sm text-ink-2">{label(m.role)}</span>
              </div>
            )}
          </For>
          <Show when={manager()}>
            <form
              class="flex flex-wrap items-center gap-2 px-4 py-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!member()) return;
                const fns = splitList(functions().toLowerCase());
                const ok = await run(
                  'member',
                  async () => ({ members: (await api.put<{ members: Project['members'] }>(`/projects/${enc(key())}/members`, { username: member(), role: role(), functions: fns })).members }),
                  `${member()} is now ${role()}${fns.length ? `, functions ${fns.join(', ')}` : ''}`,
                );
                if (ok) {
                  setMember('');
                  setFunctions('');
                }
              }}
            >
              <div class="min-w-36 flex-1">
                <Select
                  aria-label="User"
                  value={member()}
                  onChange={(e) => {
                    setMember(e.currentTarget.value);
                    const cur = props.project.members.find((x) => x.username === e.currentTarget.value);
                    if (cur && cur.role !== 'admin') setRole(cur.role);
                    setFunctions((cur?.functions ?? []).join(', '));
                  }}
                  options={[{ value: '', label: 'Choose a user…' }, ...(store.users() ?? []).map((u) => ({ value: u.username, label: `${u.username}${isAgent(u.username) ? ' (agent)' : ''}` }))]}
                />
              </div>
              <div class="w-36">
                <Select aria-label="Role" value={role()} onChange={(e) => setRole(e.currentTarget.value)} options={opts(ROLE_NAMES)} />
              </div>
              <div class="min-w-40 flex-1">
                <Input
                  aria-label="Functions"
                  title="Comma-separated, e.g. lead, web (at most 8)"
                  value={functions()}
                  onInput={(e) => setFunctions(e.currentTarget.value)}
                  placeholder="Functions, e.g. lead, web"
                  autocomplete="off"
                  class="h-9"
                />
              </div>
              <Button type="submit" variant="primary" size="sm" busy={busy() === 'member'} disabled={!member() || splitList(functions().toLowerCase()).some((f) => !FUNCTION_NAME.test(f))}>
                Save member
              </Button>
            </form>
          </Show>
        </Group>
        <ProjectRepos project={props.project} manager={manager()} />
        <RunnerSettings project={props.project} />
      </div>

      <div class="flex flex-col gap-6">
        <FlowSettings project={props.project} manager={manager()} onChange={props.onChange} />
        <QualitySettings project={props.project} manager={manager()} onChange={props.onChange} />
        <Group title="Versions">
          <For each={props.project.versions} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No versions yet</p>}>
            {(v) => (
              <div class="flex min-h-11 items-center gap-3 px-4 py-2">
                <span class="min-w-0 flex-1 truncate text-[15px]">{v.name}</span>
                <Show
                  when={!v.released}
                  fallback={<span class="text-sm text-ink-3">Released {v.released_at ? dateTime(v.released_at).split(',')[0] : ''}</span>}
                >
                  <span class="text-sm text-ink-3">Upcoming</span>
                  <Show when={manager()}>
                    <Button
                      size="sm"
                      variant="plain"
                      busy={busy() === 'release:' + v.name}
                      onClick={() =>
                        run(
                          'release:' + v.name,
                          async () => ({ versions: (await api.patch<{ versions: Project['versions'] }>(`/projects/${enc(key())}/versions/${enc(v.name)}`, { released: true })).versions }),
                          `${v.name} released`,
                        )
                      }
                    >
                      Release
                    </Button>
                  </Show>
                </Show>
              </div>
            )}
          </For>
          <Show when={manager()}>
            <AddRow
              placeholder="New version, e.g. 0.4.0"
              value={version()}
              setValue={setVersion}
              busy={busy() === 'version'}
              onAdd={async () => {
                if (await run('version', async () => ({ versions: (await api.post<{ versions: Project['versions'] }>(`/projects/${enc(key())}/versions`, { name: version().trim() })).versions }), `Version ${version().trim()} added`))
                  setVersion('');
              }}
            />
          </Show>
        </Group>

        <Group title="Categories">
          <Show when={props.project.categories.length} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No categories yet</p>}>
            <div class="flex flex-wrap gap-1.5 px-4 py-3">
              <For each={props.project.categories}>{(c) => <span class="rounded-full bg-fill px-2.5 py-1 text-sm text-ink-2">{c}</span>}</For>
            </div>
          </Show>
          <Show when={manager()}>
            <AddRow
              placeholder="New category, e.g. Bluetooth"
              value={category()}
              setValue={setCategory}
              busy={busy() === 'category'}
              onAdd={async () => {
                if (await run('category', async () => ({ categories: (await api.post<{ categories: string[] }>(`/projects/${enc(key())}/categories`, { name: category().trim() })).categories }), `Category ${category().trim()} added`))
                  setCategory('');
              }}
            />
          </Show>
        </Group>

        <Show when={props.project.subprojects.length}>
          <Group title="Subprojects">
            <For each={props.project.subprojects}>
              {(s) => (
                <Row label={s}>
                  <A href={`/projects/${s}`} class="text-accent-text hover:underline">
                    Open
                  </A>
                </Row>
              )}
            </For>
          </Group>
        </Show>
        <Show when={!manager()}>
          <p class="px-4 text-xs text-ink-3">Managers can add versions, categories and members. {plural(props.project.members.length, 'member')}.</p>
        </Show>
      </div>
    </div>
  );
}

/**
 * Flow: a WIP limit per board column, warn or enforce, and the Ready gate. Everyone sees them; managers change them.
 */
function FlowSettings(props: { project: Project; manager: boolean; onChange: (p: Partial<Project>) => void }) {
  const flow = () => props.project.flow;
  const [limits, setLimits] = createSignal<Record<string, string>>({});
  const [busy, setBusy] = createSignal(false);
  const value = (s: Status) => limits()[s] ?? String(flow().wip_limits[s] ?? '');
  const dirty = () => OPEN_STATUSES.some((s) => value(s) !== String(flow().wip_limits[s] ?? ''));
  const save = async (body: Record<string, unknown>, done: string) => {
    setBusy(true);
    try {
      const p = await api.patch<Project>(`/projects/${enc(props.project.key)}`, body);
      props.onChange({ flow: p.flow });
      setLimits({});
      toast(done);
    } catch (e) {
      toast(e instanceof Error ? `${e.message}${(e as any).hint ? `. ${(e as any).hint}` : ''}` : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const saveLimits = (e: SubmitEvent) => {
    e.preventDefault();
    const wip: Record<string, number | null> = {};
    for (const s of OPEN_STATUSES) {
      const v = value(s).trim();
      if (v === String(flow().wip_limits[s] ?? '')) continue;
      wip[s] = v === '' || v === '0' ? null : Number(v);
    }
    void save({ wip_limits: wip }, 'WIP limits saved');
  };
  return (
    <Group
      title="Flow"
      footer={
        props.manager
          ? 'A limit caps the tickets in a board column. Warn lets every move through with a warning; enforce refuses agents (people still only get a warning). Leave a limit empty for none.'
          : 'Managers set WIP limits and the Ready gate.'
      }
    >
      <form onSubmit={saveLimits} aria-label="WIP limits">
        <For each={flow().columns}>
          {(c) => (
            <div class="flex min-h-11 items-center gap-3 px-4 py-1.5">
              <span class={cx('size-2 rounded-full', statusDot(c.status))} aria-hidden="true" />
              <label for={`wip-${c.status}`} class="min-w-0 flex-1 text-[15px]">
                {label(c.status)}
              </label>
              <span class={cx('shrink-0 text-sm whitespace-nowrap tabular-nums', c.over ? 'font-medium text-red-700 dark:text-red-300' : 'text-ink-3')}>
                {c.count}
                {c.limit !== null ? ` of ${c.limit}` : ''}
              </span>
              <Show when={props.manager} fallback={<span class="w-20 shrink-0 text-right text-sm text-ink-2">{c.limit ?? 'No limit'}</span>}>
                <div class="w-20 shrink-0">
                  <Input
                  id={`wip-${c.status}`}
                  type="number"
                  min="1"
                  max="1000"
                  inputmode="numeric"
                  placeholder="None"
                  value={value(c.status)}
                  onInput={(e) => setLimits((l) => ({ ...l, [c.status]: e.currentTarget.value }))}
                  class="h-9 text-right tabular-nums"
                  />
                </div>
              </Show>
            </div>
          )}
        </For>
        <Show when={props.manager}>
          <div class="flex justify-end px-4 py-2">
            <Button type="submit" size="sm" variant="primary" busy={busy()} disabled={!dirty()}>
              Save limits
            </Button>
          </div>
        </Show>
      </form>
      <Row label="When a column is full">
        <Show when={props.manager} fallback={<span>{flow().wip_mode === 'enforce' ? 'Refuse agents' : 'Warn'}</span>}>
          <Segmented
            label="When a column is full"
            size="sm"
            value={flow().wip_mode}
            onChange={(v: WipMode) => void save({ wip_mode: v }, v === 'enforce' ? 'Agents are now refused moves into a full column' : 'Full columns now only warn')}
            options={[
              { value: 'warn', label: 'Warn' },
              { value: 'enforce', label: 'Refuse agents' },
            ]}
          />
        </Show>
      </Row>
      <Row label="Agents get only Ready tickets">
        <Show when={props.manager} fallback={<span>{flow().require_ready ? 'Yes' : 'No'}</span>}>
          <Segmented
            label="Agents get only Ready tickets"
            size="sm"
            value={flow().require_ready ? 'on' : 'off'}
            onChange={(v) => void save({ require_ready: v === 'on' }, v === 'on' ? 'next_issue now hands out only Ready tickets' : 'next_issue hands out any open ticket')}
            options={[
              { value: 'off', label: 'No' },
              { value: 'on', label: 'Yes' },
            ]}
          />
        </Show>
      </Row>
    </Group>
  );
}

function AddRow(props: { placeholder: string; value: string; setValue: (v: string) => void; busy: boolean; onAdd: () => void }) {
  return (
    <form
      class="flex items-center gap-2 px-4 py-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (props.value.trim()) props.onAdd();
      }}
    >
      <label class="flex-1">
        <span class="sr-only">{props.placeholder}</span>
        <Input value={props.value} onInput={(e) => props.setValue(e.currentTarget.value)} placeholder={props.placeholder} class="h-9" />
      </label>
      <Button type="submit" size="sm" variant="plain" busy={props.busy} disabled={!props.value.trim()} icon={<Plus class="size-4" aria-hidden="true" />}>
        Add
      </Button>
    </form>
  );
}

const AGREEMENT_PARTS: { key: keyof Omit<WorkingAgreement, 'updated_at' | 'updated_by'>; label: string; hint: string; placeholder: string }[] = [
  { key: 'instructions', label: 'Instructions', hint: 'How to work on this project: conventions, commands, who to ask.', placeholder: 'Run `npm test` before every commit.' },
  { key: 'definition_of_done', label: 'Definition of done', hint: 'A Markdown checklist a ticket must meet before it is resolved.', placeholder: '- [ ] A test proves the fix\n- [ ] Docs updated' },
  { key: 'no_go_areas', label: 'No-go areas', hint: 'What agents must not touch or do.', placeholder: 'Never change the database schema without a manager.' },
];

/** The project's working agreement and skills: what every agent on the project reads. */
function Agents(props: { project: Project; onChange: (p: Partial<Project>) => void }) {
  const manager = () => can(props.project.key, 'manager');
  const wa = () => props.project.working_agreement;
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal({ instructions: '', definition_of_done: '', no_go_areas: '' });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const startEdit = () => {
    setDraft({ instructions: wa().instructions, definition_of_done: wa().definition_of_done, no_go_areas: wa().no_go_areas });
    setError(null);
    setEditing(true);
  };
  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await api.patch<Project>(`/projects/${enc(props.project.key)}`, { working_agreement: draft() });
      props.onChange({ working_agreement: p.working_agreement });
      setEditing(false);
      toast('Working agreement saved. Agents get it from get_project now, and in AGENTS.md at their next dfly sync.');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const empty = () => !wa().instructions.trim() && !wa().definition_of_done.trim() && !wa().no_go_areas.trim();
  // Every skill that applies in the project, whoever it is for (get_project lists only the ones for your functions).
  const [allRes] = createResource(
    () => props.project.key,
    (k) => api.get<{ skills: Project['skills'] }>('/skills', { project: k, audience: 'all' }),
  );
  const all = safe(allRes);
  const list = () => all()?.skills ?? props.project.skills;
  const own = () => list().filter((s) => s.scope === 'project');
  const global = () => list().filter((s) => s.scope === 'global');
  return (
    <div class="grid grid-cols-1 gap-6 lg:grid-cols-[3fr_2fr]">
      <Group
        title="Working agreement"
        action={
          <Show when={manager() && !editing()}>
            <Button size="sm" variant="plain" icon={<Pencil class="size-4" aria-hidden="true" />} onClick={startEdit}>
              Edit
            </Button>
          </Show>
        }
        footer={
          wa().updated_at
            ? `Updated by ${wa().updated_by ?? 'someone'} on ${dateTime(wa().updated_at)}. Agents read it with get_project; dfly sync copies it into AGENTS.md.`
            : 'Agents read it with get_project; dfly sync copies it into AGENTS.md.'
        }
      >
        <Show
          when={editing()}
          fallback={
            <Show
              when={!empty()}
              fallback={
                <p class="px-4 py-3 text-[15px] text-ink-3">
                  {manager() ? 'No working agreement yet. Set the rules every agent on this project should follow.' : 'No working agreement yet. Managers set it.'}
                </p>
              }
            >
              <For each={AGREEMENT_PARTS.filter((part) => wa()[part.key].trim())}>
                {(part) => (
                  <section class="px-4 py-3" aria-label={part.label}>
                    <h3 class="mb-1.5 text-[13px] font-medium tracking-wide text-ink-3 uppercase">{part.label}</h3>
                    <Markdown text={wa()[part.key]} />
                  </section>
                )}
              </For>
            </Show>
          }
        >
          <form class="flex flex-col gap-4 px-4 py-4" onSubmit={save} aria-label="Working agreement">
            <Show when={error()}>
              <ErrorBox error={error()} />
            </Show>
            <For each={AGREEMENT_PARTS}>
              {(part) => (
                <Field label={part.label} id={`wa-${part.key}`} hint={part.hint}>
                  <TextArea
                    id={`wa-${part.key}`}
                    value={draft()[part.key]}
                    onInput={(e) => setDraft({ ...draft(), [part.key]: e.currentTarget.value })}
                    placeholder={part.placeholder}
                    class="min-h-28 font-mono text-[14px]"
                  />
                </Field>
              )}
            </For>
            <div class="flex justify-end gap-2">
              <Button onClick={() => setEditing(false)}>Cancel</Button>
              <Button type="submit" variant="primary" busy={busy()}>
                Save agreement
              </Button>
            </div>
          </form>
        </Show>
      </Group>

      <div class="flex flex-col gap-6">
        <Group title="Skills and Brain entries">
          <EditsSetting space={props.project.key} value={props.project.knowledge_edits} canSet={manager() && store.me()?.kind === 'human'} onChange={(v) => props.onChange({ knowledge_edits: v })} />
          <A href={`/brain?space=${enc(props.project.key)}&section=changes`} class="flex min-h-11 items-center justify-between gap-2 px-4 py-2.5 text-[15px] hover:bg-fill/60">
            Recent changes
            <ChevronRight class="size-4 text-ink-3" aria-hidden="true" />
          </A>
        </Group>
        <Group
          title={`${props.project.key} skills`}
          action={
            <Show when={manager() || (props.project.knowledge_edits === 'direct' && can(props.project.key, 'developer'))}>
              <A href={`/skills/new?project=${enc(props.project.key)}`} class="inline-flex h-8 items-center gap-1 rounded-full px-3 text-[13px] font-medium text-accent-text hover:bg-accent-soft">
                <Plus class="size-4" aria-hidden="true" /> New skill
              </A>
            </Show>
          }
        >
          <For each={own()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No project skills yet</p>}>{(s) => <SkillLink skill={s} />}</For>
        </Group>
        <Group title="Global skills used here" footer="A project skill with the same name replaces the global one in this project. A skill for some functions goes only to members with one of them.">
          <For each={global()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">None</p>}>{(s) => <SkillLink skill={s} />}</For>
        </Group>
        <A href="/skills" class="px-4 text-sm text-accent-text hover:underline">
          All skills
        </A>
      </div>
    </div>
  );
}

function SkillLink(props: { skill: Project['skills'][number] }) {
  return (
    <A href={`/skills/${props.skill.id}`} class="flex items-center gap-3 px-4 py-2.5 hover:bg-fill/60">
      <Sparkles class="size-4 shrink-0 text-accent-text" aria-hidden="true" />
      <span class="min-w-0 flex-1">
        <span class="block truncate font-mono text-[15px]">{props.skill.name}</span>
        <span class="block truncate text-sm text-ink-3">{props.skill.description}</span>
      </span>
      <SkillAudience audience={props.skill.audience ?? []} alwaysLoad={!!props.skill.always_load} />
      <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

const DONE_RULE_TEXT: Record<DoneRule, { label: string; hint: string }> = {
  tests_verified: { label: 'Tests verified', hint: 'Every test of the ticket passes, run since it was last reopened' },
  commit_recorded: { label: 'Commit recorded', hint: 'A commit on the ticket, or on a test run' },
  reviewed: { label: 'Reviewed by someone else', hint: 'An approved review by someone who did not do the work' },
  docs_linked: { label: 'Docs linked', hint: 'At least one documentation link' },
  change_merged: { label: 'Change merged', hint: "The ticket's change is merged" },
  checks_passing: { label: 'Checks passing', hint: "Every CI check on the change's latest commit passes" },
  lesson_recorded: { label: 'Lesson recorded (bugs)', hint: 'A bug has a lesson for the next agent, or says why there is none' },
};

/** Comma-separated text to a list. */
const splitList = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Quality gates: the Definition of Done the server checks (off, warn or enforce, and which rules) and the tags and
 * categories whose issues need a person's sign-off. Everyone sees them; managers change them.
 */
function QualitySettings(props: { project: Project; manager: boolean; onChange: (p: Partial<Project>) => void }) {
  const done = () => props.project.done;
  const signoff = () => props.project.signoff;
  const [busy, setBusy] = createSignal(false);
  const [tags, setTags] = createSignal<string | null>(null);
  const [cats, setCats] = createSignal<string | null>(null);
  const tagText = () => tags() ?? signoff().tags.join(', ');
  const catText = () => cats() ?? signoff().categories.join(', ');
  const signoffDirty = () => tagText() !== signoff().tags.join(', ') || catText() !== signoff().categories.join(', ');
  const save = async (body: Record<string, unknown>, what: string) => {
    setBusy(true);
    try {
      const p = await api.patch<Project>(`/projects/${enc(props.project.key)}`, body);
      props.onChange({ done: p.done, signoff: p.signoff });
      setTags(null);
      setCats(null);
      toast(what);
    } catch (e) {
      toast(e instanceof Error ? `${e.message}${(e as any).hint ? `. ${(e as any).hint}` : ''}` : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const scope = (r: DoneRule) => {
    const x = done().rules[r];
    const bits = [...x.tags.map((t) => `#${t}`), ...x.categories];
    return bits.length ? `Only ${bits.join(', ')}` : '';
  };
  return (
    <Group
      title="Quality gates"
      footer={
        props.manager
          ? 'Warn lets resolving as fixed through with a warning per failing rule; enforce refuses it (and approving a review that would resolve) until every rule passes. A person who manages the project can still resolve with a recorded reason. Agents can never sign off: a person approves tickets with the sign-off tags or categories before an agent resolves or closes them.'
          : 'Managers set the Definition of Done and what needs sign-off.'
      }
    >
      <Row label="Definition of Done">
        <Show
          when={props.manager}
          fallback={<span>{done().mode === 'off' ? 'Off' : done().mode === 'enforce' ? 'Enforced' : 'Warns'}</span>}
        >
          <Segmented
            label="Definition of Done"
            size="sm"
            value={done().mode}
            onChange={(v: DoneMode) =>
              void save({ done: { mode: v } }, v === 'enforce' ? 'Resolving as fixed now needs every rule to pass' : v === 'warn' ? 'Failing rules now warn' : 'Definition of Done checks are off')
            }
            options={[
              { value: 'off', label: 'Off' },
              { value: 'warn', label: 'Warn' },
              { value: 'enforce', label: 'Enforce' },
            ]}
          />
        </Show>
      </Row>
      <For each={DONE_RULES}>
        {(r) => (
          <div class="flex min-h-11 items-center gap-3 px-4 py-2">
            <span class="min-w-0 flex-1">
              <label for={`dod-${r}`} class="block text-[15px]">
                {DONE_RULE_TEXT[r].label}
              </label>
              <span class="block text-xs text-ink-3">{scope(r) || DONE_RULE_TEXT[r].hint}</span>
            </span>
            <input
              id={`dod-${r}`}
              type="checkbox"
              class="size-5 shrink-0 accent-[var(--df-accent)]"
              checked={done().rules[r].enabled}
              disabled={!props.manager || busy()}
              onChange={(e) => void save({ done: { rules: { [r]: e.currentTarget.checked } } }, `${DONE_RULE_TEXT[r].label}: ${e.currentTarget.checked ? 'on' : 'off'}`)}
            />
          </div>
        )}
      </For>
      <form
        aria-label="Sign-off"
        class="flex flex-col gap-3 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save({ signoff: { tags: splitList(tagText()), categories: splitList(catText()) } }, 'Sign-off settings saved');
        }}
      >
        <Field label="Sign-off needed for tags" id="signoff-tags" hint="Comma-separated, e.g. release, migration, security">
          <Input id="signoff-tags" value={tagText()} onInput={(e) => setTags(e.currentTarget.value)} disabled={!props.manager} placeholder="None" />
        </Field>
        <Field
          label="Sign-off needed for categories"
          id="signoff-categories"
          hint={props.project.categories.length ? `Comma-separated, from: ${props.project.categories.join(', ')}` : 'Add categories first'}
        >
          <Input id="signoff-categories" value={catText()} onInput={(e) => setCats(e.currentTarget.value)} disabled={!props.manager} placeholder="None" />
        </Field>
        <Show when={signoff().approvers.length}>
          <p class="text-xs text-ink-3">Can sign off: {signoff().approvers.join(', ')}</p>
        </Show>
        <Show when={props.manager}>
          <div class="flex justify-end">
            <Button type="submit" size="sm" variant="primary" busy={busy()} disabled={!signoffDirty()}>
              Save sign-off
            </Button>
          </div>
        </Show>
      </form>
    </Group>
  );
}
