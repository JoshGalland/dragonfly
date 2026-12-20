import { For, Show, createEffect, createResource, createSignal, on, onCleanup, onMount } from 'solid-js';
import { useSearchParams } from '@solidjs/router';
import { Bot, CirclePause, CirclePlay, RefreshCw, Server } from 'lucide-solid';
import { ApiError, RUN_STATES, runs, type GlobalRunner, type Run, type RunState, type RunsQuery } from '../lib/api';
import { ago, dateTime, label, plural } from '../lib/format';
import { createTicker, runStateText } from '../lib/runs';
import { safe } from '../lib/resource';
import { now, store, toast } from '../lib/store';
import { Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Row, SelectChip, Skeleton, cx } from '../components/ui';
import { RunRow } from '../components/runs/RunBits';

type Params = { project?: string; state?: string; live?: string; job?: string };
const PAGE = 50;
const POLL_MS = 10_000;

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));

/**
 * Agent runs across the projects you can see, newest first, with the runner's state beside them.
 * ?project=KEY&state=STATE&live=1&job=work|dispatch|scheduled
 */
export function Runs() {
  const [params, setParams] = useSearchParams<Params>();
  const tick = createTicker(1000);
  const projects = () => (store.projects() ?? []).filter((p) => !p.archived);
  const query = (): RunsQuery => ({
    project: params.project || undefined,
    state: (RUN_STATES as readonly string[]).includes(params.state ?? '') ? (params.state as RunState) : undefined,
    live: params.live === '1' || undefined,
    job: params.job === 'work' || params.job === 'dispatch' || params.job === 'scheduled' ? params.job : undefined,
  });
  const [list, setList] = createSignal<Run[] | null>(null);
  const [next, setNext] = createSignal<number | null>(null);
  const [paged, setPaged] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [globalRes, { refetch: refetchGlobal, mutate: setGlobal }] = createResource(() => runs.global());
  const global = safe(globalRes);

  let gen = 0;
  const load = async () => {
    const g = ++gen;
    setLoading(true);
    try {
      const r = await runs.list({ ...query(), limit: PAGE });
      if (g !== gen) return;
      setList(r.runs);
      setNext(r.next_before);
      setPaged(false);
      setError(null);
    } catch (e) {
      if (g === gen) setError(e);
    } finally {
      if (g === gen) setLoading(false);
    }
  };
  const older = async () => {
    const b = next();
    if (b == null) return;
    const g = gen;
    setLoading(true);
    try {
      const r = await runs.list({ ...query(), limit: PAGE, before: b });
      if (g !== gen) return;
      setList((x) => [...(x ?? []), ...r.runs.filter((n) => !(x ?? []).some((o) => o.id === n.id))]);
      setNext(r.next_before);
      setPaged(true);
    } catch (e) {
      if (g === gen) setError(e);
    } finally {
      if (g === gen) setLoading(false);
    }
  };
  createEffect(
    on(
      () => JSON.stringify(query()),
      () => {
        setList(null);
        void load();
      },
    ),
  );
  onMount(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      // Once you have paged back, the list stays as it is until Refresh, so it doesn't jump under you.
      if (!paged()) void load();
      void refetchGlobal();
    }, POLL_MS);
    onCleanup(() => clearInterval(t));
  });

  const set = (p: Partial<Params>) => setParams(p);
  const filtered = () => !!(params.project || params.state || params.live || params.job);

  return (
    <div class="animate-page">
      <PageHeader
        title="Runs"
        subtitle={
          <Show when={global()} fallback="Agent runs, live">
            {(g) => (
              <span>
                {g().paused ? 'Paused' : 'Running'} · {g().live} live · {g().queued} queued · {plural(g().runners.filter((r) => r.up).length, 'runner')} up
              </span>
            )}
          </Show>
        }
        actions={
          <Button
            size="sm"
            onClick={() => {
              void load();
              void refetchGlobal();
            }}
            busy={loading() && !!list()}
            icon={<RefreshCw class="size-3.5" aria-hidden="true" />}
            aria-label="Refresh"
          >
            <span class="hidden sm:inline">Refresh</span>
          </Button>
        }
      >
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <SelectChip
            label="All projects"
            value={params.project ?? ''}
            options={[{ value: '', label: 'All projects' }, ...projects().map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))]}
            onChange={(v) => set({ project: v || undefined })}
          />
          <SelectChip
            label="Any state"
            value={query().state ?? ''}
            options={[{ value: '', label: 'Any state' }, ...RUN_STATES.map((s) => ({ value: s, label: runStateText(s) }))]}
            onChange={(v) => set({ state: v || undefined })}
          />
          <SelectChip
            label="Any job"
            value={query().job ?? ''}
            options={[
              { value: '', label: 'Any job' },
              { value: 'work', label: 'Work on tickets' },
              { value: 'dispatch', label: 'Assigner' },
              { value: 'scheduled', label: 'Scheduled' },
            ]}
            onChange={(v) => set({ job: v || undefined })}
          />
          <button
            type="button"
            aria-pressed={params.live === '1'}
            onClick={() => set({ live: params.live === '1' ? undefined : '1' })}
            class={cx(
              'inline-flex h-8 items-center rounded-full px-3 text-[13px] font-medium whitespace-nowrap transition-colors',
              params.live === '1' ? 'bg-accent-soft text-accent-text' : 'bg-surface text-ink-2 ring-1 ring-line hover:bg-fill',
            )}
          >
            Live only
          </button>
        </div>
      </PageHeader>

      <div class="mt-5 grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div class="flex min-w-0 flex-col gap-4">
          <Show when={error()}>
            <ErrorBox error={error()} />
          </Show>
          <Show when={list()} fallback={<Show when={!error()}><Skeleton rows={6} /></Show>}>
            {(l) => (
              <Show
                when={l().length}
                fallback={
                  <Group>
                    <EmptyState
                      icon={<Bot class="size-7" aria-hidden="true" />}
                      title={filtered() ? 'No runs match' : 'No runs yet'}
                      body={
                        filtered()
                          ? 'Try other filters.'
                          : 'A run starts from a ticket’s Agent runs section, or the project’s assigner starts one. A project manager turns runs on under Setup → Agent runs.'
                      }
                    />
                  </Group>
                }
              >
                <Group>
                  <For each={l()}>{(r) => <RunRow run={r} tick={tick()} />}</For>
                </Group>
                <Show when={next() != null}>
                  <div class="flex justify-center">
                    <Button size="sm" onClick={() => void older()} busy={loading()}>
                      Older runs
                    </Button>
                  </div>
                </Show>
              </Show>
            )}
          </Show>
        </div>
        <aside class="flex min-w-0 flex-col gap-6" aria-label="Runner">
          <Show when={global.error}>
            <ErrorBox error={global.error} />
          </Show>
          <Show when={global.latest}>{(g) => <RunnerPanel g={g()} onChange={(x) => { setGlobal(x); void load(); }} />}</Show>
        </aside>
      </div>
    </div>
  );
}

/** Paused or running, runners up or down, live and queued counts; administrators pause, resume and set limits. */
function RunnerPanel(props: { g: GlobalRunner; onChange: (g: GlobalRunner) => void }) {
  const g = () => props.g;
  const [stopAll, setStopAll] = createSignal(false);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [max, setMax] = createSignal<string | null>(null);
  const [tz, setTz] = createSignal<string | null>(null);
  const [rate, setRate] = createSignal<string | null>(null);
  const maxV = () => max() ?? String(g().max_concurrent);
  const tzV = () => tz() ?? g().time_zone;
  const rateV = () => rate() ?? String(g().aud_per_usd);
  const dirty = () => maxV() !== String(g().max_concurrent) || tzV() !== g().time_zone || rateV() !== String(g().aud_per_usd);

  const patch = async (what: string, body: Parameters<typeof runs.updateGlobal>[0], done: (x: { stopped: number[] }) => string) => {
    setBusy(what);
    try {
      const out = await runs.updateGlobal(body);
      props.onChange(out);
      setMax(null);
      setTz(null);
      setRate(null);
      setStopAll(false);
      toast(done(out));
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const togglePause = () => {
    if (g().paused) return void patch('pause', { paused: false }, () => 'Runs resumed');
    const msg = stopAll()
      ? `Pause runs and stop every live run (${g().live} running, ${g().queued} queued)?`
      : 'Pause runs? No new run starts until you resume; live runs carry on.';
    if (!confirm(msg)) return;
    void patch('pause', { paused: true, ...(stopAll() ? { stop_all: true } : {}) }, (x) => (x.stopped.length ? `Runs paused; ${plural(x.stopped.length, 'run')} stopped` : 'Runs paused'));
  };
  const save = (e: SubmitEvent) => {
    e.preventDefault();
    const body: Parameters<typeof runs.updateGlobal>[0] = {};
    if (maxV() !== String(g().max_concurrent)) body.max_concurrent = Number(maxV());
    if (tzV() !== g().time_zone) body.time_zone = tzV().trim();
    if (rateV() !== String(g().aud_per_usd)) body.aud_per_usd = Number(rateV());
    void patch('limits', body, () => 'Runner settings saved');
  };

  return (
    <>
      <Group title="Runner">
        <div
          class={cx(
            'flex items-center gap-3 px-4 py-3',
            g().paused ? 'bg-amber-50 text-amber-900 dark:bg-amber-400/10 dark:text-amber-200' : '',
          )}
          data-testid="runner-state"
        >
          <Show when={g().paused} fallback={<CirclePlay class="size-5 shrink-0 text-emerald-600 dark:text-emerald-300" aria-hidden="true" />}>
            <CirclePause class="size-5 shrink-0" aria-hidden="true" />
          </Show>
          <span class="min-w-0 flex-1 text-[15px]">
            <span class="font-semibold">{g().paused ? 'Paused' : 'Running'}</span>
            <span class="block text-[13px] opacity-80">{g().paused ? 'No new run starts; live runs carry on unless stopped.' : 'Queued runs start as slots free.'}</span>
          </span>
        </div>
        <Row label="Live">{g().live}</Row>
        <Row label="Queued">{g().queued}</Row>
        <Row label="At once (all projects)">{g().max_concurrent}</Row>
        <Row label="Day counted in">{g().time_zone}</Row>
        <Row label="A$ per US$">{g().aud_per_usd}</Row>
        <Show when={g().can_edit}>
          <div class="flex flex-col gap-2 px-4 py-3">
            <Show when={!g().paused}>
              <label class="flex items-center gap-2 text-[14px] text-ink-2">
                <input type="checkbox" class="size-4 accent-[var(--df-accent)]" checked={stopAll()} onChange={(e) => setStopAll(e.currentTarget.checked)} />
                Also stop every live run
              </label>
            </Show>
            <Button
              size="sm"
              variant={g().paused ? 'primary' : stopAll() ? 'danger' : 'secondary'}
              busy={busy() === 'pause'}
              onClick={togglePause}
              icon={g().paused ? <CirclePlay class="size-4" aria-hidden="true" /> : <CirclePause class="size-4" aria-hidden="true" />}
            >
              {g().paused ? 'Resume runs' : stopAll() ? 'Pause and stop all' : 'Pause runs'}
            </Button>
          </div>
        </Show>
      </Group>

      <Group title="Runners" footer="A runner is up when it checked in within the last 2 minutes.">
        <For each={g().runners} fallback={<p class="px-4 py-3 text-[14px] text-ink-3">No runner registered. An administrator runs dragonfly create-runner NAME and starts dfly runner on a machine with Docker.</p>}>
          {(r) => (
            <div class="flex items-start gap-3 px-4 py-2.5" data-runner={r.name}>
              <Server class="mt-0.5 size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <span class="flex items-center gap-2 text-[15px]">
                  <span class={cx('size-2 rounded-full', r.up ? 'bg-emerald-500' : 'bg-zinc-400')} aria-hidden="true" />
                  <span class="font-medium">{r.name}</span>
                  <span class="text-[13px] text-ink-3">{r.up ? 'up' : 'down'}</span>
                </span>
                <span class="block text-[13px] text-ink-3">
                  {r.live} of {r.max} running · {r.adapters.join(', ') || 'no adapters'}
                  {r.version ? ` · v${r.version}` : ''}
                  {r.executor ? ` · ${r.executor}` : ''}
                </span>
                <span class="block text-[13px] text-ink-3" title={dateTime(r.last_seen_at)}>
                  {r.last_seen_at ? `Last seen ${ago(r.last_seen_at, now())}` : 'Never seen'}
                  {r.state && r.state !== 'active' ? ` · ${label(r.state)}` : ''}
                </span>
              </span>
            </div>
          )}
        </For>
      </Group>

      <Show when={g().can_edit}>
        <Group title="Limits" footer="Administrators only. The time zone sets when a project's daily run count starts over.">
          <form class="flex flex-col gap-3 px-4 py-3" onSubmit={save} aria-label="Runner limits">
            <Field label="Work runs at once, across every runner" id="g-max">
              <Input id="g-max" type="number" min="1" max="50" inputmode="numeric" value={maxV()} onInput={(e) => setMax(e.currentTarget.value)} />
            </Field>
            <Field label="Time zone" id="g-tz" hint="An IANA name, e.g. Australia/Sydney">
              <Input id="g-tz" value={tzV()} onInput={(e) => setTz(e.currentTarget.value)} />
            </Field>
            <Field label="Exchange rate (A$ per US$)" id="g-rate" hint="Used to show run costs in AUD beside USD.">
              <Input id="g-rate" type="number" min="0.01" max="100" step="0.01" inputmode="decimal" value={rateV()} onInput={(e) => setRate(e.currentTarget.value)} />
            </Field>
            <div class="flex justify-end">
              <Button type="submit" size="sm" variant="primary" busy={busy() === 'limits'} disabled={!dirty()}>
                Save
              </Button>
            </div>
          </form>
        </Group>
      </Show>
    </>
  );
}
