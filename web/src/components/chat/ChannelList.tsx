import { For, Show, createMemo, createSignal, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { AtSign, ChevronLeft, Compass, Hash, MessagesSquare, Plus, Search, WifiOff, X } from 'lucide-solid';
import { channelTitle, sortChannels, type Channel } from '../../lib/chat';
import { chat } from '../../lib/chatStore';
import { canWrite } from '../../lib/store';
import { Avatar, Button, EmptyState, ErrorBox, cx } from '../ui';
import { BrowseChannels, CreateChannel, StartDm } from './Dialogs';
import { MentionsList, SearchResults } from './Results';

/** Count badge: accent for things addressed to you (mentions, DMs), quiet for other unread. */
export function CountBadge(props: { n: number; tone: 'accent' | 'quiet'; label: string }) {
  return (
    <span
      class={cx(
        'inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums',
        props.tone === 'accent' ? 'bg-accent text-on-accent' : 'bg-fill-strong text-ink-2',
      )}
      aria-label={props.label}
    >
      {props.n > 99 ? '99+' : props.n}
    </span>
  );
}

function Section(props: { title: string; action?: JSX.Element; children: JSX.Element }) {
  return (
    <section class="flex flex-col">
      <div class="flex h-8 items-center justify-between pr-1 pl-3">
        <h2 class="text-[12px] font-semibold tracking-wide text-ink-3 uppercase">{props.title}</h2>
        {props.action}
      </div>
      <ul class="flex flex-col gap-px">{props.children}</ul>
    </section>
  );
}

function ChannelLink(props: { c: Channel; current: boolean }) {
  const c = () => props.c;
  const unread = () => c().unread > 0;
  const badge = () => {
    if (c().mentions > 0) return { n: c().mentions, tone: 'accent' as const, label: `${c().mentions} mentions` };
    if (c().kind === 'dm' && unread()) return { n: c().unread, tone: 'accent' as const, label: `${c().unread} unread` };
    if (unread()) return { n: c().unread, tone: 'quiet' as const, label: `${c().unread} unread` };
    return null;
  };
  return (
    <li>
      <A
        href={`/chat/${c().slug}`}
        aria-current={props.current ? 'page' : undefined}
        class={cx(
          'flex h-11 items-center gap-2.5 rounded-[10px] px-3 text-[16px] transition-colors lg:h-8 lg:gap-2 lg:px-2.5 lg:text-[15px]',
          props.current ? 'bg-accent-soft text-accent-text' : unread() ? 'text-ink hover:bg-fill' : 'text-ink-2 hover:bg-fill hover:text-ink',
          (props.current || unread()) && 'font-semibold',
        )}
      >
        <Show
          when={c().kind === 'dm'}
          fallback={<Hash class={cx('size-4.5 shrink-0 lg:size-4', props.current ? 'text-accent-text' : 'text-ink-3')} aria-hidden="true" />}
        >
          <Avatar name={c().dm_users?.[0]?.username ?? c().slug} agent={c().dm_users?.[0]?.kind === 'agent'} class="size-6! text-[10px]! lg:size-5! lg:text-[9px]! [&_svg]:size-3.5!" />
        </Show>
        <span class="min-w-0 flex-1 truncate">{channelTitle(c())}</span>
        <Show when={badge()}>{(b) => <CountBadge n={b().n} tone={b().tone} label={b().label} />}</Show>
      </A>
    </li>
  );
}

export function ChannelList(props: { current?: string; currentMsg?: number | null }) {
  const [query, setQuery] = createSignal('');
  const [mentionsOpen, setMentionsOpen] = createSignal(false);
  const q = () => query().trim();
  const searching = () => q().length >= 2;
  let searchBox!: HTMLInputElement;
  const [sheet, setSheet] = createSignal<'create' | 'dm' | 'browse' | null>(null);
  const channels = createMemo(() => sortChannels(chat.joined().filter((c) => c.kind === 'channel')));
  const dms = createMemo(() => sortChannels(chat.joined().filter((c) => c.kind === 'dm')));
  const plus = (label: string, onClick: () => void) => (
    <Show when={canWrite()}>
      <button type="button" onClick={onClick} class="flex size-7 items-center justify-center rounded-lg text-ink-3 hover:bg-fill hover:text-ink" aria-label={label} title={label}>
        <Plus class="size-4.5" aria-hidden="true" />
      </button>
    </Show>
  );
  const isCurrent = (c: Channel) => props.current?.toLowerCase() === c.slug.toLowerCase();

  return (
    <div class="flex h-full min-h-0 flex-col">
      <header class="shrink-0 px-4 pt-[max(env(safe-area-inset-top),0.75rem)] pb-2 lg:border-b lg:border-line lg:px-3 lg:pt-[env(safe-area-inset-top)] lg:pb-0">
        <div class="flex items-center justify-between gap-2 lg:h-14">
          <h1 class="text-[28px] leading-tight font-bold tracking-tight lg:pl-1 lg:text-[17px] lg:font-semibold lg:tracking-normal">Chat</h1>
          <Show when={canWrite()}>
            <Button size="sm" variant="secondary" onClick={() => setSheet('dm')} icon={<MessagesSquare class="size-3.5" aria-hidden="true" />} class="lg:hidden">
              New message
            </Button>
          </Show>
        </div>
      </header>
      <div class="shrink-0 px-4 pb-1 lg:px-2 lg:pt-2">
        <div class="relative">
          <Search class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          <input
            ref={searchBox}
            type="search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query()) {
                e.preventDefault();
                setQuery('');
              }
            }}
            placeholder="Search messages"
            aria-label="Search messages"
            autocomplete="off"
            enterkeyhint="search"
            class="h-10 w-full appearance-none rounded-full bg-fill pr-9 pl-9 text-[16px] text-ink outline-none placeholder:text-ink-3 focus:bg-surface focus:ring-2 focus:ring-accent lg:h-8 lg:text-[14px] [&::-webkit-search-cancel-button]:hidden"
          />
          <Show when={query()}>
            <button
              type="button"
              onClick={() => {
                setQuery('');
                searchBox.focus();
              }}
              class="absolute top-1/2 right-1 flex size-8 -translate-y-1/2 items-center justify-center rounded-full text-ink-3 hover:text-ink lg:size-7"
              aria-label="Clear search"
            >
              <X class="size-4" aria-hidden="true" />
            </button>
          </Show>
        </div>
      </div>
      <Show when={!chat.live() && chat.state.channelsLoaded}>
        <p class="flex shrink-0 items-center gap-1.5 px-4 pt-2 text-xs text-ink-3 lg:px-4" role="status">
          <WifiOff class="size-3.5" aria-hidden="true" /> Reconnecting. Checking for messages every 10 seconds.
        </p>
      </Show>
      <nav aria-label="Conversations" class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-4 lg:pt-2">
        <Show when={chat.state.channelsError && !chat.state.channelsLoaded}>
          <div class="p-2">
            <ErrorBox error={new Error(chat.state.channelsError!)} action={<Button size="sm" onClick={() => void chat.refreshChannels()}>Try again</Button>} />
          </div>
        </Show>
        <Show when={searching()}>
          <SearchResults q={q()} currentMsg={props.currentMsg} />
        </Show>
        <Show when={!searching() && mentionsOpen()}>
          <div class="flex flex-col pt-1">
            <button
              type="button"
              onClick={() => setMentionsOpen(false)}
              class="mb-1 flex h-11 w-full items-center gap-2.5 rounded-[10px] px-3 text-left text-[16px] text-accent-text transition-colors hover:bg-fill lg:h-8 lg:gap-2 lg:px-2.5 lg:text-[15px]"
            >
              <ChevronLeft class="size-5 shrink-0 lg:size-4" aria-hidden="true" /> All conversations
            </button>
            <MentionsList currentMsg={props.currentMsg} />
          </div>
        </Show>
        <Show
          when={!searching() && !mentionsOpen() && chat.state.channelsLoaded}
          fallback={
            <Show when={!chat.state.channelsError && !searching() && !mentionsOpen()}>
              <div class="flex flex-col gap-2 px-3 pt-4" aria-busy="true" aria-label="Loading">
                {[0, 1, 2, 3, 4].map(() => (
                  <div class="h-4 w-3/4 animate-pulse rounded bg-fill" />
                ))}
              </div>
            </Show>
          }
        >
          <div class="flex flex-col gap-4 pt-1">
            <ul class="-mb-2 flex flex-col">
              <li>
                <button
                  type="button"
                  onClick={() => setMentionsOpen(true)}
                  class={cx(
                    'flex h-11 w-full items-center gap-2.5 rounded-[10px] px-3 text-left text-[16px] transition-colors hover:bg-fill lg:h-8 lg:gap-2 lg:px-2.5 lg:text-[15px]',
                    chat.totals().mentions > 0 ? 'font-semibold text-ink' : 'text-ink-2 hover:text-ink',
                  )}
                >
                  <AtSign class="size-4.5 shrink-0 text-ink-3 lg:size-4" aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate">Mentions</span>
                  <Show when={chat.totals().mentions > 0}>
                    <CountBadge n={chat.totals().mentions} tone="accent" label={`${chat.totals().mentions} unread mentions`} />
                  </Show>
                </button>
              </li>
            </ul>
            <Section title="Channels" action={plus('New channel', () => setSheet('create'))}>
              <For each={channels()}>{(c) => <ChannelLink c={c} current={isCurrent(c)} />}</For>
              <li>
                <button
                  type="button"
                  onClick={() => setSheet('browse')}
                  class="flex h-11 w-full items-center gap-2.5 rounded-[10px] px-3 text-left text-[16px] text-ink-3 transition-colors hover:bg-fill hover:text-ink lg:h-8 lg:gap-2 lg:px-2.5 lg:text-[15px]"
                >
                  <Compass class="size-4.5 shrink-0 lg:size-4" aria-hidden="true" /> Browse channels
                </button>
              </li>
            </Section>
            <Section title="Direct messages" action={plus('New direct message', () => setSheet('dm'))}>
              <For
                each={dms()}
                fallback={
                  <li class="px-3 py-1 text-[14px] text-ink-3">
                    <Show when={canWrite()} fallback="No conversations yet.">
                      <button type="button" class="text-accent-text hover:underline" onClick={() => setSheet('dm')}>
                        Message someone
                      </button>
                    </Show>
                  </li>
                }
              >
                {(c) => <ChannelLink c={c} current={isCurrent(c)} />}
              </For>
            </Section>
            <Show when={!channels().length && !dms().length}>
              <EmptyState icon={<MessagesSquare class="size-7" aria-hidden="true" />} title="No conversations yet" body="Browse channels to join one, or message someone directly." />
            </Show>
          </div>
        </Show>
      </nav>
      <CreateChannel open={sheet() === 'create'} onClose={() => setSheet(null)} />
      <StartDm open={sheet() === 'dm'} onClose={() => setSheet(null)} />
      <BrowseChannels open={sheet() === 'browse'} onClose={() => setSheet(null)} />
    </div>
  );
}
