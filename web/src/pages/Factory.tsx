import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import {
  Bot, Brain, CircleAlert, CircleCheck, CirclePause, CircleX, Construction, ExternalLink, GitBranch, GitMerge, GitPullRequest, Inbox, Loader, Pause, Play, PlugZap, RefreshCw,
  MessagesSquare, Rocket, ShieldCheck, Upload, UsersRound,
} from 'lucide-solid';
import { api, enc } from '../lib/api';
import { ago, dateTime, label, plural, timeLeft } from '../lib/format';
import { now, store } from '../lib/store';
import { chat } from '../lib/chatStore';
import {
  CHECK_TEXT, DETAIL_TEXT, PART_LABEL, PHASES, PHASE_HELP, REVIEW_TEXT, STAGE_TEXT, doneText, widthClass, type CommunicationPart, type DoneBrief, type FactoryState, type Loop, type Part,
  type FactoryRun, type LoopRun, type Phase, type RunnerPart, type ShipItem, type ShipStage, type SignoffPart,
} from '../lib/factory';
import { createTicker, duration, money, runStateText } from '../lib/runs';
import { Avatar, Button, EmptyState, ErrorBox, PageHeader, Segmented, SelectChip, Skeleton, cx } from '../components/ui';

const POLL_MS = 15_000;
const PAUSE_KEY = 'dfly.factory.paused';

/**
 * The Factory view: one project's work as a flow, live. People in charge → 1 context (the queue) → 2 act (one loop
 * per claim) → review gate → 3 verify → production (GitHub) → 4 learn, with the self-healing loop back to context.
 * Every number is real; a part whose data source is missing shows as offline or not built, never as a zero.
 * ?project=KEY&view=table (the table is the text version of the diagram).
 */
export function Factory() {
  const [params, setParams] = useSearchParams<{ project?: string; view?: string }>();
  const projects = () => (store.projects() ?? []).filter((p) => !p.archived);
  const projectKey = () => params.project || projects()[0]?.key || '';
  const view = () => (params.view === 'table' ? 'table' : 'diagram');
  const [state, setState] = createSignal<FactoryState | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const [loading, setLoading] = createSignal(false);
  const [paused, setPaused] = createSignal(localStorage.getItem(PAUSE_KEY) === '1');
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Single flight: one request at a time; a request for another project makes earlier answers stale.
  let inFlight = false;
  let generation = 0;
  const load = async (force = false) => {
    const key = projectKey();
    if (!key) return;
    if (inFlight && !force) return;
    const g = ++generation;
    inFlight = true;
    setLoading(true);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const s = await api.get<FactoryState>('/factory', { project: key, tz });
      if (g !== generation) return;
      setState(s);
      setError(null);
    } catch (e) {
      if (g === generation) setError(e);
    } finally {
      if (g === generation) {
        inFlight = false;
        setLoading(false);
      }
    }
  };

  // Load whenever the project changes: on first visit (also once the project list arrives) and when the picker or the
  // address names another one. The picker only changes the address; reading the key here, after it has changed, is what
  // makes the new project load (loading straight from the picker's handler read the old key).
  createEffect(
    on(projectKey, (key) => {
      if (!key) return;
      setState(null);
      setError(null);
      void load(true);
    }),
  );

  onMount(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), POLL_MS);
    const vis = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', vis);
    // Issue status changes are posted into issue threads: when the chat stream brings one, refresh sooner.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const off = chat.onMessage((m) => {
      if (m.kind !== 'system') return;
      clearTimeout(soon);
      soon = setTimeout(() => void load(), 800);
    });
    onCleanup(() => {
      clearInterval(t);
      clearTimeout(soon);
      off();
      document.removeEventListener('visibilitychange', vis);
    });
  });

  const togglePause = () => {
    const next = !paused();
    setPaused(next);
    localStorage.setItem(PAUSE_KEY, next ? '1' : '0');
  };

  return (
    <div class="animate-page">
      <PageHeader
        title="Factory"
        subtitle={
          <Show when={state()} fallback="All work as a flow, live.">
            {(s) => (
              <span>
                Live · updates every 15 s · <span title={dateTime(s().generated_at)}>updated {ago(s().generated_at, now())}</span>
              </span>
            )}
          </Show>
        }
        actions={
          <>
            <Button
              size="sm"
              onClick={togglePause}
              disabled={reduced}
              title={reduced ? 'Your system asks for reduced motion, so the diagram is still' : undefined}
              icon={paused() || reduced ? <Play class="size-3.5" aria-hidden="true" /> : <Pause class="size-3.5" aria-hidden="true" />}
              aria-pressed={paused() || reduced}
            >
              <span class="hidden sm:inline">{reduced ? 'Motion off' : paused() ? 'Play animation' : 'Pause animation'}</span>
              <span class="sr-only sm:hidden">{paused() ? 'Play animation' : 'Pause animation'}</span>
            </Button>
            <Button size="sm" onClick={() => load(true)} busy={loading() && !!state()} icon={<RefreshCw class="size-3.5" aria-hidden="true" />} aria-label="Refresh">
              <span class="hidden sm:inline">Refresh</span>
            </Button>
          </>
        }
      >
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <SelectChip
            label="Project"
            value={projectKey()}
            options={projects().map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))}
            onChange={(v) => setParams({ project: v })}
          />
          <Segmented
            label="Show as"
            size="sm"
            value={view()}
            onChange={(v) => setParams({ view: v === 'table' ? 'table' : undefined })}
            options={[
              { value: 'diagram', label: 'Diagram' },
              { value: 'table', label: 'Table' },
            ]}
          />
        </div>
      </PageHeader>

      <div class="mt-5">
        <Show when={error()}>
          <ErrorBox error={error()} class="mb-4" />
        </Show>
        <Show when={projects().length || !store.projects()} fallback={<EmptyState icon={<Rocket class="size-7" aria-hidden="true" />} title="No projects yet" body="The factory shows a project's work once you're a member of one." />}>
          <Show when={state()} fallback={<Show when={!error()}><Skeleton rows={8} /></Show>}>
            {(s) => (
              <Show when={view() === 'table'} fallback={<Diagram s={s()} paused={paused()} />}>
                <FactoryTable s={s()} />
              </Show>
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- building blocks

/** A stage's number and name, monospace, on the frame like the reference's labels. */
function StageLabel(props: { n?: string; text: string; tone?: 'accent' | 'rust' | 'amber'; id?: string }) {
  const tone = () =>
    props.tone === 'rust'
      ? 'text-orange-800 ring-orange-700/60 dark:text-orange-300 dark:ring-orange-400/50'
      : props.tone === 'amber'
        ? 'text-amber-800 ring-amber-600/60 dark:text-amber-300 dark:ring-amber-400/50'
        : 'text-accent-text ring-accent/60';
  return (
    <h2 id={props.id} class={cx('inline-flex h-7 items-center gap-2 rounded-full bg-surface px-3 font-mono text-[12px] font-semibold tracking-[0.14em] uppercase ring-[1.5px]', tone())}>
      <Show when={props.n}>
        <span aria-hidden="true">{props.n}</span>
        <span class="sr-only">Stage {props.n}:</span>
      </Show>
      {props.text}
    </h2>
  );
}

/** A part whose data source is missing: greyed, dashed, saying what is missing. Never a zero that looks real. */
function Missing(props: { part: Part; title: string; class?: string }) {
  const off = () => props.part.status === 'offline';
  return (
    <div
      data-part-status={props.part.status}
      class={cx('flex gap-2.5 rounded-xl border border-dashed border-line-strong bg-fill/50 px-3 py-2.5 text-ink-3', props.class)}
    >
      <Show when={off()} fallback={<Construction class="mt-0.5 size-4 shrink-0" aria-hidden="true" />}>
        <PlugZap class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      </Show>
      <div class="min-w-0 text-[13px] leading-snug">
        <p>
          <span class="mr-1.5 inline-flex h-5 items-center rounded-full bg-fill-strong px-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-ink-2 uppercase">
            {PART_LABEL[props.part.status]}
          </span>
          <span class="font-medium text-ink-2">{props.title}</span>
        </p>
        <Show when={props.part.reason}>
          <p class="mt-1">{props.part.reason}</p>
        </Show>
      </div>
    </div>
  );
}

function IssueChip(props: { k: string; text?: string; title?: string; class?: string; children?: JSX.Element; after?: JSX.Element }) {
  return (
    <A
      href={`/issues/${props.k}`}
      title={props.title}
      class={cx(
        'factory-in group inline-flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-lg bg-surface pr-2.5 pl-0 text-[13px] ring-1 ring-line transition-colors hover:bg-fill hover:ring-line-strong',
        props.class,
      )}
    >
      {props.children}
      <span class="font-mono font-medium whitespace-nowrap text-ink">{props.k}</span>
      <Show when={props.text}>
        <span class="min-w-0 truncate text-ink-3">{props.text}</span>
      </Show>
      {props.after}
    </A>
  );
}

/** The Definition of Done on an item, small: a check when it is met, else how many rules fail (details in the title). */
function DoneBadge(props: { d: DoneBrief | null | undefined }) {
  return (
    <Show when={props.d}>
      {(d) => (
        <span
          data-done={d().ok ? 'ok' : 'failing'}
          title={doneText(d())}
          class={cx(
            'inline-flex shrink-0 items-center gap-0.5 font-mono text-[11px] font-semibold whitespace-nowrap',
            d().ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-300',
          )}
        >
          <Show when={d().ok} fallback={<CircleAlert class="size-3.5" aria-hidden="true" />}>
            <CircleCheck class="size-3.5" aria-hidden="true" />
          </Show>
          DoD{d().ok ? '' : ` ${d().rules - d().failing.length}/${d().rules}`}
          <span class="sr-only">: {doneText(d())}</span>
        </span>
      )}
    </Show>
  );
}

const SEV_BAR: Record<string, string> = {
  feature: 'bg-accent',
  block: 'bg-rose-600 dark:bg-rose-400',
  crash: 'bg-rose-600 dark:bg-rose-400',
  major: 'bg-amber-500',
};
const sevBar = (sev: string) => SEV_BAR[sev] ?? 'bg-slate-400';

/** Down arrow between stages. */
function Flow(props: { class?: string; label?: string }) {
  return (
    <div class={cx('flex flex-col items-center', props.class)} aria-hidden="true">
      <svg viewBox="0 0 12 36" class="h-9 w-3 overflow-visible">
        <line x1="6" y1="0" x2="6" y2="30" class="factory-flow stroke-ink-3" stroke-width="1.5" stroke-dasharray="3 3" />
        <path d="M1.5 27 L6 33 L10.5 27" class="fill-none stroke-ink-3" stroke-width="1.5" stroke-linejoin="round" />
      </svg>
    </div>
  );
}

/** Lines from one point fanning out to n columns (or converging back), drawn with a stretched viewBox. */
function Fan(props: { n: number; converge?: boolean; class?: string }) {
  const xs = () => {
    const n = Math.max(1, Math.min(props.n, 4));
    return Array.from({ length: n }, (_, i) => ((i + 0.5) * 100) / n);
  };
  return (
    <svg viewBox="0 0 100 24" preserveAspectRatio="none" class={cx('h-7 w-full', props.class)} aria-hidden="true">
      <For each={xs()}>
        {(x) => (
          <path
            d={props.converge ? `M ${x} 0 C ${x} 14, 50 10, 50 24` : `M 50 0 C 50 14, ${x} 10, ${x} 24`}
            class="factory-flow fill-none stroke-ink-3/70"
            stroke-width="1.5"
            stroke-dasharray="3 4"
            vector-effect="non-scaling-stroke"
          />
        )}
      </For>
    </svg>
  );
}

// ---------------------------------------------------------------- the diagram

function Diagram(props: { s: FactoryState; paused: boolean }) {
  const s = () => props.s;
  return (
    <div class="factory flex flex-col" data-paused={props.paused ? '' : undefined}>
      <People s={s()} />
      <Show when={s().communication}>{(c) => <Communication c={c()} days={s().days} />}</Show>
      <div class="relative mt-1 rounded-[28px] bg-surface/60 p-3 ring-1 ring-line sm:p-5 lg:pl-14">
        <HealingLoop s={s()} />
        <Context s={s()} />
        <Act s={s()} />
        <ReviewGate s={s()} />
        <Flow class="my-1" />
        <Production s={s()} />
        <Flow class="my-1" />
        <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <SelfHealing s={s()} />
          <Learn s={s()} />
        </div>
      </div>
      <p class="mt-4 text-center font-mono text-[11px] tracking-[0.12em] text-ink-3 uppercase">
        Live data from {s().project.key} · stages marked offline or not built yet have no data source
      </p>
    </div>
  );
}

function People(props: { s: FactoryState }) {
  const p = () => props.s.people;
  const projectHref = () => `/projects/${enc(props.s.project.key)}?tab=agents`;
  return (
    <section aria-labelledby="f-people" class="flex flex-col items-center px-2 pb-2">
      <div class="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
        <UsersRound class="size-7 text-ink" aria-hidden="true" />
        <div>
          <h2 id="f-people" class="font-mono text-[12px] font-semibold tracking-[0.16em] text-ink uppercase">People in charge</h2>
          <p class="text-[15px] text-ink-2 italic">own it, set its standards</p>
        </div>
        <div class="flex items-center -space-x-1.5">
          <For each={p().managers.slice(0, 5)}>{(m) => <Avatar name={m.username} agent={m.kind === 'agent'} class="ring-2 ring-canvas" />}</For>
        </div>
        <span class="text-[13px] text-ink-3">
          {p().managers.length ? `${plural(p().managers.length, 'manager')}: ${p().managers.map((m) => m.username).join(', ')}` : 'No project manager; administrators are in charge'}
          {' · '}
          {plural(p().members.humans, 'person', 'people')}, {plural(p().members.agents, 'agent')}
        </span>
        <A
          href={projectHref()}
          class={cx(
            'inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium',
            p().working_agreement.exists ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300' : 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300',
          )}
        >
          {p().working_agreement.exists
            ? `Working agreement · updated ${p().working_agreement.updated_at ? ago(p().working_agreement.updated_at, now()) : ''}`
            : 'No working agreement yet'}
        </A>
      </div>
      {/* The bracket: people over the whole line. */}
      <svg viewBox="0 0 100 10" preserveAspectRatio="none" class="mt-2 h-3 w-full" aria-hidden="true">
        <path d="M 1 10 V 2 H 99 V 10 M 25 2 V 10 M 50 0 V 10 M 75 2 V 10" class="fill-none stroke-ink" stroke-width="1.5" vector-effect="non-scaling-stroke" />
      </svg>
    </section>
  );
}

/** How work is talked about (DF-41): chat per day by place, asks and how fast they are answered, handoffs, unread mentions. */
function Communication(props: { c: CommunicationPart; days: number }) {
  const c = () => props.c;
  const stat = (n: number | string, text: string, tone = 'text-ink') => (
    <span class="inline-flex items-baseline gap-1 text-[13px] text-ink-3">
      <span class={cx('font-mono text-[15px] font-semibold tabular-nums', tone)}>{n}</span>
      {text}
    </span>
  );
  const W = 300;
  const H = 40;
  const days = () => c().messages.per_day;
  const max = createMemo(() => Math.max(1, ...days().map((d) => d.threads + d.channels + d.dms)));
  const bw = () => W / Math.max(1, days().length);
  const median = () => (c().asks.median_answer_ms === null ? 'none yet' : duration((c().asks.median_answer_ms ?? 0) / 1000));
  return (
    <section aria-labelledby="f-comms" data-testid="factory-communication" data-part-status={c().status} class="mb-3 rounded-2xl bg-surface px-3 py-3 shadow-card ring-1 ring-line sm:px-4">
      <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="f-comms" class="flex items-center gap-1.5 font-mono text-[12px] font-semibold tracking-[0.16em] text-ink uppercase">
          <MessagesSquare class="size-4 text-accent-text" aria-hidden="true" /> Communication
        </h2>
        <p class="text-[14px] text-ink-2 italic">said in Dragonfly, in the last {props.days} days</p>
      </div>
      <Show when={c().status === 'live'} fallback={<Missing part={c()} title="Communication" class="mt-2" />}>
        <div class="mt-2 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div>
            <p class="flex flex-wrap gap-x-3 gap-y-1">
              {stat(c().messages.total, 'messages')}
              {stat(c().messages.threads, 'in ticket threads', 'text-accent-text')}
              {stat(c().messages.channels, 'in channels', 'text-violet-700 dark:text-violet-300')}
              {stat(c().messages.dms, 'direct', 'text-amber-700 dark:text-amber-300')}
            </p>
            <svg viewBox={`0 0 ${W} ${H + 2}`} preserveAspectRatio="none" class="mt-2 h-10 w-full" role="img" aria-label={`Chat messages per day over the last ${days().length} days: ${c().messages.total} in all`}>
              <For each={days()}>
                {(d, i) => {
                  const h = (n: number) => (n / max()) * H;
                  const x = () => i() * bw() + bw() * 0.18;
                  return (
                    <g>
                      <title>{`${d.date}: ${d.threads} in threads, ${d.channels} in channels, ${d.dms} direct`}</title>
                      <rect x={x()} width={bw() * 0.64} y={H - h(d.threads)} height={h(d.threads)} class="fill-accent" />
                      <rect x={x()} width={bw() * 0.64} y={H - h(d.threads + d.channels)} height={h(d.channels)} class="fill-violet-500" />
                      <rect x={x()} width={bw() * 0.64} y={H - h(d.threads + d.channels + d.dms)} height={h(d.dms)} class="fill-amber-500" />
                    </g>
                  );
                }}
              </For>
              <line x1="0" x2={W} y1={H + 1} y2={H + 1} class="stroke-line-strong" stroke-width="1" vector-effect="non-scaling-stroke" />
            </svg>
            <p class="mt-1 font-mono text-[11.5px] text-ink-3">messages per day: threads · channels · direct</p>
          </div>
          <div>
            <p class="flex flex-wrap gap-x-3 gap-y-1">
              {stat(c().asks.opened, 'asks opened')}
              {stat(c().asks.answered, 'answered', 'text-emerald-700 dark:text-emerald-300')}
              {stat(c().asks.open, 'open', 'text-violet-700 dark:text-violet-300')}
            </p>
            <p class="mt-1 text-[13px] text-ink-3">Median time to answer: <span class="font-medium text-ink-2">{median()}</span></p>
            <Show when={c().asks.open}>
              <p class="mt-1 text-[12.5px] text-ink-3">
                Open by age: {c().asks.open_by_age.filter((b) => b.count).map((b) => `${b.count} ${b.label}`).join(' · ')}
              </p>
            </Show>
            <Show when={c().asks.oldest}>
              {(o) => (
                <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-3">
                  Oldest:
                  <IssueChip class="pl-2.5" k={o().key} text={`${o().summary} · ${o().to} · ${ago(o().asked_at, now())}`} title={`${o().key} ${o().summary}: asked ${o().to} ${dateTime(o().asked_at)}`} />
                </div>
              )}
            </Show>
          </div>
          <div>
            <p class="flex flex-wrap gap-x-3 gap-y-1">
              {stat(c().no_handoff.count, c().no_handoff.count === 1 ? 'claim released without a handoff note' : 'claims released without a handoff note', c().no_handoff.count ? 'text-rose-700 dark:text-rose-300' : 'text-ink')}
            </p>
            <Show when={c().no_handoff.items.length}>
              <ul class="mt-1.5 flex flex-col gap-1.5" aria-label="Released without a handoff note">
                <For each={c().no_handoff.items.slice(0, 3)}>
                  {(r) => (
                    <li class="min-w-0">
                      <IssueChip class="pl-2.5" k={r.key} text={`${r.summary} · ${r.by} · ${ago(r.at, now())}`} title={`${r.key} ${r.summary}: released by ${r.by} ${dateTime(r.at)} without a handoff note`} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={c().unread_over_a_day.length}>
              <p class="mt-2 text-[13px] text-ink-3">Unread mentions older than a day:</p>
            </Show>
            <Show when={c().unread_over_a_day.length} fallback={<p class="text-[13px] text-ink-2">No unread mentions older than a day: everyone is reading.</p>}>
              <ul class="mt-1 flex flex-wrap gap-1.5" aria-label="Members with unread mentions older than a day">
                <For each={c().unread_over_a_day.slice(0, 8)}>
                  {(m) => (
                    <li class="inline-flex h-7 items-center gap-1.5 rounded-full bg-fill px-2 text-[12.5px] text-ink-2" title={`${m.username}: ${m.chat} in chat, ${m.notes} in notes, oldest ${dateTime(m.oldest)}`}>
                      <Avatar name={m.username} agent={m.kind === 'agent'} />
                      {m.username}
                      <span class="font-mono font-semibold text-rose-700 tabular-nums dark:text-rose-300">{m.total}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>
        </div>
      </Show>
    </section>
  );
}

function Context(props: { s: FactoryState }) {
  const c = () => props.s.context;
  const stat = (n: number, text: string, tone = 'text-ink') => (
    <span class="inline-flex items-baseline gap-1 text-[13px] text-ink-3">
      <span class={cx('font-mono text-[15px] font-semibold tabular-nums', tone)}>{n}</span>
      {text}
    </span>
  );
  return (
    <section aria-labelledby="f-context" class="relative rounded-2xl bg-surface px-3 pt-6 pb-3 shadow-card ring-1 ring-line-strong sm:px-4">
      <div class="absolute -top-3.5 left-1/2 -translate-x-1/2">
        <StageLabel n="1" text="Context" id="f-context" />
      </div>
      <div class="mb-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
        {stat(c().total, 'in the queue')}
        {stat(c().ready, 'Ready', 'text-emerald-700 dark:text-emerald-300')}
        {stat(c().not_ready, 'not Ready')}
        <A href="/waiting" class="rounded hover:underline" title="Tickets in feedback wait on a person: see what waits on you">
          {stat(c().waiting_on_people, 'waiting on people', 'text-violet-700 dark:text-violet-300')}
        </A>
        {stat(c().blocked, 'blocked', 'text-rose-700 dark:text-rose-300')}
        <Show when={c().by_severity.length}>
          <span class="text-[12.5px] text-ink-3">· {c().by_severity.map((b) => `${b.count} ${b.severity}`).join(', ')}</span>
        </Show>
      </div>
      <Show
        when={c().items.length}
        fallback={<p class="py-2 text-center text-[14px] text-ink-3">The queue is empty: nothing waits to be picked up.</p>}
      >
        <ul class="flex flex-wrap gap-1.5" aria-label="Queue, most urgent first">
          <For each={c().items}>
            {(i) => (
              <li class="max-w-full min-w-0 sm:max-w-[19rem]">
                <IssueChip
                  k={i.key}
                  text={i.summary}
                  title={`${i.key}: ${i.summary} · ${label(i.severity)}, ${label(i.priority)} priority · ${i.ready ? 'Ready' : 'not Ready'}${i.waiting ? ' · waiting on a person' : ''}${i.blocked ? ' · blocked' : ''}`}
                  class={cx(i.waiting && 'opacity-70', i.blocked && 'ring-rose-300 dark:ring-rose-400/40')}
                >
                  <span class={cx('h-full w-1 shrink-0 rounded-l-lg', sevBar(i.severity))} aria-hidden="true" />
                  <span class="font-mono text-[11px] text-ink-3">{i.severity}</span>
                  <Show when={i.ready}>
                    <span class="sr-only">Ready</span>
                    <CircleCheck class="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  </Show>
                </IssueChip>
              </li>
            )}
          </For>
          <Show when={c().more > 0}>
            <li>
              <A
                href={`/board?project=${enc(props.s.project.key)}`}
                class="inline-flex h-8 items-center rounded-lg px-2.5 font-mono text-[13px] font-semibold text-ink-2 hover:bg-fill"
                aria-label={`${c().more} more in the queue: open the board`}
              >
                +{c().more}
              </A>
            </li>
          </Show>
        </ul>
      </Show>
    </section>
  );
}

function Act(props: { s: FactoryState }) {
  const a = () => props.s.act;
  return (
    <section aria-labelledby="f-act" class="mt-1 flex flex-col">
      <Fan n={a().loops.length || 1} class="hidden sm:block" />
      <Flow class="sm:hidden" />
      <div class="relative -mt-1 mb-2 flex justify-center">
        <StageLabel n="2" text="Act" id="f-act" />
      </div>
      <Show
        when={a().loops.length}
        fallback={
          <div class="rounded-2xl border border-dashed border-line-strong px-4 py-6 text-center text-[14px] text-ink-3">
            No one is working on {props.s.project.key} right now. A loop appears here when an agent or person claims work.
          </div>
        }
      >
        <ul class={cx('grid grid-cols-1 gap-3 sm:grid-cols-2', a().loops.length >= 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3')} aria-label="Active claims">
          <For each={a().loops}>{(l) => <LoopCard l={l} at={props.s.generated_at} />}</For>
        </ul>
      </Show>
      <div class="mt-3 flex flex-col gap-2">
        <Show when={a().wip.length}>
          <p class="flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-3">
            <span class="font-mono font-semibold tracking-wider uppercase">WIP</span>
            <For each={a().wip}>
              {(w) => (
                <span
                  class={cx(
                    'inline-flex h-6 items-center rounded-full px-2 font-medium tabular-nums',
                    w.over ? 'bg-rose-50 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300' : w.full ? 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300' : 'bg-fill text-ink-2',
                  )}
                >
                  {label(w.status)} {w.count}/{w.limit}
                  {w.over ? ' over' : w.full ? ' full' : ''}
                </span>
              )}
            </For>
            <span>· {a().wip_mode === 'enforce' ? 'full columns refuse agents' : 'full columns warn'}</span>
          </p>
        </Show>
        <Show when={a().lapsed.length}>
          <div class="rounded-xl bg-amber-50 px-3 py-2 text-[13px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">
            <span class="font-medium">Lapsed claims</span> (the lease ran out without a release; the ticket is back in the queue):{' '}
            <For each={a().lapsed}>
              {(l, i) => (
                <>
                  {i() ? ', ' : ''}
                  <A href={`/issues/${l.issue.key}`} class="font-mono font-medium underline-offset-2 hover:underline">
                    {l.issue.key}
                  </A>{' '}
                  ({l.holder}, {ago(l.expired_at, now())})
                </>
              )}
            </For>
          </div>
        </Show>
        <Show when={Array.isArray(a().runner.runners)} fallback={<Missing part={a().runner} title="Agent runner" />}>
          <RunnerPanel r={a().runner} project={props.s.project.key} at={props.s.generated_at} />
        </Show>
      </div>
    </section>
  );
}

/** Ring with the three loop nodes (context top, act right, verify left); progress arc and a moving token. */
function LoopRing(props: { phase: Phase; progress: number; class?: string }) {
  const R = 36;
  const C = 2 * Math.PI * R;
  const nodes: { phase: Phase; x: number; y: number }[] = [
    { phase: 'context', x: 50, y: 50 - R },
    { phase: 'act', x: 50 + R * Math.cos(Math.PI / 6), y: 50 + R * Math.sin(Math.PI / 6) },
    { phase: 'verify', x: 50 - R * Math.cos(Math.PI / 6), y: 50 + R * Math.sin(Math.PI / 6) },
  ];
  const idx = () => PHASES.indexOf(props.phase);
  const review = () => props.phase === 'review';
  return (
    <svg viewBox="0 0 100 100" class={cx('shrink-0', props.class)} aria-hidden="true">
      <circle cx="50" cy="50" r={R} class="fill-none stroke-fill-strong" stroke-width="5" />
      <circle
        cx="50"
        cy="50"
        r={R}
        class={cx('fill-none transition-all duration-700', review() ? 'stroke-orange-600 dark:stroke-orange-400' : 'stroke-accent')}
        stroke-width="5"
        stroke-linecap="round"
        stroke-dasharray={`${(C * props.progress).toFixed(1)} ${C.toFixed(1)}`}
        transform="rotate(-90 50 50)"
      />
      <circle cx="50" cy="50" r="15" class="fill-accent-soft" />
      <g class="factory-orbit">
        <circle cx="50" cy={50 - R} r="4.5" class="fill-orange-600 dark:fill-orange-400" />
      </g>
      <For each={nodes}>
        {(n, i) => (
          <circle
            cx={n.x}
            cy={n.y}
            r="6.5"
            stroke-width="3"
            class={cx(
              'transition-colors duration-500',
              review() || i() < idx() ? 'fill-accent stroke-accent' : i() === idx() ? 'fill-surface stroke-accent' : 'fill-surface stroke-fill-strong',
            )}
          />
        )}
      </For>
    </svg>
  );
}

function LoopCard(props: { l: Loop; at: string }) {
  const l = () => props.l;
  const review = () => l().job === 'review';
  return (
    <li
      class={cx(
        'factory-in flex gap-3 rounded-2xl bg-surface p-3 shadow-card ring-1 sm:flex-col sm:items-center sm:p-4 sm:text-center',
        l().stale ? 'ring-amber-400 dark:ring-amber-400/60' : 'ring-line-strong',
      )}
    >
      <LoopRing phase={l().phase} progress={l().progress} class="size-20 sm:size-24" />
      <div class="flex min-w-0 flex-1 flex-col gap-1 sm:w-full sm:items-center">
        <A href={`/issues/${l().issue.key}`} class="min-w-0 max-w-full hover:underline" title={l().issue.summary}>
          <span class="font-mono text-[14px] font-semibold text-ink">{l().issue.key}</span>{' '}
          <span class="text-[13.5px] text-ink-2">{l().issue.summary}</span>
        </A>
        <p class="flex min-w-0 items-center gap-1.5 text-[12.5px] text-ink-3 sm:justify-center">
          <Avatar name={l().holder} agent={l().holder_kind === 'agent'} class="size-5! text-[9px]!" />
          <span class="truncate">
            {l().holder} · {review() ? 'reviewing' : 'working'} · {timeLeft(l().expires_at, now())}
          </span>
        </p>
        <Show when={l().run}>{(run) => <LoopRunBadge run={run()} at={props.at} />}</Show>
        <p class={cx('font-mono text-[13px] font-semibold', review() ? 'text-orange-700 dark:text-orange-300' : 'text-accent-text')} title={PHASE_HELP[l().phase]}>
          <span class="sr-only">Phase: </span>
          {l().phase}
        </p>
        <div class="h-1.5 w-full overflow-hidden rounded-full bg-fill" role="img" aria-label={`${Math.round(l().progress * 100)}% through the loop`}>
          <div
            class={cx(
              'h-full rounded-full bg-gradient-to-r transition-all duration-700',
              review() ? 'from-orange-500 to-orange-600' : 'from-amber-600 to-accent',
              widthClass(l().progress),
            )}
          />
        </div>
        <Show when={l().stale}>
          <p class="text-[12px] font-medium text-amber-800 dark:text-amber-300">
            Stale: nothing recorded since {ago(l().last_activity_at, now())}
          </p>
        </Show>
      </div>
    </li>
  );
}

function ReviewGate(props: { s: FactoryState }) {
  const r = () => props.s.review;
  return (
    <section aria-labelledby="f-review" class="mt-1 flex flex-col items-center">
      <Fan n={Math.max(1, Math.min(4, props.s.act.loops.length))} converge class="hidden sm:block" />
      <Flow class="sm:hidden" />
      <div class="grid w-full grid-cols-1 items-start gap-4 lg:grid-cols-[1fr_auto_1fr]">
        <p class="hidden text-right lg:block">
          <span class="font-mono text-[12px] font-semibold tracking-[0.16em] text-amber-800 uppercase dark:text-amber-300">Lesson</span>
          <br />
          <span class="text-[14px] text-ink-2 italic">every decision leaves a lesson:</span>
          <br />
          <span class="text-[13px] text-ink-3">review notes stay on the ticket</span>
        </p>
        <div class="flex flex-col items-center gap-2">
          <div class="flex items-center gap-3">
            <svg viewBox="0 0 40 40" class="size-11 shrink-0" aria-hidden="true">
              <rect x="8" y="8" width="24" height="24" rx="3" transform="rotate(45 20 20)" class="fill-ink" />
              <path d="M13.5 20.5 L18 25 L26.5 15.5" class="fill-none stroke-canvas" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <div>
              <h2 id="f-review" class="font-mono text-[17px] font-bold text-ink">review gate</h2>
              <p class="text-[14px] text-ink-2 italic">a person decides</p>
            </div>
          </div>
          <Show
            when={r().items.length}
            fallback={<p class="text-[13px] text-ink-3">Nothing waits for review.</p>}
          >
            <ul class="flex max-w-xl flex-wrap justify-center gap-1.5" aria-label="Waiting for review">
              <For each={r().items}>
                {(i) => (
                  <li class="max-w-full min-w-0">
                    <IssueChip
                      k={i.key}
                      text={i.reviewer ? `${i.reviewer} reviewing` : `waiting ${i.requested_at ? ago(i.requested_at, now()).replace(/ ago$/, '') : ''}`}
                      title={`${i.key}: ${i.summary} · review asked by ${i.requested_by ?? 'someone'}${i.requested_at ? ` ${ago(i.requested_at, now())}` : ''}${i.signoff ? ` · sign-off ${i.signoff}` : ''}`}
                      after={
                        <>
                          <Show when={i.signoff === 'pending' || i.signoff === 'needed'}>
                            <ShieldCheck class="size-3.5 shrink-0 text-violet-700 dark:text-violet-300" aria-label={`sign-off ${i.signoff}`} />
                          </Show>
                          <DoneBadge d={i.done} />
                        </>
                      }
                    >
                      <span class="h-full w-1 shrink-0 rounded-l-lg bg-orange-500" aria-hidden="true" />
                    </IssueChip>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={r().ready_to_push > 0}>
            <p class="text-[13px] font-medium text-orange-800 dark:text-orange-300">
              {plural(r().ready_to_push, 'fix', 'fixes')} ready to push wait on a person
            </p>
          </Show>
        </div>
        <Show when={r().signoff.status === 'live'} fallback={<Missing part={r().signoff} title="Sign-off" class="self-center" />}>
          <Signoff so={r().signoff} />
        </Show>
      </div>
    </section>
  );
}

/** Sign-off by a person: requests waiting (oldest first) and recent decisions, each linking to its issue. */
function Signoff(props: { so: SignoffPart }) {
  const so = () => props.so;
  const scope = () => [...so().tags.map((t) => `#${t}`), ...so().categories].join(', ');
  return (
    <div data-part-status="live" data-testid="factory-signoff" class="w-full max-w-sm self-center rounded-xl bg-surface px-3 py-2.5 ring-1 ring-line lg:justify-self-start">
      <div class="flex items-center gap-2">
        <ShieldCheck class="size-4 shrink-0 text-violet-700 dark:text-violet-300" aria-hidden="true" />
        <h3 class="text-[14px] font-semibold text-ink">Sign-off</h3>
        <span class="ml-auto font-mono text-[12px] text-ink-3">{so().pending.length} waiting</span>
      </div>
      <p class="mt-0.5 text-[12.5px] text-ink-3">
        <Show when={scope()} fallback="No tags or categories ask for it now.">
          A person approves {scope()} before an agent resolves it.
        </Show>
      </p>
      <Show when={so().pending.length} fallback={<p class="mt-2 text-[13px] text-ink-3">Nothing waits for sign-off.</p>}>
        <ul class="mt-2 flex flex-col gap-1" aria-label="Waiting for sign-off">
          <For each={so().pending}>
            {(x) => (
              <li class="flex min-w-0 flex-col">
                <div class="flex min-w-0 items-center gap-1.5">
                  <A href={`/issues/${x.key}`} class="shrink-0 font-mono text-[13px] font-semibold whitespace-nowrap text-ink hover:underline">
                    {x.key}
                  </A>
                  <span class="min-w-0 truncate text-[12.5px] text-ink-2" title={x.summary}>
                    {x.summary}
                  </span>
                </div>
                <p class="min-w-0 truncate text-[11.5px] text-ink-3" title={x.note || undefined}>
                  {x.requested_by} asked {ago(x.requested_at, now())}
                  <Show when={x.required_by}> · {x.required_by}</Show>
                  <Show when={x.action === 'close'}> · to close</Show>
                </p>
              </li>
            )}
          </For>
        </ul>
        <Show when={so().can_decide}>
          <A href="/waiting" class="mt-1.5 inline-flex items-center gap-1 text-[12.5px] font-medium text-accent-text hover:underline">
            <Inbox class="size-3.5" aria-hidden="true" />
            Decide in Waiting on you
          </A>
        </Show>
      </Show>
      <Show when={so().recent.length}>
        <p class="mt-2.5 font-mono text-[10.5px] font-semibold tracking-wider text-ink-3 uppercase">Recent decisions</p>
        <ul class="mt-1 flex flex-col gap-0.5" aria-label="Recent sign-off decisions">
          <For each={so().recent}>
            {(x) => (
              <li class="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-3" title={x.decision_note || undefined}>
                <Show when={x.outcome === 'approved'} fallback={<CircleX class="size-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-label="declined" />}>
                  <CircleCheck class="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="approved" />
                </Show>
                <A href={`/issues/${x.key}`} class="shrink-0 font-mono font-medium text-ink hover:underline">
                  {x.key}
                </A>
                <span class="min-w-0 truncate">
                  {x.outcome} by {x.decided_by ?? 'someone'} {ago(x.decided_at, now())}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

const LANES: { stage: ShipStage; icon: typeof Upload }[] = [
  { stage: 'ready_to_push', icon: Upload },
  { stage: 'in_pr', icon: GitPullRequest },
  { stage: 'merged', icon: GitMerge },
  { stage: 'shipped', icon: Rocket },
];

function Production(props: { s: FactoryState }) {
  const p = () => props.s.production;
  const gh = () => p().github;
  const connected = () => p().status === 'live' && gh().connected;
  return (
    <section aria-labelledby="f-verify" class="relative flex flex-col">
      <div class="mb-2 flex justify-center">
        <StageLabel n="3" text="Verify" tone="rust" id="f-verify" />
      </div>
      <div class="rounded-2xl border-2 border-orange-700 bg-surface p-3 shadow-card sm:p-5 dark:border-orange-400/80">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="text-[19px] font-bold text-ink">Production</h3>
          <p class="flex items-center gap-2 font-mono text-[14px] text-ink-2">
            <span class="font-semibold text-ink tabular-nums">{p().counts.shipped}</span> shipped
            <span class="factory-pulse size-2.5 rounded-full bg-orange-600 dark:bg-orange-400" aria-hidden="true" />
          </p>
        </div>
        <p class="mt-0.5 text-[12.5px] text-ink-3">
          <Show
            when={connected()}
            fallback={<>The latest {plural(p().examined, 'fixed ticket')} · shipped means in a released version until GitHub is connected</>}
          >
            <a href={gh().url} target="_blank" rel="noopener noreferrer" class="font-mono hover:underline">
              {gh().repo}
            </a>{' '}
            · {gh().default_branch}
            <Show when={gh().latest_release} fallback=" · no release yet">
              {(t) => (
                <>
                  {' · latest release '}
                  <a href={t().url} target="_blank" rel="noopener noreferrer" class="font-mono hover:underline">
                    {t().tag}
                  </a>
                </>
              )}
            </Show>
            <Show when={!gh().authenticated}> · anonymous (public repository, low rate limit)</Show>
            <Show when={gh().stale}> · some answers are cached from earlier</Show>
            <Show when={(gh().pending ?? 0) > 0}> · checking {gh().pending} with GitHub…</Show>
          </Show>
        </p>
        <Show when={p().status !== 'live' || p().reason}>
          <Missing part={{ status: p().status === 'live' ? 'offline' : p().status, reason: p().reason }} title="GitHub" class="mt-3" />
        </Show>

        <div class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <For each={LANES}>
            {(lane) => {
              // Without GitHub only "shipped" can be known (released versions); the other lanes are offline, not empty.
              const off = () => !connected() && lane.stage !== 'shipped';
              const items = () => p().groups[lane.stage];
              return (
                <div
                  data-lane={lane.stage}
                  data-part-status={off() ? 'offline' : 'live'}
                  class={cx('flex min-w-0 flex-col gap-1.5 rounded-xl p-2.5', off() ? 'border border-dashed border-line-strong bg-fill/40' : 'bg-fill/60')}
                >
                  <h4 class={cx('flex items-center gap-1.5 text-[13px] font-semibold', off() ? 'text-ink-3' : 'text-ink')}>
                    <lane.icon class="size-4" aria-hidden="true" />
                    {STAGE_TEXT[lane.stage]}
                    <span class="ml-auto font-mono tabular-nums">{off() ? '—' : items().length}</span>
                  </h4>
                  <Show when={!off()} fallback={<p class="text-[12px] text-ink-3">Offline: needs GitHub</p>}>
                    <Show when={items().length} fallback={<p class="text-[12px] text-ink-3">None</p>}>
                      <ul class="flex flex-col gap-1">
                        <For each={items().slice(0, 6)}>{(i) => <ShipRow i={i} />}</For>
                      </ul>
                      <Show when={items().length > 6}>
                        <p class="text-[12px] text-ink-3">+{items().length - 6} more</p>
                      </Show>
                    </Show>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
        <Show when={p().groups.untracked.length}>
          <p class="mt-2 text-[12.5px] text-ink-3">
            Not tracked ({p().groups.untracked.length}):{' '}
            <For each={p().groups.untracked.slice(0, 8)}>
              {(i, n) => (
                <>
                  {n() ? ', ' : ''}
                  <A href={`/issues/${i.key}`} class="font-mono hover:underline" title={`${i.summary} · ${DETAIL_TEXT[i.detail] ?? i.detail}`}>
                    {i.key}
                  </A>
                </>
              )}
            </For>
            {p().groups.untracked.length > 8 ? ' …' : ''} · {connected() ? 'no commit or branch recorded, or still checking' : 'GitHub offline'}
          </p>
        </Show>
        <PerDay s={props.s} />
        <Missing part={p().deploys} title="Deploy records" class="mt-3" />
      </div>
    </section>
  );
}

/** One line on where a fix is, for the table. */
function shipDetail(i: ShipItem): string {
  const where = i.tag ? `in ${i.tag}` : i.stage === 'shipped' && i.source === 'version' ? `version ${i.fixed_version} released` : (DETAIL_TEXT[i.detail] ?? i.detail);
  const dod = i.stage === 'ready_to_push' && i.done ? `; ${doneText(i.done)}` : '';
  if (!i.pr) return where + dod;
  return i.stage === 'in_pr' ? `PR #${i.pr.number}, ${CHECK_TEXT[i.pr.checks]}, ${REVIEW_TEXT[i.pr.review]}` : `PR #${i.pr.number}, ${where}`;
}

function ShipRow(props: { i: ShipItem }) {
  const i = () => props.i;
  const checkIcon = () => {
    const c = i().pr?.checks;
    if (c === 'success') return <CircleCheck class="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />;
    if (c === 'failure') return <CircleX class="size-3.5 text-rose-600 dark:text-rose-400" aria-hidden="true" />;
    if (c === 'pending') return <Loader class="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />;
    return null;
  };
  return (
    <li class="factory-in flex min-w-0 flex-col rounded-lg bg-surface px-2 py-1.5 ring-1 ring-line">
      <div class="flex min-w-0 items-center gap-1.5">
        <A href={`/issues/${i().key}`} class="shrink-0 font-mono text-[13px] font-semibold whitespace-nowrap text-ink hover:underline">
          {i().key}
        </A>
        <span class="min-w-0 truncate text-[12.5px] text-ink-3" title={i().summary}>
          {i().summary}
        </span>
      </div>
      <div class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11.5px] text-ink-3">
        <Show when={i().pr}>
          {(pr) => (
            <a href={pr().url} target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-0.5 font-mono font-medium text-accent-text hover:underline">
              #{pr().number}
              <ExternalLink class="size-3" aria-hidden="true" />
              <span class="sr-only">(opens GitHub)</span>
            </a>
          )}
        </Show>
        <Show when={i().stage === 'in_pr' && i().pr}>
          {(pr) => (
            <>
              <span class="inline-flex items-center gap-0.5">
                {checkIcon()}
                {CHECK_TEXT[pr().checks]}
              </span>
              <span>· {REVIEW_TEXT[pr().review]}</span>
            </>
          )}
        </Show>
        <Show when={i().stage !== 'in_pr'}>
          <span>
            {i().stage === 'shipped'
              ? i().tag
                ? `in ${i().tag}`
                : i().fixed_version
                  ? `version ${i().fixed_version} released`
                  : 'shipped'
              : (DETAIL_TEXT[i().detail] ?? i().detail)}
          </span>
        </Show>
        <Show when={i().stage === 'ready_to_push' && i().branch}>
          <span class="inline-flex min-w-0 items-center gap-0.5 font-mono">
            <GitBranch class="size-3" aria-hidden="true" />
            <span class="truncate">{i().branch}</span>
          </span>
        </Show>
        <Show when={i().stale}>
          <span>· cached</span>
        </Show>
        <Show when={i().stage === 'ready_to_push' && i().done}>
          <span class="ml-auto">
            <DoneBadge d={i().done} />
          </span>
        </Show>
      </div>
    </li>
  );
}

/** Resolved per day as bars (SVG: heights are attributes, which the CSP allows). */
function PerDay(props: { s: FactoryState }) {
  const d = () => props.s.production.per_day;
  const max = createMemo(() => Math.max(1, ...d().days.map((x) => x.count)));
  const W = 300;
  const H = 56;
  const bw = () => W / Math.max(1, d().days.length);
  return (
    <figure class="mt-4">
      <svg viewBox={`0 0 ${W} ${H + 2}`} preserveAspectRatio="none" class="h-16 w-full" role="img" aria-label={`Resolved per day over the last ${d().days.length} days: ${d().total} in all`}>
        <For each={d().days}>
          {(x, i) => {
            const h = () => (x.count ? Math.max(3, (x.count / max()) * H) : 0);
            return (
              <rect x={i() * bw() + bw() * 0.18} width={bw() * 0.64} y={H - h()} height={h()} class="fill-accent" rx="0.6">
                <title>
                  {x.date}: {x.count} resolved
                </title>
              </rect>
            );
          }}
        </For>
        <line x1="0" x2={W} y1={H + 1} y2={H + 1} class="stroke-line-strong" stroke-width="1" vector-effect="non-scaling-stroke" />
      </svg>
      <figcaption class="mt-1 flex justify-between font-mono text-[11.5px] text-ink-3">
        <span>resolved per day · last {d().days.length} days</span>
        <span class="tabular-nums">{d().total} resolved</span>
      </figcaption>
    </figure>
  );
}

function Learn(props: { s: FactoryState }) {
  const l = () => props.s.learn;
  const key = () => enc(props.s.project.key);
  const b = () => l().brain;
  const link = (section: string, text: JSX.Element) => (
    <A href={`/brain?space=${key()}${section ? `&section=${section}` : ''}`} class="hover:underline">
      {text}
    </A>
  );
  return (
    <section aria-labelledby="f-learn" class="flex flex-col items-center gap-2">
      <div class="w-full rounded-2xl border-2 border-accent bg-accent-soft/40 px-4 py-3 text-center" data-testid="company-brain">
        <h3 class="flex items-center justify-center gap-1.5 text-[17px] font-bold text-ink">
          <A href={`/brain?space=${key()}`} class="flex items-center gap-1.5 hover:underline">
            <Brain class="size-5 text-accent-text" aria-hidden="true" /> Company brain
          </A>
        </h3>
        <Show
          when={b()}
          fallback={
            <p class="mt-1 font-mono text-[14px] text-ink-2">
              <span class="font-semibold text-ink tabular-nums">{l().notes.analysis + l().notes.fix}</span> analysis and fix notes
            </p>
          }
        >
          <p class="mt-1 font-mono text-[14px] text-ink-2" data-part="brain">
            {link('', <><span class="font-semibold text-ink tabular-nums">{b()!.page}</span> {b()!.page === 1 ? 'page' : 'pages'}</>)}
            {' · '}
            {link('decisions', <><span class="font-semibold text-ink tabular-nums">{b()!.decision}</span> {b()!.decision === 1 ? 'decision' : 'decisions'}</>)}
            {' · '}
            {link('findings', <><span class="font-semibold text-ink tabular-nums">{b()!.finding}</span> {b()!.finding === 1 ? 'finding' : 'findings'}</>)}
          </p>
          <Show when={b()!.unreviewed}>
            <p class="font-mono text-[13px] text-ink-3">{link('review', `${b()!.unreviewed} unreviewed`)}</p>
          </Show>
        </Show>
        <p class="font-mono text-[13px] text-ink-3">
          {link('skills', plural(l().skills.count, 'skill'))}
          {l().skills.last_updated_at ? ` · last changed ${ago(l().skills.last_updated_at, now())}` : ''}
          {' · '}
          {link('agreement', `agreement ${l().working_agreement_updated_at ? `updated ${ago(l().working_agreement_updated_at, now())}` : 'not written yet'}`)}
        </p>
        <Show when={l().lessons.status === 'live'} fallback={<Missing part={l().lessons} title="Lessons" class="mt-2 text-left" />}>
          <p class="font-mono text-[13px] text-ink-3" data-part-status="live" data-part="lessons">
            {link('lessons', <><span class="font-semibold text-ink tabular-nums">{l().lessons.count ?? 0}</span> {(l().lessons.count ?? 0) === 1 ? 'lesson' : 'lessons'}</>)}
            {l().lessons.count ? ` · ${l().lessons.recent ?? 0} in ${props.s.days} days` : ' · agents write one when a fix teaches something'}
          </p>
        </Show>
        <p class="font-mono text-[12px] text-ink-3">
          {l().notes.analysis + l().notes.fix} analysis and fix notes · {l().notes.recent} in {props.s.days} days
        </p>
      </div>
      <StageLabel n="4" text="Learn" id="f-learn" />
    </section>
  );
}

function SelfHealing(props: { s: FactoryState }) {
  const h = () => props.s.self_healing;
  return (
    <section aria-labelledby="f-heal" class="flex flex-col gap-2 rounded-2xl border-2 border-dashed border-amber-600/70 p-3 dark:border-amber-400/60">
      <div>
        <h2 id="f-heal" class="font-mono text-[12px] font-semibold tracking-[0.16em] text-amber-800 uppercase dark:text-amber-300">Self-healing</h2>
        <p class="text-[14px] text-ink-2 italic">failures come back as new work</p>
        <p class="mt-0.5 text-[12.5px] text-amber-800 lg:hidden dark:text-amber-300">↺ back into 1 Context</p>
      </div>
      <p class="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-3">
        <span>
          <span class="font-mono text-[15px] font-semibold text-ink tabular-nums">{h().regression_count}</span> {h().regression_count === 1 ? 'regression' : 'regressions'} reopened
        </span>
        <span>
          <span class="font-mono text-[15px] font-semibold text-ink tabular-nums">{h().occurrences}</span> repeat {h().occurrences === 1 ? 'report' : 'reports'}
        </span>
        <span>
          <span class="font-mono text-[15px] font-semibold text-ink tabular-nums">{h().failures_open ?? 0}</span> open with failure reports
        </span>
        <span>in {props.s.days} days</span>
      </p>
      <Show when={h().regressions.length}>
        <ul class="flex flex-wrap gap-1.5" aria-label="Regressions">
          <For each={h().regressions.slice(0, 6)}>
            {(r) => (
              <li class="max-w-full min-w-0">
                <IssueChip k={r.key} text={ago(r.at, now())} title={`${r.key}: ${r.summary} · reopened as a regression ${ago(r.at, now())}`}>
                  <span class="h-full w-1 shrink-0 rounded-l-lg bg-amber-600" aria-hidden="true" />
                </IssueChip>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={h().intake.status === 'live'} fallback={<Missing part={h().intake} title="Automatic failure intake" />}>
        <p class="text-[13px] text-ink-3" data-part-status="live" data-part="intake">
          <span class="font-semibold text-ink-2">Failure intake</span>
          {': '}
          <span class="font-mono font-semibold text-ink tabular-nums">{h().intake.reports ?? 0}</span> failure {(h().intake.reports ?? 0) === 1 ? 'report' : 'reports'} in {props.s.days} days
          {` · ${plural(h().intake.new_tickets ?? 0, 'new ticket')}`}
          <Show when={h().intake.older_version}>{` · ${h().intake.older_version} from versions older than the fix`}</Show>
          <Show when={h().intake.last_report_at}>{` · latest ${ago(h().intake.last_report_at!, now())}`}</Show>
          <Show when={h().intake.self_report}>{' · this server reports its own errors here'}</Show>
        </p>
      </Show>
    </section>
  );
}

/** The dashed loop from self-healing back up into context (wide screens; phones read the stacked cards). */
function HealingLoop(props: { s: FactoryState }) {
  return (
    <div class="pointer-events-none absolute top-14 bottom-16 left-4 hidden w-7 lg:block" aria-hidden="true">
      <div class="absolute inset-0 rounded-l-2xl border-y-2 border-l-2 border-dashed border-amber-600/80 dark:border-amber-400/70" />
      <svg viewBox="0 0 10 10" class="absolute -top-[5px] -right-2 size-2.5 overflow-visible">
        <path d="M0 0 L8 5 L0 10 Z" class="fill-amber-600 dark:fill-amber-400" />
      </svg>
      <span class="absolute top-1/2 -left-3 flex size-6 -translate-y-1/2 items-center justify-center rounded-full bg-amber-600 font-mono text-[11px] font-bold text-white dark:bg-amber-400 dark:text-canvas">
        {props.s.self_healing.regression_count}
      </span>
    </div>
  );
}

/** Seconds a run has been going, from the Factory's snapshot plus the time since it was taken. */
function liveSeconds(elapsed: number, at: string, nowMs: number): number {
  const t = new Date(at).getTime();
  return elapsed + (Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : 0);
}

const starter = (r: { trigger: string; started_by: string | null }) =>
  r.trigger === 'schedule' ? 'the schedule' : r.trigger === 'assigner' ? `${r.started_by ?? 'the assigner'} (assigner)` : (r.started_by ?? 'someone');

/** A loop that is an agent run: a robot badge linking to the run, with its phase, time, cost and who started it and why. */
function LoopRunBadge(props: { run: LoopRun; at: string }) {
  const r = () => props.run;
  const tick = createTicker(1000);
  const cost = () => money(r().cost_aud, r().cost_usd);
  return (
    <div class="flex min-w-0 flex-col gap-0.5 sm:items-center" data-loop-run={r().id}>
      <A
        href={r().log_url || `/runs/${r().id}`}
        class="inline-flex min-h-6 max-w-full items-center gap-1 self-start rounded-xl bg-violet-50 px-2 py-0.5 text-[12px] font-medium text-violet-800 hover:underline sm:self-center dark:bg-violet-400/15 dark:text-violet-200"
        title={`Run ${r().id} (${r().adapter}): open its live log`}
      >
        <Bot class="size-3.5 shrink-0" aria-hidden="true" />
        <span class="min-w-0">
          Run {r().id}
          {r().phase ? ` · ${r().phase}` : ''} · <span class="tabular-nums">{duration(r().state === 'queued' ? 0 : liveSeconds(r().elapsed_seconds, props.at, tick()))}</span>
          {cost() ? ` · ${cost()}` : ''}
        </span>
      </A>
      <Show when={r().cancel_requested}>
        <span class="text-[12px] font-medium text-rose-700 dark:text-rose-300">Stopping</span>
      </Show>
      <p class="line-clamp-2 text-[12px] text-ink-3">
        Started by {starter(r())}
        {r().reason ? `: “${r().reason}”` : ''}
      </p>
    </div>
  );
}

/** The agent runner: live or offline (and why), paused, runners, the queue, today's runs and spend, the assigner. */
function RunnerPanel(props: { r: RunnerPart; project: string; at: string }) {
  const r = () => props.r;
  const t = () => r().today;
  const queued = () => r().queued ?? [];
  const running = () => r().running ?? [];
  const offline = () => r().status !== 'live';
  return (
    <div
      data-part-status={r().status}
      data-testid="runner-panel"
      class={cx('rounded-xl px-3 py-2.5 text-[13px] ring-1', offline() ? 'border border-dashed border-line-strong bg-fill/50 text-ink-3 ring-transparent' : 'bg-surface ring-line')}
    >
      <div class="flex flex-wrap items-center gap-1.5">
        <Show when={offline()} fallback={<Bot class="size-4 shrink-0 text-accent-text" aria-hidden="true" />}>
          <PlugZap class="size-4 shrink-0" aria-hidden="true" />
        </Show>
        <span
          class={cx(
            'inline-flex h-5 items-center rounded-full px-1.5 font-mono text-[10.5px] font-semibold tracking-wider uppercase',
            offline() ? 'bg-fill-strong text-ink-2' : 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300',
          )}
        >
          {PART_LABEL[r().status]}
        </span>
        <Show when={r().paused}>
          <span class="inline-flex h-5 items-center gap-1 rounded-full bg-amber-50 px-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-amber-800 uppercase dark:bg-amber-400/15 dark:text-amber-300">
            <CirclePause class="size-3" aria-hidden="true" /> Paused
          </span>
        </Show>
        <span class="font-medium text-ink-2">Agent runner</span>
        <A href={`/runs?project=${encodeURIComponent(props.project)}`} class="ml-auto text-accent-text hover:underline">
          All runs
        </A>
      </div>
      <Show when={r().reason}>
        <p class="mt-1">{r().reason}</p>
      </Show>
      <Show when={r().enabled === false}>
        <p class="mt-1 text-ink-3">Runs are off in {props.project}: a project manager turns them on under Setup → Agent runs.</p>
      </Show>
      <div class="mt-1.5 flex flex-col gap-1 text-ink-2">
        <Show when={(r().runners ?? []).length}>
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span class="text-ink-3">Runners</span>
            <For each={r().runners}>
              {(x) => (
                <span class="inline-flex items-center gap-1" title={x.last_seen_at ? `Last seen ${dateTime(x.last_seen_at)}` : 'Never seen'}>
                  <span class={cx('size-1.5 rounded-full', x.up ? 'bg-emerald-500' : 'bg-zinc-400')} aria-hidden="true" />
                  <span class="font-medium">{x.name}</span>
                  <span class="text-ink-3">
                    {x.up ? `${x.live}/${x.max} running` : `down, last seen ${x.last_seen_at ? ago(x.last_seen_at, now()) : 'never'}`}
                  </span>
                </span>
              )}
            </For>
            <Show when={r().max_concurrent}>
              <span class="text-ink-3">· {r().max_concurrent} at once overall</span>
            </Show>
          </p>
        </Show>
        <Show when={t()}>
          {(d) => (
            <p>
              <span class="text-ink-3">Today</span> <span class="tabular-nums">{d().runs} of {d().limit} runs</span> · {d().succeeded} succeeded · {d().failed} failed ·{' '}
              {money(d().cost_aud, d().cost_usd) || 'A$0.00'}
            </p>
          )}
        </Show>
        <Show when={r().assigner}>
          {(a) => (
            <p>
              <span class="text-ink-3">Assigner</span> {a().username} · {a().enabled ? `every ${a().every_minutes} min` : 'off'}
              {a().last_dispatch_at ? ` · last ran ${ago(a().last_dispatch_at, now())}` : ' · not run yet'}
            </p>
          )}
        </Show>
        <Show when={r().next_schedule}>
          {(n) => (
            <p data-testid="next-schedule">
              <span class="text-ink-3">Next scheduled</span>{' '}
              <A href={`/projects/${encodeURIComponent(props.project)}?tab=agents`} class="text-accent-text hover:underline">
                {n().name}
              </A>{' '}
              <span title={`${n().local_time} ${n().time_zone}`}>{dateTime(n().due_at)}</span>
            </p>
          )}
        </Show>
        <Show when={running().some((x) => x.job === 'scheduled')}>
          <p>
            <span class="text-ink-3">Scheduled now</span>{' '}
            <For each={running().filter((x) => x.job === 'scheduled')}>
              {(x) => (
                <A href={`/runs/${x.id}`} class="mr-2 text-accent-text hover:underline">
                  {x.schedule?.name ?? 'scheduled'} (run {x.id})
                </A>
              )}
            </For>
          </p>
        </Show>
        <Show when={running().some((x) => x.job === 'dispatch')}>
          <p>
            <span class="text-ink-3">Running</span>{' '}
            <For each={running().filter((x) => x.job === 'dispatch')}>
              {(x) => (
                <A href={`/runs/${x.id}`} class="text-accent-text hover:underline">
                  assigner (run {x.id})
                </A>
              )}
            </For>
          </p>
        </Show>
        <Show when={queued().length}>
          <div>
            <span class="text-ink-3">Queued ({queued().length})</span>
            <ul class="mt-0.5 flex flex-col gap-0.5">
              <For each={queued()}>{(q) => <QueuedRun q={q} />}</For>
            </ul>
          </div>
        </Show>
      </div>
    </div>
  );
}

function QueuedRun(props: { q: FactoryRun }) {
  const q = () => props.q;
  return (
    <li class="min-w-0 truncate">
      <A href={`/runs/${q().id}`} class="font-mono font-medium text-accent-text hover:underline">
        {q().issue?.key ?? (q().job === 'scheduled' ? (q().schedule?.name ?? `run ${q().id}`) : `run ${q().id}`)}
      </A>{' '}
      <span class="text-ink-3">
        {q().job === 'dispatch' ? 'assigner' : q().job === 'scheduled' ? 'scheduled' : ''} by {starter(q())}
        {q().request_reason ? `: “${q().request_reason}”` : ''} · {ago(q().created_at, now())}
      </span>
    </li>
  );
}

/** One line on the runner for the table version. */
function runnerLine(r: RunnerPart): string {
  if (!Array.isArray(r.runners)) return '';
  const bits = [
    r.paused ? 'paused' : 'running',
    r.enabled === false ? 'runs off in this project' : '',
    r.runners.length ? `runners: ${r.runners.map((x) => `${x.name} ${x.up ? `up (${x.live}/${x.max})` : 'down'}`).join(', ')}` : 'no runner registered',
    r.today ? `today ${r.today.runs} of ${r.today.limit} runs, ${r.today.succeeded} succeeded, ${r.today.failed} failed, ${money(r.today.cost_aud, r.today.cost_usd) || 'A$0.00'}` : '',
    `queued: ${(r.queued ?? []).map((q) => `${q.issue?.key ?? `run ${q.id}`} by ${starter(q)}${q.request_reason ? ` (“${q.request_reason}”)` : ''}`).join(', ') || 'none'}`,
    r.assigner ? `assigner ${r.assigner.username}, ${r.assigner.enabled ? `every ${r.assigner.every_minutes} min` : 'off'}${r.assigner.last_dispatch_at ? `, last ran ${dateTime(r.assigner.last_dispatch_at)}` : ''}` : 'no assigner',
  ].filter(Boolean);
  return bits.join('; ');
}

// ---------------------------------------------------------------- the table version (text alternative)

function Status(props: { part: Part }) {
  return (
    <span class={cx('font-medium', props.part.status === 'live' ? 'text-emerald-700 dark:text-emerald-300' : 'text-ink-3')}>
      {props.part.reason && props.part.reason.startsWith(PART_LABEL[props.part.status]) ? props.part.reason : `${PART_LABEL[props.part.status]}${props.part.reason ? `: ${props.part.reason}` : ''}`}
    </span>
  );
}

function FactoryTable(props: { s: FactoryState }) {
  const s = () => props.s;
  const th = 'px-3 py-2 text-left text-[12px] font-semibold tracking-wide text-ink-3 uppercase';
  const td = 'px-3 py-2 align-top text-[14px]';
  const Key = (p: { k: string }) => (
    <A href={`/issues/${p.k}`} class="font-mono font-medium text-accent-text hover:underline">
      {p.k}
    </A>
  );
  const Section = (p: { title: string; part: Part; children: JSX.Element }) => (
    <section class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line">
      <div class="border-b border-line px-4 py-2.5">
        <h2 class="text-[16px] font-semibold">{p.title}</h2>
        <p class="text-[13px]">
          <Status part={p.part} />
        </p>
      </div>
      <div class="overflow-x-auto">{p.children}</div>
    </section>
  );
  const shipRows = () => (['ready_to_push', 'in_pr', 'merged', 'shipped', 'untracked'] as const).flatMap((g) => s().production.groups[g].map((i) => ({ g, i })));
  return (
    <div class="flex flex-col gap-5" data-testid="factory-table">
      <Section title="People in charge" part={s().people}>
        <p class="px-4 py-3 text-[14px]">
          Managers: {s().people.managers.map((m) => m.username).join(', ') || 'none (administrators)'} · {plural(s().people.members.humans, 'person', 'people')},{' '}
          {plural(s().people.members.agents, 'agent')} · working agreement: {s().people.working_agreement.exists ? `yes, updated ${dateTime(s().people.working_agreement.updated_at)}` : 'not written yet'}
        </p>
      </Section>
      <Show when={s().communication}>
        {(c) => (
          <Section title="Communication" part={c()}>
            <p class="px-4 py-3 text-[14px]">
              {plural(c().messages.total, 'chat message')} in {s().days} days: {c().messages.threads} in ticket threads, {c().messages.channels} in channels, {c().messages.dms} direct.{' '}
              Asks: {c().asks.opened} opened, {c().asks.answered} answered, {c().asks.open} open
              {c().asks.oldest ? ` (oldest ${c().asks.oldest!.key}, to ${c().asks.oldest!.to}, asked ${dateTime(c().asks.oldest!.asked_at)})` : ''}; median time to answer{' '}
              {c().asks.median_answer_ms === null ? 'none yet' : duration((c().asks.median_answer_ms ?? 0) / 1000)}. {plural(c().no_handoff.count, 'claim')} released without a handoff note. Unread mentions older than a day:{' '}
              {c().unread_over_a_day.map((m) => `${m.username} ${m.total}`).join(', ') || 'none'}.
            </p>
            <Show when={c().no_handoff.items.length}>
              <table class="w-full">
                <caption class="sr-only">Releases without a handoff note</caption>
                <thead>
                  <tr>
                    <th class={th} scope="col">Ticket</th>
                    <th class={th} scope="col">Summary</th>
                    <th class={th} scope="col">Released by</th>
                    <th class={th} scope="col">When</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-line">
                  <For each={c().no_handoff.items}>
                    {(r) => (
                      <tr>
                        <td class={td}><Key k={r.key} /></td>
                        <td class={td}>{r.summary}</td>
                        <td class={td}>{r.by}</td>
                        <td class={td}>{dateTime(r.at)}</td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </Show>
          </Section>
        )}
      </Show>
      <Section title="1 Context: the queue" part={s().context}>
        <p class="px-4 pt-3 text-[14px]">
          {s().context.total} in the queue: {s().context.ready} Ready, {s().context.not_ready} not Ready, {s().context.waiting_on_people} waiting on people, {s().context.blocked} blocked.
        </p>
        <table class="w-full">
          <caption class="sr-only">Queue, most urgent first</caption>
          <thead>
            <tr>
              <th class={th} scope="col">Ticket</th>
              <th class={th} scope="col">Summary</th>
              <th class={th} scope="col">Severity</th>
              <th class={th} scope="col">Priority</th>
              <th class={th} scope="col">Ready</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line">
            <For each={s().context.items}>
              {(i) => (
                <tr>
                  <td class={td}><Key k={i.key} /></td>
                  <td class={td}>{i.summary}</td>
                  <td class={td}>{label(i.severity)}</td>
                  <td class={td}>{label(i.priority)}</td>
                  <td class={td}>{i.ready ? 'Ready' : i.waiting ? 'Waiting on a person' : i.blocked ? 'Blocked' : 'Not Ready'}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <Show when={s().context.more}>
          <p class="px-4 pb-3 text-[13px] text-ink-3">and {s().context.more} more</p>
        </Show>
      </Section>
      <Section title="2 Act: work in progress" part={s().act}>
        <table class="w-full">
          <caption class="sr-only">Active claims</caption>
          <thead>
            <tr>
              <th class={th} scope="col">Ticket</th>
              <th class={th} scope="col">Who</th>
              <th class={th} scope="col">Job</th>
              <th class={th} scope="col">Phase</th>
              <th class={th} scope="col">Lease</th>
              <th class={th} scope="col">Agent run</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line">
            <For each={s().act.loops} fallback={<tr><td class={td} colspan="6">No active claims.</td></tr>}>
              {(l) => (
                <tr>
                  <td class={td}><Key k={l.issue.key} /> {l.issue.summary}</td>
                  <td class={td}>{l.holder} ({l.holder_kind})</td>
                  <td class={td}>{l.job}</td>
                  <td class={td}>{l.phase}{l.stale ? ' (stale)' : ''}</td>
                  <td class={td}>{timeLeft(l.expires_at, now())}</td>
                  <td class={td}>
                    <Show when={l.run} fallback="None">
                      {(r) => (
                        <>
                          <A href={`/runs/${r().id}`} class="font-medium text-accent-text hover:underline">
                            Run {r().id}
                          </A>{' '}
                          {runStateText(r().state).toLowerCase()}
                          {r().phase ? `, ${r().phase}` : ''}, {duration(r().elapsed_seconds)}
                          {money(r().cost_aud, r().cost_usd) ? `, ${money(r().cost_aud, r().cost_usd)}` : ''}
                          {r().cancel_requested ? ', stopping' : ''}; started by {starter(r())}
                          {r().reason ? ` (“${r().reason}”)` : ''}
                        </>
                      )}
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <p class="px-4 py-3 text-[13px] text-ink-3">
          Lapsed claims: {s().act.lapsed.map((l) => `${l.issue.key} (${l.holder})`).join(', ') || 'none'}. WIP: {s().act.wip.map((w) => `${label(w.status)} ${w.count}/${w.limit}`).join(', ') || 'no limits'}. Agent runner: <Status part={s().act.runner} />
          {runnerLine(s().act.runner) ? ` (${runnerLine(s().act.runner)})` : ''}
        </p>
      </Section>
      <Section title="Review gate" part={s().review}>
        <table class="w-full">
          <caption class="sr-only">Waiting for review</caption>
          <thead>
            <tr>
              <th class={th} scope="col">Ticket</th>
              <th class={th} scope="col">Asked by</th>
              <th class={th} scope="col">Since</th>
              <th class={th} scope="col">Reviewer</th>
              <th class={th} scope="col">Definition of Done</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line">
            <For each={s().review.items} fallback={<tr><td class={td} colspan="5">Nothing waits for review.</td></tr>}>
              {(i) => (
                <tr>
                  <td class={td}><Key k={i.key} /> {i.summary}</td>
                  <td class={td}>{i.requested_by ?? ''}</td>
                  <td class={td}>{dateTime(i.requested_at)}</td>
                  <td class={td}>{i.reviewer ?? 'nobody yet'}</td>
                  <td class={td}>{i.done ? (i.done.ok ? 'Met' : i.done.failing.map((f) => f.detail).join('; ')) : 'Off'}{i.signoff ? ` · sign-off ${i.signoff}` : ''}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <p class="px-4 py-3 text-[13px] text-ink-3">
          Ready to push: {s().review.ready_to_push}. Sign-off: <Status part={s().review.signoff} />
        </p>
        <Show when={s().review.signoff.status === 'live'}>
          <table class="w-full">
            <caption class="sr-only">Sign-off: waiting and recently decided</caption>
            <thead>
              <tr>
                <th class={th} scope="col">Sign-off</th>
                <th class={th} scope="col">State</th>
                <th class={th} scope="col">Asked by</th>
                <th class={th} scope="col">When</th>
                <th class={th} scope="col">Needed for</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              <For each={s().review.signoff.pending}>
                {(x) => (
                  <tr>
                    <td class={td}><Key k={x.key} /> {x.summary}</td>
                    <td class={td}>Waiting{x.action === 'close' ? ' (to close)' : ''}</td>
                    <td class={td}>{x.requested_by}</td>
                    <td class={td}>{dateTime(x.requested_at)}</td>
                    <td class={td}>{x.required_by ?? ''}</td>
                  </tr>
                )}
              </For>
              <For each={s().review.signoff.recent}>
                {(x) => (
                  <tr>
                    <td class={td}><Key k={x.key} /> {x.summary}</td>
                    <td class={td}>{label(x.outcome)} by {x.decided_by ?? 'someone'}{x.decision_note ? `: ${x.decision_note}` : ''}</td>
                    <td class={td}>{x.requested_by}</td>
                    <td class={td}>{dateTime(x.decided_at)}</td>
                    <td class={td} />
                  </tr>
                )}
              </For>
              <Show when={!s().review.signoff.pending.length && !s().review.signoff.recent.length}>
                <tr><td class={td} colspan="5">Nothing waits for sign-off.</td></tr>
              </Show>
            </tbody>
          </table>
        </Show>
      </Section>
      <Section title="3 Verify: production" part={s().production}>
        <table class="w-full">
          <caption class="sr-only">Resolved fixes by where they are</caption>
          <thead>
            <tr>
              <th class={th} scope="col">Ticket</th>
              <th class={th} scope="col">Where</th>
              <th class={th} scope="col">Detail</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line">
            <For each={shipRows()}>
              {(r) => (
                <tr>
                  <td class={td}><Key k={r.i.key} /> {r.i.summary}</td>
                  <td class={td}>{STAGE_TEXT[r.g]}</td>
                  <td class={td}>
                    {shipDetail(r.i)}
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <p class="px-4 py-3 text-[13px] text-ink-3">
          Resolved per day (last {s().production.per_day.days.length} days, {s().production.per_day.tz}): {s().production.per_day.days.filter((d) => d.count).map((d) => `${d.date} ${d.count}`).join(', ') || 'none'}. Deploy records: <Status part={s().production.deploys} />
        </p>
      </Section>
      <Section title="4 Learn" part={s().learn}>
        <p class="px-4 py-3 text-[14px]">
          {s().learn.notes.analysis} analysis notes and {s().learn.notes.fix} fix notes ({s().learn.notes.recent} in {s().days} days); {plural(s().learn.skills.count, 'skill')}. Lessons: <Show when={s().learn.lessons.status === 'live'} fallback={<Status part={s().learn.lessons} />}>{s().learn.lessons.count ?? 0} ({s().learn.lessons.recent ?? 0} in {s().days} days)</Show>
        </p>
      </Section>
      <Section title="Self-healing" part={s().self_healing}>
        <p class="px-4 py-3 text-[14px]">
          {plural(s().self_healing.regression_count, 'regression')} reopened ({s().self_healing.regressions.map((r) => r.key).join(', ') || 'none'}), {plural(s().self_healing.occurrences, 'repeat report')}, {plural(s().self_healing.failures_open ?? 0, 'open ticket')} with failure reports, in {s().days} days. Automatic failure intake: <Show when={s().self_healing.intake.status === 'live'} fallback={<Status part={s().self_healing.intake} />}>{plural(s().self_healing.intake.reports ?? 0, 'failure report')} ({plural(s().self_healing.intake.new_tickets ?? 0, 'new ticket')})</Show>
        </p>
      </Section>
    </div>
  );
}

