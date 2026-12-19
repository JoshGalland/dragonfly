import { Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js';
import { A } from '@solidjs/router';
import { ArrowDown, ChevronLeft, Hash, MessagesSquare, Users } from 'lucide-solid';
import { LAST_CHANNEL_KEY, channelTitle } from '../../lib/chat';
import { chat } from '../../lib/chatStore';
import { canWrite, store, toast } from '../../lib/store';
import { plural } from '../../lib/format';
import { Avatar, Button, EmptyState, ErrorBox, Spinner, cx } from '../ui';
import { Composer } from './Composer';
import { ChannelDetails } from './Dialogs';
import { MessageStream, createStickyScroll } from './Stream';


/** Whether this tab is visible and focused: reading only counts when someone can see it. */
export function createAttention() {
  const check = () => document.visibilityState === 'visible' && document.hasFocus();
  const [seen, setSeen] = createSignal(check());
  const update = () => setSeen(check());
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  document.addEventListener('visibilitychange', update);
  onCleanup(() => {
    window.removeEventListener('focus', update);
    window.removeEventListener('blur', update);
    document.removeEventListener('visibilitychange', update);
  });
  return seen;
}

export function ChannelPane(props: {
  slug: string;
  threadId: number | null;
  /** Prefill for the composer (from ?compose=), read once when the pane opens. */
  compose?: string;
  /** A message to scroll to and highlight (?msg=); onJumped runs once it has been shown (or can't be). */
  jumpTo?: number | null;
  onJumped?: () => void;
  onOpenThread: (id: number, from: HTMLElement) => void;
}) {
  const compose = props.compose;
  const key = props.slug.toLowerCase();
  const s = () => chat.state.chans[key];
  const ch = () => chat.channel(props.slug);
  const me = () => store.me()?.username;
  const msgs = () => s()?.messages ?? [];
  const [ready, setReady] = createSignal(false);
  const [newAfter, setNewAfter] = createSignal<number | null>(null);
  const [unseen, setUnseen] = createSignal(0);
  const [details, setDetails] = createSignal(false);
  const attention = createAttention();
  const sticky = createStickyScroll({
    onTop: () => {
      const st = s();
      if (ready() && st?.hasMoreBefore && !st.loadingOlder) void sticky.keepPosition(() => chat.loadOlder(props.slug));
    },
  });

  onMount(async () => {
    const page = await chat.loadChannel(props.slug);
    if (page) {
      try {
        localStorage.setItem(LAST_CHANNEL_KEY, key);
      } catch {
        // storage disabled: /chat falls back to #general
      }
      const hasUnread = page.messages.some((m) => m.id > page.last_read_id && m.author.username !== me());
      if (hasUnread) setNewAfter(page.last_read_id);
    }
    queueMicrotask(() => {
      const divider = sticky.el()?.querySelector('[data-new-divider]');
      if (divider && sticky.el()) {
        divider.scrollIntoView({ block: 'center' });
        sticky.onScroll();
      } else sticky.toBottom();
      setReady(true);
    });
  });

  // New messages at the end: own ones always scroll into view; others either stick (handled by the scroller) or count toward the pill.
  const last = () => msgs()[msgs().length - 1];
  createEffect(
    on(
      () => last()?.id,
      (id, prevId) => {
        const m = last();
        if (!ready() || !m || id === prevId) return;
        if (m.author.username === me()) {
          queueMicrotask(() => sticky.toBottom());
          return;
        }
        if (prevId != null && !m.pending && m.id > prevId) {
          if (!sticky.isStuck() || !attention()) {
            if (newAfter() == null) setNewAfter(prevId > 0 ? prevId : null);
            if (!sticky.isStuck()) setUnseen((n) => n + 1);
          }
        }
      },
    ),
  );
  createEffect(() => sticky.atBottom() && setUnseen(0));

  // Jump to a message (?msg=): page back until it's loaded, scroll it to the middle and tint it for a moment. A
  // thread reply jumps to its root here; the thread pane scrolls to the reply itself.
  const [flash, setFlash] = createSignal<number | null>(null);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(flashTimer));
  createEffect(
    on([ready, () => props.jumpTo, () => props.threadId] as const, async ([r, id, thread]) => {
      if (!r || !id) return;
      const target = thread ?? id;
      for (let i = 0; i < 40; i++) {
        const st = s();
        if (!st?.loaded || st.messages.some((m) => m.id === target)) break;
        const first = st.messages.find((m) => !m.pending);
        if (!st.hasMoreBefore || (first && first.id < target)) break;
        await sticky.keepPosition(() => chat.loadOlder(props.slug));
      }
      if (props.jumpTo !== id) return; // another jump started meanwhile
      queueMicrotask(() => {
        const el = sticky.el()?.querySelector(`[data-msg="${target}"]`);
        if (el) {
          el.scrollIntoView({ block: 'center' });
          sticky.onScroll();
          setFlash(target);
          clearTimeout(flashTimer);
          flashTimer = setTimeout(() => setFlash(null), 2500);
        }
        props.onJumped?.();
      });
    }),
  );

  // Mark read when the channel is on screen, scrolled to the bottom, and the tab has focus.
  let readTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const c = ch();
    const unread = !!c && c.member && (c.unread > 0 || (c.last_message_id ?? 0) > c.last_read_id);
    clearTimeout(readTimer);
    if (ready() && unread && sticky.atBottom() && attention()) readTimer = setTimeout(() => void chat.markRead(props.slug), 600);
  });
  onCleanup(() => clearTimeout(readTimer));

  const title = createMemo(() => (ch() ? channelTitle(ch()!) : props.slug));
  const join = async () => {
    try {
      await chat.join(props.slug);
      toast(`Joined #${props.slug}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  return (
    <>
      <header class="flex shrink-0 items-center gap-2 border-b border-line bg-chrome px-2 pt-[env(safe-area-inset-top)] backdrop-blur-xl backdrop-saturate-150 lg:px-4">
        <div class="flex h-14 min-w-0 flex-1 items-center gap-2">
          <A href="/chat" class="-mr-1 flex size-10 shrink-0 items-center justify-center rounded-full text-accent-text hover:bg-fill lg:hidden" aria-label="All conversations">
            <ChevronLeft class="size-6" aria-hidden="true" />
          </A>
          <Show
            when={ch()?.kind === 'dm'}
            fallback={
              <span class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill text-ink-2">
                <Hash class="size-4.5" aria-hidden="true" />
              </span>
            }
          >
            <Avatar name={ch()?.dm_users?.[0]?.username ?? props.slug} agent={ch()?.dm_users?.[0]?.kind === 'agent'} />
          </Show>
          <div class="min-w-0 flex-1">
            <h1 class="flex items-center gap-2 truncate text-[17px] leading-tight font-semibold">
              <span class="truncate">{title()}</span>
              <Show when={ch()?.archived}>
                <span class="shrink-0 rounded-full bg-fill px-2 py-0.5 text-[11px] font-medium text-ink-2">Archived</span>
              </Show>
            </h1>
            <Show when={ch()?.topic}>
              <p class="truncate text-[13px] text-ink-3" title={ch()!.topic}>
                {ch()!.topic}
              </p>
            </Show>
          </div>
        </div>
        <Show when={ch()?.project}>
          <A
            href={`/projects/${ch()!.project}`}
            class="hidden h-7 shrink-0 items-center rounded-full bg-fill px-2.5 font-mono text-[12px] font-medium text-ink-2 hover:bg-fill-strong hover:text-ink sm:inline-flex"
            title={`Project ${ch()!.project}`}
          >
            {ch()!.project}
          </A>
        </Show>
        <Show when={ch()}>
          <button
            type="button"
            onClick={() => setDetails(true)}
            class="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-ink-2 hover:bg-fill hover:text-ink"
            aria-label={`Channel details${ch()!.members ? `, ${plural(ch()!.members!.length, 'member')}` : ''}`}
            aria-haspopup="dialog"
          >
            <Users class="size-4" aria-hidden="true" />
            <span class="tabular-nums">{ch()!.members?.length ?? ''}</span>
          </button>
        </Show>
      </header>

      <div class="relative min-h-0 flex-1">
        <div
          ref={sticky.attach}
          onScroll={sticky.onScroll}
          class="h-full overflow-y-auto overscroll-contain"
          role="log"
          aria-live={ready() ? 'polite' : 'off'}
          aria-relevant="additions"
          aria-busy={!ready() || s()?.loadingOlder}
          aria-label={`Messages in ${title()}`}
          tabIndex={0}
        >
          <div class="flex min-h-full flex-col justify-end pb-3">
            <Switch>
              <Match when={s()?.notFound}>
                <EmptyState
                  icon={<Hash class="size-7" aria-hidden="true" />}
                  title="Channel not found"
                  body="It may belong to a project you're not on, or the link is wrong."
                  action={
                    <A href="/chat" class="text-[15px] font-medium text-accent-text hover:underline">
                      Back to Chat
                    </A>
                  }
                />
              </Match>
              <Match when={s()?.error && !s()?.loaded}>
                <div class="p-4">
                  <ErrorBox error={new Error(s()!.error!)} action={<Button size="sm" onClick={() => void chat.loadChannel(props.slug)}>Try again</Button>} />
                </div>
              </Match>
              <Match when={!s()?.loaded}>
                <div class="flex flex-col gap-5 px-5 py-6" aria-label="Loading">
                  {[0, 1, 2, 3].map((i) => (
                    <div class="flex gap-3">
                      <div class="size-9 animate-pulse rounded-full bg-fill" />
                      <div class="flex flex-1 flex-col gap-2 pt-1">
                        <div class="h-3 w-28 animate-pulse rounded bg-fill" />
                        <div class={cx('h-3 animate-pulse rounded bg-fill', i % 2 ? 'w-3/4' : 'w-1/2')} />
                      </div>
                    </div>
                  ))}
                </div>
              </Match>
              <Match when={true}>
                <Show when={s()?.hasMoreBefore}>
                  <div class="flex justify-center py-3 text-ink-3">
                    <Show when={s()?.loadingOlder} fallback={<Button size="sm" variant="plain" onClick={() => void sticky.keepPosition(() => chat.loadOlder(props.slug))}>Load older messages</Button>}>
                      <Spinner class="size-5" />
                    </Show>
                  </div>
                </Show>
                <Show when={!s()?.hasMoreBefore && s()?.loaded}>
                  <div class="px-5 pt-8 pb-2">
                    <span class="mb-3 flex size-12 items-center justify-center rounded-2xl bg-fill text-ink-3">
                      <Show when={ch()?.kind === 'dm'} fallback={<Hash class="size-6" aria-hidden="true" />}>
                        <MessagesSquare class="size-6" aria-hidden="true" />
                      </Show>
                    </span>
                    <p class="text-[20px] font-bold tracking-tight">{ch()?.kind === 'dm' ? `You and ${title()}` : `This is the start of #${ch()?.slug ?? props.slug}`}</p>
                    <p class="mt-1 max-w-lg text-[15px] text-ink-3">
                      {ch()?.topic ||
                        (msgs().length
                          ? 'Everything said here is kept: messages can be edited, never deleted.'
                          : 'No messages yet. Say hello: mention people with @name, and ticket keys like YT-12 become links.')}
                    </p>
                  </div>
                </Show>
                <MessageStream messages={msgs()} newAfter={newAfter()} highlight={flash() ?? props.threadId} onOpenThread={props.onOpenThread} />
              </Match>
            </Switch>
          </div>
        </div>

        <Show when={unseen() > 0 && !sticky.atBottom()}>
          <button
            type="button"
            onClick={() => sticky.toBottom(true)}
            class="absolute bottom-3 left-1/2 z-10 inline-flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full bg-accent px-3.5 text-[13px] font-medium text-on-accent shadow-sheet transition duration-200 ease-out-soft hover:bg-accent-hover starting:translate-y-2 starting:opacity-0"
          >
            <ArrowDown class="size-4" aria-hidden="true" />
            {unseen() === 1 ? 'New message' : `${unseen()} new messages`}
          </button>
        </Show>
      </div>

      <Show when={ch() && !ch()!.member && ch()!.kind === 'channel' && !ch()!.archived && canWrite()}>
        <div class="flex shrink-0 items-center gap-3 border-t border-line bg-fill/50 px-4 py-2.5 text-[14px] text-ink-2">
          <span class="min-w-0 flex-1">You're viewing #{ch()!.slug} without joining. Posting joins you.</span>
          <Button size="sm" variant="primary" onClick={() => void join()}>
            Join
          </Button>
        </div>
      </Show>
      <Show when={!s()?.notFound}>
        <Composer slug={props.slug} initial={compose} placeholder={ch() ? (ch()!.kind === 'dm' ? `Message ${title()}` : `Message #${ch()!.slug}`) : 'Message'} autofocus onSent={() => sticky.toBottom()} />
      </Show>

      <Show when={ch()}>
        <ChannelDetails open={details()} slug={props.slug} onClose={() => setDetails(false)} />
      </Show>
    </>
  );
}
