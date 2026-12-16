import { Show, createEffect, createSignal, onCleanup } from 'solid-js';
import { useNavigate, useParams, useSearchParams } from '@solidjs/router';
import { MessagesSquare } from 'lucide-solid';
import { chat } from '../lib/chatStore';
import { cx, EmptyState } from '../components/ui';
import { ChannelList } from '../components/chat/ChannelList';
import { ChannelPane } from '../components/chat/ChannelPane';
import { LAST_CHANNEL_KEY } from '../lib/chat';
import { ThreadPane } from '../components/chat/ThreadPane';

function media(query: string) {
  const mq = window.matchMedia(query);
  const [matches, setMatches] = createSignal(mq.matches);
  const on = () => setMatches(mq.matches);
  mq.addEventListener('change', on);
  onCleanup(() => mq.removeEventListener('change', on));
  return matches;
}

/**
 * /chat, /chat/:channel and ?thread=<id>. Desktop: channel list, messages and a thread pane side by side, filling the
 * viewport. Phone: one view at a time (list → channel → thread), each with a back button.
 */
export function Chat() {
  const params = useParams<{ channel?: string }>();
  const [search, setSearch] = useSearchParams<{ thread?: string; compose?: string; msg?: string }>();
  const nav = useNavigate();
  const desktop = media('(min-width: 64rem)');
  const slug = () => params.channel?.toLowerCase();
  const idParam = (v: string | undefined) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const threadId = () => idParam(search.thread);
  /** ?msg=<id>: scroll to this message and highlight it (from search, mentions or an issue's "Mentioned in chat"). */
  const msgId = () => idParam(search.msg);
  const jumped = () => setSearch({ msg: undefined }, { replace: true });

  // Desktop /chat opens the last channel (else #general); on a phone /chat is the list.
  createEffect(() => {
    if (slug() || !desktop()) return;
    let last: string | null = null;
    try {
      last = localStorage.getItem(LAST_CHANNEL_KEY);
    } catch {
      // storage disabled
    }
    nav(`/chat/${last || 'general'}`, { replace: true });
  });

  createEffect(() => chat.setActiveSlug(slug() ?? null));
  createEffect(() => chat.setActiveThread(slug() ? threadId() : null));
  onCleanup(() => {
    chat.setActiveSlug(null);
    chat.setActiveThread(null);
  });

  // ?compose= prefills the composer once (ChannelPane reads it on open); drop it so a reload doesn't prefill again.
  createEffect(() => {
    if (search.compose && slug()) queueMicrotask(() => setSearch({ compose: undefined }, { replace: true }));
  });

  let opener: HTMLElement | null = null;
  const openThread = (id: number, from: HTMLElement) => {
    opener = from;
    setSearch({ thread: String(id) });
  };
  const closeThread = () => {
    setSearch({ thread: undefined });
    const el = opener;
    opener = null;
    queueMicrotask(() => el?.isConnected && el.focus());
  };

  return (
    <div class="flex h-[calc(100dvh-3.5rem-env(safe-area-inset-bottom))] overflow-hidden lg:h-dvh">
      <aside
        class={cx(
          'min-h-0 flex-col border-line bg-canvas lg:w-60 lg:shrink-0 lg:border-r xl:w-64',
          !slug() ? 'flex w-full' : threadId() ? 'hidden min-[1400px]:flex' : 'hidden lg:flex',
        )}
        aria-label="Chat channels"
      >
        <ChannelList current={slug()} currentMsg={msgId()} />
      </aside>

      <Show
        when={slug()}
        keyed
        fallback={
          <section class="hidden min-w-0 flex-1 bg-surface lg:flex lg:items-center lg:justify-center">
            <EmptyState icon={<MessagesSquare class="size-7" aria-hidden="true" />} title="Pick a conversation" />
          </section>
        }
      >
        {(s) => (
          <section class={cx('min-h-0 min-w-0 flex-1 flex-col bg-surface', threadId() ? 'hidden lg:flex' : 'flex')} aria-label="Messages">
            <ChannelPane slug={s} threadId={threadId()} compose={search.compose} jumpTo={msgId()} onJumped={jumped} onOpenThread={openThread} />
          </section>
        )}
      </Show>

      <Show when={slug() ? threadId() : null} keyed>
        {(id) => (
          <aside
            class={cx(
              'flex min-h-0 w-full flex-col bg-surface lg:w-[360px] lg:shrink-0 lg:border-l lg:border-line xl:w-[400px]',
              'transition duration-300 ease-out-soft starting:translate-x-8 starting:opacity-0',
            )}
            aria-label="Thread"
          >
            <ThreadPane slug={slug()!} id={id} jumpTo={msgId()} onClose={closeThread} />
          </aside>
        )}
      </Show>
    </div>
  );
}
