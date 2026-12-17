import { For, Show, createResource, createSignal } from 'solid-js';
import { CircleCheck, CircleMinus, CircleX, FlaskConical, Shield, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-solid';
import { api, enc, type DfEvent, type IssueDetail, type IssueTest, type TestHistory, type TestResult, type TestRun, type Verification } from '../lib/api';
import { ago, dateTime, plural } from '../lib/format';
import { now } from '../lib/store';
import { ErrorBox, Spinner, cx } from './ui';
import { safe } from '../lib/resource';

const STATE: Record<Verification['state'], { text: string; cls: string; icon: typeof Shield }> = {
  verified: { text: 'Verified', cls: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300', icon: ShieldCheck },
  failing: { text: 'Failing', cls: 'bg-rose-50 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300', icon: ShieldX },
  pending: { text: 'Not verified', cls: 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300', icon: ShieldAlert },
  untested: { text: 'Untested', cls: 'bg-fill text-ink-2', icon: Shield },
};

/** Verification state of an issue's fix, from its tests. */
export function VerificationBadge(props: { verification: Verification; class?: string }) {
  const s = () => STATE[props.verification.state] ?? STATE.untested;
  const Icon = () => {
    const I = s().icon;
    return <I class="size-3.5" aria-hidden="true" />;
  };
  return (
    <span
      class={cx('inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap', s().cls, props.class)}
      title={`Tests: ${props.verification.detail}`}
      data-verification={props.verification.state}
    >
      <Icon />
      {s().text}
    </span>
  );
}

/** History and activity-feed wording for test and documentation events; null for other events. */
export function testEventText(e: DfEvent): string | null {
  const word = (state: string | undefined) => (STATE[state as Verification['state']]?.text ?? state ?? '').toLowerCase();
  switch (e.type) {
    case 'test_recorded':
      return `recorded a ${e.new === 'pass' ? 'passing' : e.new === 'fail' ? 'failing' : 'skipped'} run of “${e.data?.test ?? 'a test'}”`;
    case 'test_retired':
      return `retired the test “${e.new}”`;
    case 'test_restored':
      return `restored the test “${e.new}”`;
    case 'verification_changed':
      return `changed verification from ${word(e.old)} to ${word(e.new)}`;
    case 'doc_added':
      return `linked documentation “${e.new}”`;
    default:
      return null;
  }
}

const RESULT: Record<TestResult, { cls: string; icon: typeof CircleCheck; text: string }> = {
  pass: { cls: 'text-emerald-700 dark:text-emerald-300', icon: CircleCheck, text: 'Passed' },
  fail: { cls: 'text-rose-700 dark:text-rose-300', icon: CircleX, text: 'Failed' },
  skipped: { cls: 'text-ink-3', icon: CircleMinus, text: 'Skipped' },
};

function ResultIcon(props: { result: TestResult | undefined; class?: string }) {
  const r = () => RESULT[props.result ?? 'skipped'];
  const I = r().icon;
  return (
    <span class={cx('inline-flex shrink-0', r().cls, props.class)} title={r().text}>
      <I class="size-5" aria-hidden="true" />
      <span class="sr-only">{r().text}</span>
    </span>
  );
}

const mono = 'font-mono text-[12.5px] break-all text-ink-2';

function RunItem(props: { run: TestRun }) {
  const r = () => props.run;
  const env = () => (r().environment == null ? null : typeof r().environment === 'string' ? (r().environment as string) : JSON.stringify(r().environment));
  return (
    <li class="flex min-w-0 gap-2.5 py-2.5">
      <ResultIcon result={r().result} class="mt-px [&_svg]:size-4" />
      <div class="min-w-0 flex-1">
        <p class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
          <span class={cx('font-medium', RESULT[r().result].cls)}>{RESULT[r().result].text}</span>
          <span class="text-ink-2">{r().run_by}</span>
          <span class="text-xs text-ink-3" title={dateTime(r().run_at)}>
            {ago(r().run_at, now())}
          </span>
          <Show when={r().commit_sha}>
            <span class="font-mono text-xs text-ink-3">{r().commit_sha!.slice(0, 12)}</span>
          </Show>
        </p>
        <Show when={env()}>
          <p class="mt-0.5 text-xs break-words text-ink-3">{env()}</p>
        </Show>
        <Show when={r().output}>
          <pre class="mt-1.5 max-h-72 overflow-auto rounded-xl bg-fill px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre text-ink-2">{r().output}</pre>
        </Show>
      </div>
    </li>
  );
}

function TestItem(props: { test: IssueTest; runs: TestRun[] | undefined; loading: boolean; error: unknown; onOpen: () => void }) {
  const t = () => props.test;
  return (
    <li class={cx('min-w-0', t().retired && 'opacity-70')}>
      <details class="group" onToggle={(e) => e.currentTarget.open && props.onOpen()}>
        <summary class="flex cursor-pointer list-none gap-3 px-4 py-3 hover:bg-fill/60 [&::-webkit-details-marker]:hidden">
          <ResultIcon result={t().latest?.result} class="mt-0.5" />
          <span class="min-w-0 flex-1">
            <span class={cx('block text-[15px] leading-snug font-medium break-words text-ink', t().retired && 'line-through decoration-ink-3')}>{t().name}</span>
            <span class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
              <span class="rounded-full bg-fill px-2 py-0.5 text-[11px] font-semibold tracking-wide text-ink-2 uppercase">{t().kind}</span>
              <Show when={t().retired}>
                <span class="font-medium text-ink-2">Retired</span>
              </Show>
              <Show when={t().latest}>
                {(l) => (
                  <span>
                    {l().run_by} · <span title={dateTime(l().run_at)}>{ago(l().run_at, now())}</span>
                    <Show when={l().commit_sha}> · <span class="font-mono">{l().commit_sha!.slice(0, 7)}</span></Show>
                  </span>
                )}
              </Show>
              <span>{plural(t().run_count, 'run')}</span>
            </span>
          </span>
          <span class="mt-0.5 shrink-0 text-sm text-accent-text group-open:hidden">Runs</span>
          <span class="mt-0.5 hidden shrink-0 text-sm text-accent-text group-open:inline">Hide</span>
        </summary>
        <div class="min-w-0 border-t border-line px-4 pt-2 pb-1">
          <Show when={t().retired?.reason}>
            <p class="py-1 text-sm text-ink-2">Retired: {t().retired!.reason}</p>
          </Show>
          <Show when={t().location || t().command}>
            <dl class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 py-1.5 text-sm">
              <Show when={t().location}>
                <dt class="text-ink-3">Location</dt>
                <dd class={mono}>{t().location}</dd>
              </Show>
              <Show when={t().command}>
                <dt class="text-ink-3">Command</dt>
                <dd class={mono}>{t().command}</dd>
              </Show>
            </dl>
          </Show>
          <Show when={props.error}>
            <ErrorBox error={props.error} class="my-2" />
          </Show>
          <Show when={props.runs} fallback={<Show when={props.loading}><div class="flex justify-center py-3 text-ink-3"><Spinner /></div></Show>}>
            <ol class="divide-y divide-line" aria-label={`Runs of ${t().name}, newest first`}>
              <For each={props.runs}>{(r) => <RunItem run={r} />}</For>
            </ol>
          </Show>
        </div>
      </details>
    </li>
  );
}

/** The tests that verify the issue's fix, with each one's latest result and, on demand, its run history. */
export function IssueTests(props: { issue: IssueDetail }) {
  const [want, setWant] = createSignal(false);
  // Fetched the first time a test is opened, and again whenever the issue changes.
  const [historyRes] = createResource(
    () => (want() && props.issue.tests.length ? `${props.issue.key}|${props.issue.updated_at}` : null),
    (k) => api.get<TestHistory>(`/issues/${enc(k.split('|')[0]!)}/tests`),
  );
  const history = safe(historyRes);
  const runsOf = (name: string) => history.latest?.tests.find((t) => t.name === name)?.runs;
  return (
    <section aria-labelledby="tests-h" class="flex flex-col gap-3">
      <div class="flex flex-wrap items-center gap-2 px-1">
        <h2 id="tests-h" class="flex items-center gap-2 text-[17px] font-semibold">
          <FlaskConical class="size-4.5 text-ink-3" aria-hidden="true" />
          Tests <span class="text-ink-3 tabular-nums">{props.issue.tests.length}</span>
        </h2>
        <VerificationBadge verification={props.issue.verification} class="ml-auto" />
      </div>
      <Show
        when={props.issue.tests.length}
        fallback={<p class="px-1 text-[15px] text-ink-3">No tests recorded. Agents record the tests that prove a fix, and each run, with record_test.</p>}
      >
        <Show when={props.issue.verification.state !== 'verified' && props.issue.verification.state !== 'untested'}>
          <p class="px-1 text-sm text-ink-2">{props.issue.verification.detail}.</p>
        </Show>
        <ul class="divide-y divide-line overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line">
          <For each={props.issue.tests}>
            {(t) => <TestItem test={t} runs={runsOf(t.name)} loading={history.loading} error={history.error} onOpen={() => setWant(true)} />}
          </For>
        </ul>
      </Show>
    </section>
  );
}
