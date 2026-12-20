// An ask (a question from someone, usually an agent, to one person on a ticket): the question, and the controls to
// answer it (an option or some text), put it off (Not now), send it back (Not mine) or withdraw it. Used on Waiting
// on you and at the top of the ticket page.
import { For, Show, createSignal, type JSX } from 'solid-js';
import { CalendarClock, CornerUpLeft, Star, Undo2 } from 'lucide-solid';
import { asks, type AskKind, type AskResult } from '../lib/api';
import { draft } from '../lib/drafts';
import { toast } from '../lib/store';
import { Markdown } from './Markdown';
import { Button, ErrorBox, cx } from './ui';

const SMALL_INPUT = 'h-9 rounded-xl bg-surface px-3 text-[16px] text-ink outline-none ring-1 ring-line placeholder:text-ink-3 focus:ring-2 focus:ring-accent sm:text-[14px]';

export const ASK_KIND_LABEL: Record<AskKind, string> = {
  decision: 'Decision',
  account: 'Account or purchase',
  hands: 'Hands-on test',
  info: 'Information',
};

/** The question as Markdown, clamped to a few lines with a control to show it all when it is long. */
export function AskQuestion(props: { text: string; clamp?: boolean }) {
  const [open, setOpen] = createSignal(false);
  const long = () => props.text.length > 280 || props.text.split('\n').length > 4;
  return (
    <div>
      <div class={cx(props.clamp !== false && long() && !open() && 'line-clamp-4')}>
        <Markdown text={props.text} />
      </div>
      <Show when={props.clamp !== false && long()}>
        <button type="button" class="mt-1 text-[13px] font-medium text-accent-text hover:underline" aria-expanded={open()} onClick={() => setOpen(!open())}>
          {open() ? 'Show less' : 'Show all'}
        </button>
      </Show>
    </div>
  );
}

/** 9:00 local time, `days` from today. */
const morning = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(9, 0, 0, 0);
  return d;
};
/** 9:00 next Monday (a week from today when today is Monday). */
const nextWeek = () => morning(((8 - new Date().getDay()) % 7) || 7);

export type AskOutcome = 'answered' | 'snoozed' | 'declined' | 'withdrawn';

/**
 * What the person (or whoever may) can do with an open ask. onDone runs after the server accepted it, with what
 * happened; warnings (the ticket couldn't go back to its earlier status) are shown as toasts.
 */
export function AskControls(props: {
  id: number;
  options: string[];
  recommended: string | null;
  canAnswer: boolean;
  canSnooze: boolean;
  canWithdraw?: boolean;
  /** Prefix for element ids, so several rows on one page stay unique. */
  idPrefix?: string;
  onDone: (what: AskOutcome) => void;
}) {
  // Kept as drafts: a list that refreshes, another page or a reload must not lose what is half typed.
  const [text, setText] = draft(`ask:${props.id}:answer`);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const [panel, setPanel] = createSignal<null | 'later' | 'notmine'>(null);
  const [reason, setReason] = draft(`ask:${props.id}:reason`);
  const [date, setDate] = createSignal('');
  const pid = () => `${props.idPrefix ?? 'ask'}-${props.id}`;

  const run = async (tag: string, fn: () => Promise<unknown>, what: AskOutcome, msg: string) => {
    setBusy(tag);
    setError(null);
    try {
      const r = (await fn()) as Partial<AskResult>;
      for (const w of r.warnings ?? []) toast(`${w.message}.`, 'info');
      toast(msg);
      setText('');
      setReason('');
      props.onDone(what);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const answer = (choice?: string) =>
    run(choice ? `opt:${choice}` : 'send', () => asks.answer(props.id, { ...(choice ? { choice } : {}), ...(text().trim() ? { answer: text().trim() } : {}) }), 'answered', 'Answer sent');
  const snooze = (until: Date) => run('later', () => asks.snooze(props.id, until.toISOString()), 'snoozed', `Hidden until ${until.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`);

  const small = (p: { children: JSX.Element; onClick: () => void; pressed?: boolean; icon?: JSX.Element }) => (
    <button
      type="button"
      aria-expanded={p.pressed}
      onClick={p.onClick}
      class={cx('inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors', p.pressed ? 'bg-fill-strong text-ink' : 'text-ink-2 hover:bg-fill')}
    >
      {p.icon}
      {p.children}
    </button>
  );

  return (
    <div class="mt-2.5 flex flex-col gap-2">
      <Show when={props.canAnswer}>
        <Show when={props.options.length}>
          <div class="flex flex-wrap gap-2" role="group" aria-label="Answer with an option">
            <For each={props.options}>
              {(o) => (
                <Button
                  size="sm"
                  variant={o === props.recommended ? 'primary' : 'secondary'}
                  busy={busy() === `opt:${o}`}
                  disabled={!!busy()}
                  icon={o === props.recommended ? <Star class="size-3.5" aria-hidden="true" /> : undefined}
                  title={o === props.recommended ? 'Recommended' : undefined}
                  onClick={() => void answer(o)}
                >
                  {o}
                  <Show when={o === props.recommended}>
                    <span class="sr-only"> (recommended)</span>
                  </Show>
                </Button>
              )}
            </For>
          </div>
        </Show>
        <form
          class="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text().trim()) void answer();
          }}
        >
          <label for={`${pid()}-answer`} class="sr-only">
            Your answer
          </label>
          <textarea
            id={`${pid()}-answer`}
            rows={1}
            placeholder={props.options.length ? 'Or write an answer (added to an option if you pick one)…' : 'Write your answer…'}
            value={text()}
            onInput={(e) => setText(e.currentTarget.value)}
            class="min-h-9 w-full min-w-0 flex-1 resize-y rounded-xl bg-fill px-3 py-2 text-[16px] sm:text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
          />
          <Button type="submit" size="sm" variant={props.options.length ? 'secondary' : 'primary'} busy={busy() === 'send'} disabled={!text().trim() || !!busy()}>
            Send
          </Button>
        </form>
      </Show>
      <Show when={props.canSnooze || props.canWithdraw}>
        <div class="flex flex-wrap items-center gap-1">
          <Show when={props.canSnooze}>
            {small({ children: 'Not now', icon: <CalendarClock class="size-3.5" aria-hidden="true" />, pressed: panel() === 'later', onClick: () => setPanel(panel() === 'later' ? null : 'later') })}
            {small({ children: 'Not mine', icon: <CornerUpLeft class="size-3.5" aria-hidden="true" />, pressed: panel() === 'notmine', onClick: () => setPanel(panel() === 'notmine' ? null : 'notmine') })}
          </Show>
          <Show when={props.canWithdraw}>
            {small({
              children: 'Withdraw',
              icon: <Undo2 class="size-3.5" aria-hidden="true" />,
              onClick: () => void run('withdraw', () => asks.withdraw(props.id), 'withdrawn', 'Question withdrawn'),
            })}
          </Show>
        </div>
      </Show>
      <Show when={panel() === 'later'}>
        <div class="flex flex-wrap items-center gap-2 rounded-xl bg-fill/60 p-2" role="group" aria-label="Not now: hide it until">
          <Button size="sm" busy={busy() === 'later'} onClick={() => void snooze(morning(1))}>
            Tomorrow
          </Button>
          <Button size="sm" disabled={!!busy()} onClick={() => void snooze(nextWeek())}>
            Next week
          </Button>
          <form
            class="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!date()) return;
              const [y, m, d] = date().split('-').map(Number);
              void snooze(new Date(y!, m! - 1, d!, 9, 0, 0, 0));
            }}
          >
            <label for={`${pid()}-date`} class="sr-only">
              Pick a date
            </label>
            <input id={`${pid()}-date`} type="date" class={SMALL_INPUT} value={date()} onInput={(e) => setDate(e.currentTarget.value)} />
            <Button type="submit" size="sm" disabled={!date() || !!busy()}>
              Hide until then
            </Button>
          </form>
        </div>
      </Show>
      <Show when={panel() === 'notmine'}>
        <form
          class="flex flex-wrap items-center gap-2 rounded-xl bg-fill/60 p-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason().trim()) void run('notmine', () => asks.decline(props.id, reason().trim()), 'declined', 'Sent back');
          }}
        >
          <label for={`${pid()}-reason`} class="sr-only">
            Why it isn't yours
          </label>
          <input
            id={`${pid()}-reason`}
            placeholder="Why it isn't yours, and who to ask instead"
            class={cx(SMALL_INPUT, 'min-w-0 flex-1')}
            value={reason()}
            onInput={(e) => setReason(e.currentTarget.value)}
          />
          <Button type="submit" size="sm" busy={busy() === 'notmine'} disabled={!reason().trim()}>
            Send back
          </Button>
        </form>
      </Show>
      <Show when={error()}>
        <ErrorBox error={error()} />
      </Show>
    </div>
  );
}
