// The issue page's Agent runs section: the issue's runs, Start run (or why a run can't start), Stop, and the live
// run's log inline.
import { For, Show, createEffect, createResource, createSignal, on, onCleanup } from 'solid-js';
import { A } from '@solidjs/router';
import { Bot, CirclePause, Play } from 'lucide-solid';
import { ApiError, runs, type IssueDetail, type IssueRuns as IssueRunsT, type Run, type RunRefusal } from '../../lib/api';
import { createTicker } from '../../lib/runs';
import { safe } from '../../lib/resource';
import { store, toast } from '../../lib/store';
import { Button, ErrorBox, Field, Group, Input, Select, Sheet } from '../ui';
import { LogView, RunRow, StopButton } from './RunBits';

const POLL_LIVE_MS = 5000;
const POLL_IDLE_MS = 30_000;

export function IssueRuns(props: { issue: IssueDetail }) {
  const [res, { refetch, mutate }] = createResource(() => props.issue.key, (k) => runs.forIssue(k));
  const safeRes = safe(res);
  // latest: keep showing the list while a refetch is in flight.
  const data = () => safeRes.latest;
  const [open, setOpen] = createSignal(false);
  const tick = createTicker(1000);
  const anyLive = () => !!data()?.runs.some((r) => r.live);
  // The run whose log shows inline: the newest one that has started and not ended.
  const current = () => data()?.runs.find((r) => r.state === 'starting' || r.state === 'running');

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        if (document.visibilityState === 'visible') void refetch();
        else schedule();
      },
      anyLive() ? POLL_LIVE_MS : POLL_IDLE_MS,
    );
  };
  createEffect(on(() => res.state, (s) => (s === 'ready' || s === 'errored') && schedule()));
  onCleanup(() => clearTimeout(timer));

  const replace = (r: Run) => mutate((cur) => (cur ? { ...cur, runs: cur.runs.map((x) => (x.id === r.id ? r : x)) } : cur));
  // Hidden when the project has runs off and the issue never had one.
  const shown = () => !!data() && (data()!.enabled || data()!.runs.length > 0);

  return (
    <Show when={shown() || res.error}>
      <Group
        title="Agent runs"
        action={
          <Show when={data()?.can_start}>
            <Button size="sm" variant="plain" icon={<Play class="size-3.5" aria-hidden="true" />} onClick={() => setOpen(true)}>
              Start run
            </Button>
          </Show>
        }
        footer={
          <Show when={data()}>
            {(d) => (
              <>
                <A href={`/runs?project=${encodeURIComponent(props.issue.project)}`} class="text-accent-text hover:underline">
                  All runs in {props.issue.project}
                </A>
                {d().start_refused && d().enabled ? ` · ${d().start_refused}` : ''}
              </>
            )}
          </Show>
        }
      >
        <Show when={res.error}>
          <div class="px-4 py-3">
            <ErrorBox error={res.error} />
          </div>
        </Show>
        <Show when={data()}>
          {(d) => (
            <>
              <Show when={d().paused}>
                <p class="flex items-center gap-2 bg-amber-50 px-4 py-2.5 text-[14px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">
                  <CirclePause class="size-4 shrink-0" aria-hidden="true" />
                  Runs are paused: a run started now waits in the queue.
                </p>
              </Show>
              <Show when={d().enabled && !d().eligible.ok && !anyLive()}>
                <Refusals reasons={d().eligible.reasons} />
              </Show>
              <For each={d().runs} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No runs on this ticket yet.</p>}>
                {(r) => (
                  <div>
                    <RunRow run={r} showIssue={false} tick={tick()} />
                    <Show when={r.can.stop}>
                      <div class="-mt-1 flex justify-end px-4 pb-2">
                        <StopButton run={r} onStopped={replace} />
                      </div>
                    </Show>
                  </div>
                )}
              </For>
              <Show when={current()}>
                {(r) => (
                  <Show when={r().can.log}>
                    <div class="px-4 py-3">
                      <p class="mb-1.5 flex items-center gap-1.5 text-[13px] font-medium text-ink-2">
                        <Bot class="size-4" aria-hidden="true" /> Run {r().id} live log ·{' '}
                        <A href={`/runs/${r().id}`} class="text-accent-text hover:underline">
                          open the run
                        </A>
                      </p>
                      <LogView runId={r().id} onEnd={() => void refetch()} />
                    </div>
                  </Show>
                )}
              </Show>
              <StartSheet open={open()} issue={props.issue} info={d()} onClose={() => setOpen(false)} onStarted={() => void refetch()} />
            </>
          )}
        </Show>
      </Group>
    </Show>
  );
}

function Refusals(props: { reasons: RunRefusal[]; title?: string }) {
  return (
    <div class="px-4 py-3 text-[14px]" data-testid="run-refusals">
      <p class="font-medium text-ink-2">{props.title ?? 'A run can’t start on this ticket now:'}</p>
      <ul class="mt-1 list-disc pl-5 text-ink-3">
        <For each={props.reasons}>{(r) => <li data-code={r.code}>{r.message}</li>}</For>
      </ul>
    </div>
  );
}

function StartSheet(props: { open: boolean; issue: IssueDetail; info: IssueRunsT; onClose: () => void; onStarted: () => void }) {
  const [reason, setReason] = createSignal('');
  const [adapter, setAdapter] = createSignal('');
  const [model, setModel] = createSignal('');
  const [minutes, setMinutes] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const agent = () => store.me()?.kind === 'agent';
  createEffect(
    on(
      () => props.open,
      (o) => {
        if (!o) return;
        setReason('');
        setAdapter(props.info.adapters[0] ?? '');
        setModel('');
        setMinutes('');
        setError(null);
      },
    ),
  );
  const refusals = () => {
    const e = error();
    return e instanceof ApiError && e.code === 'NOT_ELIGIBLE' && Array.isArray(e.details?.reasons) ? (e.details.reasons as RunRefusal[]) : null;
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const m = Number(minutes());
      const r = await runs.start(props.issue.key, {
        reason: reason().trim() || undefined,
        adapter: props.info.adapters.length > 1 ? adapter() || undefined : undefined,
        model: model().trim() || undefined,
        minutes: minutes().trim() && Number.isFinite(m) && m > 0 ? Math.min(Math.round(m), props.info.max_minutes) : undefined,
      });
      toast(props.info.paused ? `Run ${r.id} queued; runs are paused, so it waits` : `Run ${r.id} queued`);
      props.onStarted();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title={`Start a run on ${props.issue.key}`}
      footer={
        <>
          <Button size="sm" onClick={props.onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" type="submit" form="start-run" busy={busy()} disabled={agent() && !reason().trim()}>
            Start run
          </Button>
        </>
      }
    >
      <form id="start-run" class="flex flex-col gap-4" onSubmit={submit}>
        <p class="text-[14px] text-ink-2">
          An agent from the project’s pool claims the ticket in a sandbox, works on it, and opens a change or hands it back. Runs never merge.
        </p>
        <Show when={props.info.paused}>
          <p class="rounded-xl bg-amber-50 px-3 py-2 text-[14px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-200">Runs are paused: it will wait in the queue.</p>
        </Show>
        <Field label={agent() ? 'Why this run' : 'Why this run (optional)'} id="run-reason" hint="One line, recorded with the run and shown wherever it appears.">
          <Input id="run-reason" value={reason()} maxLength={500} onInput={(e) => setReason(e.currentTarget.value)} placeholder="e.g. small, well-specified fix" />
        </Field>
        <Show when={props.info.adapters.length > 1}>
          <Field label="Agent" id="run-adapter">
            <Select id="run-adapter" value={adapter()} onChange={(e) => setAdapter(e.currentTarget.value)} options={props.info.adapters.map((a) => ({ value: a, label: a }))} />
          </Field>
        </Show>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Model (optional)" id="run-model" hint="Blank: the project’s default.">
            <Input id="run-model" value={model()} maxLength={100} onInput={(e) => setModel(e.currentTarget.value)} placeholder="Default" />
          </Field>
          <Field label="Time limit, minutes" id="run-minutes" hint={`At most ${props.info.max_minutes}.`}>
            <Input
              id="run-minutes"
              type="number"
              min="1"
              max={props.info.max_minutes}
              inputmode="numeric"
              value={minutes()}
              onInput={(e) => setMinutes(e.currentTarget.value)}
              placeholder={String(props.info.max_minutes)}
            />
          </Field>
        </div>
        <Show when={error()}>
          <Show when={refusals()} fallback={<ErrorBox error={error()} />}>
            {(rs) => (
              <div class="rounded-xl bg-danger-soft">
                <Refusals reasons={rs()} title="The server refused: the ticket isn’t eligible." />
              </div>
            )}
          </Show>
        </Show>
      </form>
    </Sheet>
  );
}
