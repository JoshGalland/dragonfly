import { Show, createEffect, createSignal, on, onCleanup, onMount } from 'solid-js';
import { ChevronLeft, X } from 'lucide-solid';
import { channelTitle } from '../../lib/chat';
import { chat } from '../../lib/chatStore';
import { plural } from '../../lib/format';
import { store } from '../../lib/store';
import { Button, ErrorBox, Spinner } from '../ui';
import { Composer } from './Composer';
import { MessageItem } from './Message';
import { MessageStream, createStickyScroll } from './Stream';

export function ThreadPane(props: { slug: string; id: number; /** A reply to scroll to and highlight (?msg=). */ jumpTo?: number | null; onClose: () => void }) {
  const t = () => chat.state.threads[String(props.id)];
  const ch = () => chat.channel(props.slug);
  const replies = () => t()?.replies ?? [];
  const sticky = createStickyScroll({});
  let heading!: HTMLHeadingElement;

  // ?msg= may be cleared by the channel pane before this thread has loaded: remember it until it's been shown.
  let jump: number | null = null;
  const [flash, setFlash] = createSignal<number | null>(null);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(flashTimer));
  const showJump = () => {
    const id = jump;
    if (!id || !t()?.loaded) return false;
    jump = null;
    const el = sticky.el()?.querySelector(`[data-msg="${id}"]`);
    if (!el || id === props.id) return false;
    el.scrollIntoView({ block: 'center' });
    sticky.onScroll();
    setFlash(id);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => setFlash(null), 2500);
    return true;
  };
  createEffect(
    on(
      () => props.jumpTo,
      (id) => {
        if (!id) return;
        jump = id;
        queueMicrotask(showJump);
      },
    ),
  );

  onMount(async () => {
    // Keyboard and screen-reader users land in the pane; on desktop the reply box takes focus instead (see Composer autofocus).
    if (!window.matchMedia('(hover: hover)').matches) heading.focus();
    await chat.loadThread(props.id);
    queueMicrotask(() => showJump() || sticky.toBottom());
  });

  createEffect(
    on(
      () => replies()[replies().length - 1]?.id,
      () => {
        const last = replies()[replies().length - 1];
        if (last?.author.username === store.me()?.username) queueMicrotask(() => sticky.toBottom());
      },
      { defer: true },
    ),
  );

  return (
    <div
      class="flex h-full min-h-0 flex-col"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !(e.target as HTMLElement).closest('dialog')) {
          e.preventDefault();
          props.onClose();
        }
      }}
    >
      <header class="flex shrink-0 items-center gap-2 border-b border-line bg-chrome px-2 pt-[env(safe-area-inset-top)] backdrop-blur-xl backdrop-saturate-150 lg:px-4">
        <div class="flex h-14 min-w-0 flex-1 items-center gap-1">
          <button type="button" onClick={props.onClose} class="flex size-10 shrink-0 items-center justify-center rounded-full text-accent-text hover:bg-fill lg:hidden" aria-label="Back to channel">
            <ChevronLeft class="size-6" aria-hidden="true" />
          </button>
          <div class="min-w-0 flex-1 lg:pl-1">
            <h2 ref={heading} tabIndex={-1} class="text-[17px] leading-tight font-semibold outline-none">
              Thread
            </h2>
            <p class="truncate text-[13px] text-ink-3">{ch() ? (ch()!.kind === 'dm' ? channelTitle(ch()!) : `#${ch()!.slug}`) : `#${props.slug}`}</p>
          </div>
        </div>
        <button type="button" onClick={props.onClose} class="hidden size-8 items-center justify-center rounded-full text-ink-3 hover:bg-fill hover:text-ink lg:flex" aria-label="Close thread">
          <X class="size-5" aria-hidden="true" />
        </button>
      </header>

      <div
        ref={sticky.attach}
        onScroll={sticky.onScroll}
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        role="log"
        aria-live={t()?.loaded ? 'polite' : 'off'}
        aria-relevant="additions"
        aria-label="Thread replies"
        tabIndex={0}
      >
        <div class="pt-2 pb-3">
          <Show when={t()?.root} fallback={
            <Show when={t()?.error} fallback={<div class="flex justify-center py-10 text-ink-3"><Spinner /></div>}>
              <div class="p-4">
                <ErrorBox error={new Error(t()!.error!)} action={<Button size="sm" onClick={() => void chat.loadThread(props.id)}>Try again</Button>} />
              </div>
            </Show>
          }>
            {(root) => (
              <>
                <MessageItem m={root()} head inThread />
                <div class="flex items-center gap-3 px-4 py-2 lg:px-5" role="separator">
                  <span class="text-xs font-medium text-ink-3">{root().reply_count || replies().length ? plural(Math.max(root().reply_count, replies().filter((r) => !r.pending).length), 'reply', 'replies') : 'No replies yet'}</span>
                  <div class="h-px flex-1 bg-line" />
                </div>
                <MessageStream messages={replies()} after={root()} inThread highlight={flash()} />
              </>
            )}
          </Show>
        </div>
      </div>

      <Show when={t()?.root}>
        <Composer slug={props.slug} parentId={props.id} placeholder="Reply…" autofocus compact onSent={() => sticky.toBottom()} />
      </Show>
    </div>
  );
}
