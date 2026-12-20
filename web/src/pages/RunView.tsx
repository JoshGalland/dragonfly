import { Show, createEffect, createResource, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { A, useParams } from '@solidjs/router';
import { ChevronLeft } from 'lucide-solid';
import { ApiError, runs, type Run } from '../lib/api';
import { dateTime, label, timeLeft } from '../lib/format';
import { createTicker, duration, elapsedOf, money, runOutcomeText, runReasonText, runTitle, startedBy } from '../lib/runs';
import { safe } from '../lib/resource';
import { Group, PageHeader, Row, Skeleton, ErrorBox, Spinner } from '../components/ui';
import { Markdown } from '../components/Markdown';
import { ChangeStateBadge } from '../components/git/GitBits';
import { LogView, RunStateBadge, StopButton, TriggerTag } from '../components/runs/RunBits';

const POLL_MS = 3000;

const num = (v: number | undefined) => (typeof v === 'number' ? v.toLocaleString() : '');

/** One run: who started it and why, where it ran, timings, usage and cost, outcome, the live log and its brief. */
export function RunView() {
  const params = useParams<{ id: string }>();
  const [res, { refetch, mutate }] = createResource(() => params.id, (id) => runs.get(id).then((r) => r.run));
  const run = safe(res);
  const r = () => run.latest;
  const tick = createTicker(1000);

  let timer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(
      () => res.state,
      (s) => {
        clearTimeout(timer);
        if (s !== 'ready' && s !== 'errored') return;
        // Poll while the run is live (and retry after an error once it has loaded).
        if (!r()?.live) return;
        timer = setTimeout(() => void refetch(), document.visibilityState === 'visible' ? POLL_MS : POLL_MS * 3);
      },
    ),
  );
  onCleanup(() => clearTimeout(timer));

  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A
            href={r() ? `/runs?project=${encodeURIComponent(r()!.project)}` : '/runs'}
            class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline"
          >
            <ChevronLeft class="size-5" aria-hidden="true" /> Runs
          </A>
        }
        title={`Run ${r()?.id ?? params.id}`}
        subtitle={
          <Show when={r()} fallback=" ">
            {(x) => (
              <>
                <Show when={x().issue} fallback={runTitle(x())}>
                  {(i) => (
                    <>
                      <A href={`/issues/${i().key}`} class="font-mono text-accent-text hover:underline">
                        {i().key}
                      </A>{' '}
                      {i().summary}
                    </>
                  )}
                </Show>
              </>
            )}
          </Show>
        }
        actions={<Show when={r()}>{(x) => <StopButton run={x()} onStopped={(n) => mutate(n)} />}</Show>}
      >
        <Show when={r()}>
          {(x) => (
            <div class="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
              <RunStateBadge state={x().state} stopping={x().cancel_requested && x().live} />
              <Show when={x().live && x().phase}>
                <span class="font-mono font-semibold text-accent-text">{x().phase}</span>
              </Show>
              <Show when={x().started_at}>
                <span class="tabular-nums">{duration(elapsedOf(x(), tick()))}</span>
              </Show>
              <Show when={money(x().cost_aud, x().cost_usd)}>
                <span>· {money(x().cost_aud, x().cost_usd)}</span>
              </Show>
            </div>
          )}
        </Show>
      </PageHeader>

      <div class="mt-5">
        <Show when={run.error && !r()}>
          <ErrorBox error={run.error} />
        </Show>
        <Show when={r()} fallback={<Show when={!run.error}><Skeleton rows={6} /></Show>}>
          {(x) => (
            <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
              <div class="flex min-w-0 flex-col gap-6">
                <Show when={x().reason_detail || (x().state !== 'succeeded' && !x().live && x().reason)}>
                  <div
                    class={
                      x().state === 'succeeded'
                        ? 'rounded-2xl bg-surface px-4 py-3 text-[15px] shadow-card ring-1 ring-line'
                        : 'rounded-2xl bg-amber-50 px-4 py-3 text-[15px] text-amber-950 ring-1 ring-amber-200 dark:bg-amber-400/10 dark:text-amber-100 dark:ring-amber-400/20'
                    }
                  >
                    <Show when={x().reason && x().state !== 'succeeded'}>
                      <p class="font-medium">Ended because {runReasonText(x().reason)}.</p>
                    </Show>
                    <Show when={x().reason_detail}>
                      <p class="mt-0.5 whitespace-pre-wrap break-words">{x().reason_detail}</p>
                    </Show>
                  </div>
                </Show>
                <Show when={x().summary}>
                  <Group title="The agent’s last message">
                    <div class="px-4 py-3">
                      <Markdown text={x().summary!} />
                    </div>
                  </Group>
                </Show>
                <section class="flex flex-col gap-2">
                  <div class="flex min-h-7 items-end px-4">
                    <h2 class="text-[13px] font-medium tracking-wide text-ink-3 uppercase">Log</h2>
                  </div>
                  <Show
                    when={x().can.log}
                    fallback={<p class="rounded-2xl bg-surface px-4 py-3 text-[15px] text-ink-3 ring-1 ring-line">Logs need the developer role on {x().project}.</p>}
                  >
                    <LogView runId={x().id} onEnd={() => void refetch()} />
                  </Show>
                </section>
                <Show when={x().can.log}>
                  <ContextPack id={x().id} />
                </Show>
              </div>
              <aside class="flex min-w-0 flex-col gap-6" aria-label="Run details">
                <RunFacts r={x()} now={tick()} />
              </aside>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}

function RunFacts(props: { r: Run; now: number }) {
  const r = () => props.r;
  const u = () => r().usage ?? {};
  const tokens = () => {
    const bits = [
      u().input_tokens != null ? `${num(u().input_tokens)} in` : '',
      u().output_tokens != null ? `${num(u().output_tokens)} out` : '',
      u().cache_read_tokens != null ? `${num(u().cache_read_tokens)} cache read` : '',
      u().cache_write_tokens != null ? `${num(u().cache_write_tokens)} cache write` : '',
    ].filter(Boolean);
    return bits.join(' · ');
  };
  const Opt = (p: { label: string; when: unknown; children: JSX.Element }) => (
    <Show when={p.when}>
      <Row label={p.label}>{p.children}</Row>
    </Show>
  );
  return (
    <>
      <Group title="Run">
        <Row label="Started by">
          <span class="inline-flex flex-wrap items-center justify-end gap-1.5">
            {startedBy(r())}
            <TriggerTag trigger={r().trigger} />
          </span>
        </Row>
        <Opt label="Why" when={r().request_reason}>
          <span class="italic">“{r().request_reason}”</span>
        </Opt>
        <Row label="Job">{r().job === 'dispatch' ? 'Assigner (choosing work)' : r().job === 'scheduled' ? `Scheduled: ${r().schedule?.name ?? 'a schedule'} (${r().schedule?.kind ?? 'prompt'}, no ticket)` : 'Work on the ticket'}</Row>
        <Opt label="Agent" when={r().agent}>
          {r().agent}
        </Opt>
        <Opt label="Runner" when={r().runner}>
          {r().runner}
        </Opt>
        <Row label="Adapter">
          {r().adapter}
          {r().model ? ` · ${r().model}` : ''}
        </Row>
        <Opt label="Attempt" when={r().job === 'work'}>
          {r().attempt}
        </Opt>
        <Opt label="Branch" when={r().branch}>
          <span class="font-mono text-[13px]">{r().branch}</span>
        </Opt>
      </Group>
      <Group title="Time">
        <Row label="Queued">{dateTime(r().created_at)}</Row>
        <Opt label="Started" when={r().started_at}>
          {dateTime(r().started_at)}
        </Opt>
        <Opt label="Finished" when={r().finished_at}>
          {dateTime(r().finished_at)}
        </Opt>
        <Opt label="Elapsed" when={r().started_at}>
          <span class="tabular-nums">{duration(elapsedOf(r(), props.now))}</span>
        </Opt>
        <Opt label="Deadline" when={r().deadline_at}>
          <span title={dateTime(r().deadline_at)}>{r().live ? timeLeft(r().deadline_at!, props.now) : dateTime(r().deadline_at)}</span>
        </Opt>
        <Opt label="Time limit" when={r().budget?.max_minutes}>
          {r().budget.max_minutes} min
        </Opt>
        <Opt label="Last heartbeat" when={r().live && r().last_heartbeat_at}>
          {dateTime(r().last_heartbeat_at)}
        </Opt>
      </Group>
      <Group title="Usage">
        <Row label="Cost">{money(r().cost_aud, r().cost_usd) || 'Not recorded'}</Row>
        <Opt label="Dollar cap" when={r().budget?.max_usd}>
          US${r().budget.max_usd}
        </Opt>
        <Opt label="Turns" when={u().turns != null}>
          {num(u().turns)}
        </Opt>
        <Opt label="Tool calls" when={u().tool_calls != null}>
          {num(u().tool_calls)}
        </Opt>
        <Opt label="Tokens" when={tokens()}>
          <span class="text-[14px]">{tokens()}</span>
        </Opt>
        <Opt label="Network refused" when={u().egress_refused}>
          {num(u().egress_refused)}
        </Opt>
      </Group>
      <Show when={!r().live}>
        <Group title="Outcome">
          <Row label="Outcome">{r().outcome ? label(runOutcomeText(r().outcome)) : 'None'}</Row>
          <Opt label="Reason" when={r().reason}>
            {runReasonText(r().reason)}
          </Opt>
          <Opt label="Exit code" when={r().exit_code != null}>
            <span class="font-mono">{r().exit_code}</span>
          </Opt>
          <Opt label="Change" when={r().change}>
            <A href={`/git/changes/${r().change!.id}`} class="inline-flex items-center gap-2 text-accent-text hover:underline">
              <ChangeStateBadge state={r().change!.state} />
              Open the change
            </A>
          </Opt>
          <Opt label="Stopped by" when={r().cancel_requested_by}>
            {r().cancel_requested_by}
          </Opt>
        </Group>
      </Show>
      <Show when={r().live && r().change}>
        <Group title="Change">
          <Row label="Change">
            <A href={`/git/changes/${r().change!.id}`} class="text-accent-text hover:underline">
              Open the change
            </A>
          </Row>
        </Group>
      </Show>
    </>
  );
}

/** The brief the run was given, folded; fetched the first time it is opened. */
function ContextPack(props: { id: number }) {
  const [open, setOpen] = createSignal(false);
  const [res] = createResource(
    () => (open() ? props.id : undefined),
    (id) => runs.context(id),
  );
  const ctx = safe(res);
  const err = () => res.error as unknown;
  return (
    <details class="group rounded-2xl bg-surface shadow-card ring-1 ring-line" onToggle={(e) => e.currentTarget.open && setOpen(true)} data-testid="run-context">
      <summary class="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-[15px] font-medium [&::-webkit-details-marker]:hidden">
        <span>Context pack: the brief the run was given</span>
        <span class="text-ink-3 transition-transform group-open:rotate-90" aria-hidden="true">
          ›
        </span>
      </summary>
      <div class="border-t border-line px-4 py-3">
        <Show when={err()}>
          <p class="text-[14px] text-ink-3">
            {err() instanceof ApiError && (err() as ApiError).status === 403 ? 'The context pack needs the developer role on the project.' : String((err() as Error)?.message ?? err())}
          </p>
        </Show>
        <Show when={ctx()} fallback={<Show when={!err()}><Spinner class="size-4 text-ink-3" /></Show>}>
          {(c) => <Show when={c().context} fallback={<p class="text-[14px] text-ink-3">No context pack recorded (it is made when the run starts).</p>}>{(t) => <Markdown text={t()} />}</Show>}
        </Show>
      </div>
    </details>
  );
}
