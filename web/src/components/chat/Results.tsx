// Message lists in the chat sidebar: search results and my mentions. Each item links to the message (?msg=), which
// the channel (or thread) scrolls to and highlights. Opening either list marks nothing read.
import { For, Show, createEffect, createResource, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { AtSign, Search } from 'lucide-solid';
import { aroundMatch, channelTitle, chatApi, excerpt, mentionsMe, messageLink, type Message } from '../../lib/chat';
import { chat } from '../../lib/chatStore';
import { ago, dateTime } from '../../lib/format';
import { now, store } from '../../lib/store';
import { Avatar, Button, ErrorBox, Spinner, cx } from '../ui';
import { safe } from '../../lib/resource';

const where = (m: Message) => {
  const c = chat.channel(m.channel);
  const place = c ? (c.kind === 'dm' ? channelTitle(c) : `#${c.slug}`) : `#${m.channel}`;
  return m.parent_id ? `${place} · thread` : place;
};

function Hit(props: { m: Message & { unread?: boolean }; q?: string; current?: boolean }) {
  const text = () => excerpt(props.m.body, props.m.attachments);
  const parts = () => aroundMatch(text(), props.q ?? '');
  return (
    <li>
      <A
        href={messageLink(props.m)}
        class={cx('flex gap-2.5 rounded-[10px] px-3 py-2 transition-colors hover:bg-fill lg:px-2.5', props.current && 'bg-fill')}
        aria-label={`${props.m.author.display_name || props.m.author.username} in ${where(props.m)}, ${dateTime(props.m.created_at)}${props.m.unread ? ', unread' : ''}: ${text()}`}
      >
        <Avatar name={props.m.author.username} agent={props.m.author.kind === 'agent'} class="mt-0.5" />
        <span class="min-w-0 flex-1">
          <span class="flex items-baseline gap-2">
            <span class={cx('min-w-0 flex-1 truncate text-[14px] text-ink', props.m.unread ? 'font-semibold' : 'font-medium')}>
              {props.m.author.display_name || props.m.author.username}
            </span>
            <span class="shrink-0 text-xs text-ink-3 tabular-nums" title={dateTime(props.m.created_at)}>
              {ago(props.m.created_at, now())}
            </span>
          </span>
          <span class="mt-0.5 line-clamp-2 text-[14px] leading-snug break-words text-ink-2">
            {parts()[0]}
            <Show when={parts()[1]}>
              <mark class="rounded-sm bg-accent-soft px-px text-accent-text">{parts()[1]}</mark>
            </Show>
            {parts()[2]}
          </span>
          <span class="mt-0.5 flex items-center gap-1.5 text-xs text-ink-3">
            <Show when={props.m.unread}>
              <span class="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            </Show>
            <span class="truncate">{where(props.m)}</span>
          </span>
        </span>
      </A>
    </li>
  );
}

function Panel(props: { title: JSX.Element; loading: boolean; error: unknown; onRetry: () => void; empty: JSX.Element; children: JSX.Element; count: number }) {
  return (
    <section class="flex flex-col" aria-busy={props.loading}>
      <h2 class="flex h-8 items-center pl-3 text-[12px] font-semibold tracking-wide text-ink-3 uppercase">{props.title}</h2>
      <Show when={props.error}>
        <div class="p-2">
          <ErrorBox error={props.error} action={<Button size="sm" onClick={props.onRetry}>Try again</Button>} />
        </div>
      </Show>
      <Show when={!props.error}>
        <Show when={props.count || !props.loading} fallback={<div class="flex justify-center py-8 text-ink-3"><Spinner /></div>}>
          <Show when={props.count} fallback={<div class="px-3 py-6 text-center text-[14px] text-ink-3">{props.empty}</div>}>
            <ul class="flex flex-col gap-px">{props.children}</ul>
          </Show>
        </Show>
      </Show>
    </section>
  );
}

/** Search results for `q` (already trimmed, at least 2 characters), debounced. */
export function SearchResults(props: { q: string; currentMsg?: number | null }) {
  const [term, setTerm] = createSignal(props.q);
  createEffect(() => {
    const q = props.q;
    const t = setTimeout(() => setTerm(q), 250);
    onCleanup(() => clearTimeout(t));
  });
  const [hits, { refetch }] = createResource(term, (q) => chatApi.search(q, undefined, 40));
  const list = () => (hits.error ? [] : (hits.latest ?? []));
  return (
    <Panel
      title={
        <span class="flex items-center gap-1.5">
          <Search class="size-3.5" aria-hidden="true" /> Results
        </span>
      }
      loading={hits.loading || term() !== props.q}
      error={hits.error}
      onRetry={() => void refetch()}
      count={list().length}
      empty={<>No messages match “{props.q}”.</>}
    >
      <For each={list()}>{(m) => <Hit m={m} q={term()} current={props.currentMsg === m.id} />}</For>
    </Panel>
  );
}

/** Messages that mention me (unread first), live: a new mention refetches. */
export function MentionsList(props: { currentMsg?: number | null }) {
  const [inboxRes, { refetch }] = createResource(() => chatApi.inbox(50));
  const inbox = safe(inboxRes);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = chat.onMessage((m) => {
    if (!mentionsMe(m, store.me()?.username) && !inbox.latest?.mentions.some((x) => x.id === m.id)) return;
    clearTimeout(timer);
    timer = setTimeout(() => void refetch(), 300);
  });
  onCleanup(() => {
    off();
    clearTimeout(timer);
  });
  // Reading a channel clears the unread marks here too.
  createEffect(
    on(
      () => chat.totals().mentions,
      () => {
        clearTimeout(timer);
        timer = setTimeout(() => void refetch(), 300);
      },
      { defer: true },
    ),
  );
  const list = () => (inbox.error ? [] : (inbox.latest?.mentions ?? []));
  return (
    <Panel
      title={
        <span class="flex items-center gap-1.5">
          <AtSign class="size-3.5" aria-hidden="true" /> Mentions
        </span>
      }
      loading={inbox.loading}
      error={inbox.error}
      onRetry={() => void refetch()}
      count={list().length}
      empty="Nobody has mentioned you yet. When someone writes @you, it shows up here."
    >
      <For each={list()}>{(m) => <Hit m={m} current={props.currentMsg === m.id} />}</For>
    </Panel>
  );
}
