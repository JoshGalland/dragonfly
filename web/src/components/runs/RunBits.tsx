// Small pieces shared by the Runs pages, the issue page's Agent runs section and the Factory: a run's state badge,
// a run row, the Stop button and the live log.
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { Bot, ChevronRight, CircleStop, TriangleAlert } from 'lucide-solid';
import { ApiError, runs, type Run } from '../../lib/api';
import { createLogReader, duration, elapsedOf, money, runOutcomeText, runReasonText, runStateText, runTitle, startedBy, type LogItem } from '../../lib/runs';
import { ago, dateTime, label } from '../../lib/format';
import { now, toast } from '../../lib/store';
import { Button, Spinner, cx } from '../ui';

// ------------------------------------------------------------------ state badge

const STATE_STYLE: Record<string, { pill: string; dot: string }> = {
  queued: { pill: 'bg-slate-100 text-slate-700 dark:bg-slate-400/15 dark:text-slate-300', dot: 'bg-slate-400' },
  starting: { pill: 'bg-sky-50 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300', dot: 'bg-sky-500 animate-pulse' },
  running: { pill: 'bg-accent-soft text-accent-text', dot: 'bg-accent animate-pulse' },
  succeeded: { pill: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300', dot: 'bg-emerald-500' },
  failed: { pill: 'bg-rose-50 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300', dot: 'bg-rose-500' },
  cancelled: { pill: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-400/15 dark:text-zinc-400', dot: 'bg-zinc-400' },
  timed_out: { pill: 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300', dot: 'bg-amber-500' },
};

export function RunStateBadge(props: { state: string; stopping?: boolean; class?: string }) {
  const s = () => STATE_STYLE[props.state] ?? STATE_STYLE.queued!;
  return (
    <span class={cx('inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap', s().pill, props.class)} data-run-state={props.state}>
      <span class={cx('size-1.5 rounded-full', s().dot)} aria-hidden="true" />
      {runStateText(props.state)}
      {props.stopping ? ' · stopping' : ''}
    </span>
  );
}

/** "assigner" or "schedule" marker for runs not started by hand. */
export function TriggerTag(props: { trigger: string }) {
  return (
    <Show when={props.trigger !== 'manual'}>
      <span class="inline-flex h-5 items-center gap-1 rounded-full bg-violet-50 px-1.5 text-[11px] font-medium text-violet-700 dark:bg-violet-400/15 dark:text-violet-300">
        <Bot class="size-3" aria-hidden="true" />
        {props.trigger}
      </span>
    </Show>
  );
}

// ------------------------------------------------------------------ a row in a list of runs

/** One run in a list: id, state, issue, then outcome, phase, time, cost, attempt, runner and who started it and why. */
export function RunRow(props: { run: Run; showIssue?: boolean; tick?: number }) {
  const r = () => props.run;
  const t = () => props.tick ?? now();
  const meta = () =>
    [
      r().outcome && r().outcome !== 'none' ? runOutcomeText(r().outcome) : '',
      !r().live && r().state !== 'succeeded' && r().reason && r().reason !== r().state ? runReasonText(r().reason) : '',
      r().live && r().phase ? `phase ${r().phase}` : '',
      r().started_at ? duration(elapsedOf(r(), t())) : '',
      money(r().cost_aud, r().cost_usd),
      r().job === 'work' ? `attempt ${r().attempt}` : '',
      r().runner ? `on ${r().runner}` : '',
      r().adapter !== 'claude' ? r().adapter : '',
    ].filter(Boolean);
  return (
    <A href={`/runs/${r().id}`} class="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-fill/60" data-run={r().id}>
      <span class="mt-0.5 w-12 shrink-0 font-mono text-[13px] font-semibold text-ink-2">#{r().id}</span>
      <span class="min-w-0 flex-1">
        <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <RunStateBadge state={r().state} stopping={r().cancel_requested && r().live} />
          <Show when={props.showIssue !== false}>
            <span class="min-w-0 text-[15px]">
              <Show when={r().issue}>
                <span class="font-mono text-ink-3">{r().issue!.key}</span>{' '}
              </Show>
              {runTitle(r())}
            </span>
          </Show>
        </span>
        <Show when={meta().length}>
          <span class="mt-1 block text-[13px] text-ink-2">{meta().join(' · ')}</span>
        </Show>
        <span class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[13px] text-ink-3">
          <span>
            {startedBy(r())} · <span title={dateTime(r().created_at)}>{ago(r().created_at, now())}</span>
          </span>
          <TriggerTag trigger={r().trigger} />
          <Show when={r().request_reason}>
            <span class="min-w-0 truncate italic">“{r().request_reason}”</span>
          </Show>
        </span>
      </span>
      <ChevronRight class="mt-1.5 size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

// ------------------------------------------------------------------ stop

export function StopButton(props: { run: Run; onStopped?: (r: Run) => void; size?: 'sm' | 'md' }) {
  const [busy, setBusy] = createSignal(false);
  const stop = async () => {
    const r = props.run;
    if (!confirm(r.state === 'queued' ? `Take run ${r.id} out of the queue?` : `Stop run ${r.id}? The agent is stopped within a heartbeat and its work so far stays on the branch.`)) return;
    setBusy(true);
    try {
      const out = await runs.cancel(r.id);
      toast(out.run.state === 'cancelled' ? `Run ${r.id} stopped` : `Stopping run ${r.id}…`);
      props.onStopped?.(out.run);
    } catch (e) {
      toast(e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Show when={props.run.can.stop}>
      <Button
        size={props.size ?? 'sm'}
        variant="danger"
        busy={busy()}
        disabled={props.run.cancel_requested && props.run.state !== 'queued'}
        onClick={() => void stop()}
        icon={<CircleStop class="size-4" aria-hidden="true" />}
      >
        {props.run.cancel_requested && props.run.state !== 'queued' ? 'Stopping…' : 'Stop'}
      </Button>
    </Show>
  );
}

// ------------------------------------------------------------------ the log

const POLL_MS = 2000;
const MAX_ITEMS = 4000;
const BURST_PAGES = 20;

const timeOf = (at: string | null) => (at ? new Date(at).toLocaleTimeString() : undefined);

function Fold(props: { summary: JSX.Element; body: string; class?: string; open?: boolean }) {
  return (
    <details class={cx('group', props.class)} open={props.open}>
      <summary class="cursor-pointer list-none truncate rounded px-1 -mx-1 hover:bg-fill-strong/60 [&::-webkit-details-marker]:hidden">
        <span class="mr-1 inline-block text-ink-3 transition-transform group-open:rotate-90" aria-hidden="true">
          ›
        </span>
        {props.summary}
      </summary>
      <pre class="mt-1 mb-1.5 max-h-96 overflow-auto rounded-lg bg-surface px-2.5 py-2 whitespace-pre-wrap break-words text-ink-2 ring-1 ring-line">{props.body || '(empty)'}</pre>
    </details>
  );
}

function LogLine(props: { item: LogItem }) {
  // Items never change once read, so a plain switch is enough (For keys them by reference).
  const it = props.item;
  switch (it.kind) {
    case 'raw':
      return (
        <div
          title={timeOf(it.at)}
          data-stream={it.stream}
          class={cx(
            'whitespace-pre-wrap break-words',
            it.stream === 'runner' && 'text-ink-3',
            it.stream === 'stderr' && 'text-rose-700/80 dark:text-rose-300/80',
            it.stream === 'egress' && '-mx-1 flex gap-1.5 rounded bg-amber-50 px-1 text-amber-900 dark:bg-amber-400/10 dark:text-amber-200',
          )}
        >
          {it.stream === 'egress' ? <TriangleAlert class="mt-0.5 size-3.5 shrink-0" aria-label="Network refused" /> : null}
          {it.text}
        </div>
      );
    case 'init':
      return (
        <div class="text-ink-3 italic" title={timeOf(it.at)}>
          {it.text}
        </div>
      );
    case 'text':
      return (
        <div class="my-1 border-l-2 border-accent/60 pl-2 font-sans text-[13.5px] whitespace-pre-wrap break-words text-ink" title={timeOf(it.at)}>
          {it.text}
        </div>
      );
    case 'thinking':
      return <Fold class="text-ink-3" summary={<span class="italic">Thinking</span>} body={it.text} />;
    case 'tool':
      return (
        <Fold
          class="text-ink"
          summary={
            <>
              <span class="font-semibold text-accent-text">{it.name}</span>
              {it.summary ? <span class="text-ink-2">: {it.summary}</span> : null}
            </>
          }
          body={it.input}
        />
      );
    case 'output':
      return (
        <Fold
          class={it.error ? 'text-rose-700 dark:text-rose-300' : 'text-ink-3'}
          summary={
            <>
              {it.error ? 'Error' : 'Output'}
              {it.tool ? ` of ${it.tool}` : ''}
              {it.preview ? `: ${it.preview}` : ''}
            </>
          }
          body={it.text}
        />
      );
    case 'result':
      return (
        <div
          class={cx(
            'my-1.5 rounded-lg px-2.5 py-2 ring-1',
            it.error
              ? 'bg-rose-50 text-rose-900 ring-rose-200 dark:bg-rose-400/10 dark:text-rose-200 dark:ring-rose-400/20'
              : 'bg-emerald-50 text-emerald-900 ring-emerald-200 dark:bg-emerald-400/10 dark:text-emerald-200 dark:ring-emerald-400/20',
          )}
        >
          <div class="font-semibold">Result{it.detail ? `: ${it.detail}` : ''}</div>
          {it.text ? <div class="mt-1 font-sans text-[13.5px] whitespace-pre-wrap break-words">{it.text}</div> : null}
        </div>
      );
    default:
      return null;
  }
}

/**
 * A run's log: fetched from a byte offset and polled every 2 s while the run is live, following the end unless you
 * scroll up. Claude Code stream-json is shown as text in full and tool calls and output folded; other lines as they are.
 */
export function LogView(props: { runId: number; onEnd?: () => void; class?: string }) {
  const [items, setItems] = createSignal<LogItem[]>([]);
  const [dropped, setDropped] = createSignal(0);
  const [error, setError] = createSignal<unknown>(null);
  const [forbidden, setForbidden] = createSignal(false);
  const [done, setDone] = createSignal(false);
  const [held, setHeld] = createSignal(false);
  const [truncated, setTruncated] = createSignal(false);
  const [loaded, setLoaded] = createSignal(false);
  const [size, setSize] = createSignal(0);
  let box: HTMLDivElement | undefined;
  let follow = true;
  let offset = 0;
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader = createLogReader();
  let watched = false;
  // A memo, so a parent handing over a fresh run object with the same id doesn't restart the log.
  const runId = createMemo(() => props.runId);

  const scrollEnd = () => requestAnimationFrame(() => box && follow && (box.scrollTop = box.scrollHeight));

  const step = async (g: number, burst: number) => {
    try {
      const page = await runs.log(runId(), offset);
      if (g !== gen) return;
      offset = page.next_offset;
      setSize(page.size);
      setTruncated(page.truncated);
      setLoaded(true);
      setError(null);
      if (page.lines.length) {
        const add = page.lines.flatMap((l) => reader.read(l));
        if (add.length) {
          setItems((cur) => {
            const next = cur.concat(add);
            if (next.length <= MAX_ITEMS) return next;
            setDropped((d) => d + next.length - MAX_ITEMS);
            return next.slice(next.length - MAX_ITEMS);
          });
          scrollEnd();
        }
      }
      if (page.done) {
        setDone(true);
        // Only when the run ended while we watched (a finished run's log is done from the first page).
        if (watched) props.onEnd?.();
        return;
      }
      watched = true;
      if (page.next_offset < page.size) {
        if (burst < BURST_PAGES) return void step(g, burst + 1);
        setHeld(true);
        return;
      }
      timer = setTimeout(() => void step(g, 0), document.visibilityState === 'visible' ? POLL_MS : POLL_MS * 3);
    } catch (e) {
      if (g !== gen) return;
      if (e instanceof ApiError && e.status === 403) {
        setForbidden(true);
        return;
      }
      setError(e);
      timer = setTimeout(() => void step(g, 0), POLL_MS * 3);
    }
  };

  createEffect(
    on(runId, () => {
        clearTimeout(timer);
        const g = ++gen;
        offset = 0;
        watched = false;
        follow = true;
        reader = createLogReader();
        setItems([]);
        setDropped(0);
        setDone(false);
        setHeld(false);
        setLoaded(false);
        setForbidden(false);
        void step(g, 0);
      }),
  );
  onCleanup(() => {
    gen++;
    clearTimeout(timer);
  });

  const more = () => {
    setHeld(false);
    void step(gen, 0);
  };

  return (
    <div class={cx('flex flex-col gap-1.5', props.class)} data-testid="run-log">
      <Show
        when={!forbidden()}
        fallback={<p class="rounded-xl bg-fill px-3 py-2.5 text-[14px] text-ink-3">Logs need the developer role on the project.</p>}
      >
        <div
          ref={box}
          onScroll={() => {
            if (box) follow = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
          }}
          class="max-h-[60vh] min-h-24 overflow-auto overscroll-contain rounded-xl bg-fill/60 px-3 py-2 font-mono text-[12px] leading-relaxed ring-1 ring-line sm:max-h-[36rem]"
          role="log"
          aria-live="off"
          aria-label="Run log"
          tabIndex={0}
        >
          <Show when={dropped()}>
            <p class="text-ink-3 italic">{dropped()} earlier lines not shown.</p>
          </Show>
          <For each={items()}>{(it) => <LogLine item={it} />}</For>
          <Show when={!loaded()}>
            <p class="flex items-center gap-2 text-ink-3">
              <Spinner class="size-3.5" /> Loading the log…
            </p>
          </Show>
          <Show when={loaded() && !items().length}>
            <p class="text-ink-3 italic">{done() ? 'No log lines.' : 'No log lines yet.'}</p>
          </Show>
          <Show when={loaded() && !done() && !held() && items().length}>
            <p class="mt-1 flex items-center gap-2 text-ink-3" aria-hidden="true">
              <Spinner class="size-3" /> live
            </p>
          </Show>
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[12px] text-ink-3">
          <span>{size() >= 1024 * 1024 ? `${(size() / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(size() / 1024)} KB`}</span>
          <Show when={truncated()}>
            <span class="text-amber-800 dark:text-amber-300">The log reached its size limit; later lines were dropped.</span>
          </Show>
          <Show when={held()}>
            <Button size="sm" variant="plain" onClick={more}>
              Load more of the log
            </Button>
          </Show>
          <Show when={error()}>
            <span class="text-danger">Couldn’t load the log ({error() instanceof Error ? (error() as Error).message : 'error'}); retrying.</span>
          </Show>
        </div>
      </Show>
    </div>
  );
}

/** Phase in words, for badges and tables. */
export const phaseText = (p: string | null | undefined) => (p ? label(p) : '');
