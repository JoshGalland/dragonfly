import { For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { sameDay, startsGroup } from '../../lib/chat';
import type { ChatMessage } from '../../lib/chatStore';
import { store } from '../../lib/store';
import { DaySeparator, MessageItem, NewDivider } from './Message';

/** Messages with day separators, author grouping and the "New" divider before the first unread message from someone else. */
export function MessageStream(props: {
  messages: ChatMessage[];
  /** Messages after this id (from others) are new; null for no divider. */
  newAfter?: number | null;
  inThread?: boolean;
  /** A message to tint, e.g. the root of the open thread. */
  highlight?: number | null;
  /** The message shown just above the list (a thread's root), for day separators and grouping. */
  after?: ChatMessage | null;
  onOpenThread?: (id: number, from: HTMLElement) => void;
}) {
  const [selected, setSelected] = createSignal<number | null>(null);
  const me = () => store.me()?.username;
  const firstNew = createMemo(() => {
    const a = props.newAfter;
    if (a == null) return null;
    return props.messages.find((m) => !m.pending && m.id > a && m.author.username !== me())?.id ?? null;
  });
  return (
    <For each={props.messages}>
      {(m, i) => {
        const prev = () => (i() > 0 ? props.messages[i() - 1] : (props.after ?? undefined));
        const newDay = () => !prev() || !sameDay(prev()!.created_at, m.created_at);
        const isNew = () => firstNew() === m.id;
        return (
          <>
            <Show when={newDay()}>
              <DaySeparator iso={m.created_at} />
            </Show>
            <Show when={isNew()}>
              <div data-new-divider>
                <NewDivider />
              </div>
            </Show>
            <MessageItem
              m={m}
              head={newDay() || isNew() || startsGroup(prev(), m) || (i() === 0 && !!props.after)}
              inThread={props.inThread}
              selected={selected() === m.id}
              highlight={props.highlight === m.id}
              onSelect={() => setSelected((s) => (s === m.id ? null : m.id))}
              onOpenThread={props.onOpenThread}
            />
          </>
        );
      }}
    </For>
  );
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Chat-style scrolling: remembers whether you're at the bottom, keeps you there as content or the pane resizes,
 * and calls onTop when you near the top (for loading older messages).
 */
export function createStickyScroll(opts: { onTop?: () => void }) {
  let el: HTMLElement | undefined;
  let stick = true;
  const [atBottom, setAtBottom] = createSignal(true);
  const measure = () => {
    if (!el) return;
    const b = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    stick = b;
    setAtBottom(b);
    if (el.scrollTop < 400) opts.onTop?.();
  };
  const toBottom = (smooth = false) => {
    if (!el) return;
    stick = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
  };
  let ro: ResizeObserver | undefined;
  const attach = (node: HTMLElement) => {
    el = node;
    ro = new ResizeObserver(() => {
      if (stick && el) el.scrollTop = el.scrollHeight;
    });
    ro.observe(node);
    if (node.firstElementChild) ro.observe(node.firstElementChild);
  };
  onMount(() => {
    if (el?.firstElementChild && ro) ro.observe(el.firstElementChild);
  });
  onCleanup(() => ro?.disconnect());
  /** Run a prepend (older messages) without the view jumping. */
  const keepPosition = async (fn: () => Promise<unknown>) => {
    if (!el) return fn();
    const fromBottom = el.scrollHeight - el.scrollTop;
    await fn();
    el.scrollTop = el.scrollHeight - fromBottom;
  };
  return { attach, onScroll: measure, atBottom, toBottom, keepPosition, isStuck: () => stick, el: () => el };
}
