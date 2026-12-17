// Chat on the issue page: a "Discuss in chat" button and the messages that mention this issue.
import { For, Show, createResource, createSignal, onCleanup } from 'solid-js';
import { A, useNavigate } from '@solidjs/router';
import { MessagesSquare } from 'lucide-solid';
import { ApiError } from '../lib/api';
import { chatApi, channelTitle, excerpt, messageLink } from '../lib/chat';
import { chat } from '../lib/chatStore';
import { ago, dateTime } from '../lib/format';
import { now, toast } from '../lib/store';
import { Avatar, Button } from './ui';

/** The project's channel (slug = lowercased key when it exists), else #general. */
async function channelFor(project: string): Promise<string> {
  const pick = (list: { slug: string; kind: string; project: string | null }[]) => {
    const mine = list.filter((c) => c.kind === 'channel' && c.project === project);
    return (mine.find((c) => c.slug === project.toLowerCase()) ?? mine[0])?.slug;
  };
  const joined = pick(chat.state.channels);
  if (joined) return joined;
  try {
    return pick(await chatApi.channels({ all: true })) ?? 'general';
  } catch {
    return 'general';
  }
}

export function DiscussInChat(props: { issueKey: string; project: string }) {
  const nav = useNavigate();
  const [busy, setBusy] = createSignal(false);
  const go = async () => {
    setBusy(true);
    try {
      const slug = await channelFor(props.project);
      nav(`/chat/${slug}?compose=${encodeURIComponent(props.issueKey + ' ')}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="sm" busy={busy()} icon={<MessagesSquare class="size-3.5" aria-hidden="true" />} onClick={() => void go()}>
      Discuss in chat
    </Button>
  );
}


export function MentionedInChat(props: { issueKey: string }) {
  const [hidden, setHidden] = createSignal(false);
  const [messages, { refetch }] = createResource(
    () => props.issueKey,
    async (key) => {
      try {
        return (await chatApi.issueMentions(key)).slice(0, 20);
      } catch (e) {
        // An older server without the route: leave the section out.
        if (e instanceof ApiError && e.status === 404) setHidden(true);
        return [];
      }
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = chat.onMessage((m) => {
    if (m.issue_refs.includes(props.issueKey) || m.issues?.some((i) => i.key === props.issueKey)) {
      clearTimeout(timer);
      timer = setTimeout(() => void refetch(), 300);
    }
  });
  onCleanup(() => {
    off();
    clearTimeout(timer);
  });
  const list = () => messages.latest ?? [];
  const where = (slug: string) => {
    const c = chat.channel(slug);
    return c ? (c.kind === 'dm' ? channelTitle(c) : `#${c.slug}`) : `#${slug}`;
  };

  return (
    <Show when={!hidden()}>
      <details class="group rounded-2xl bg-surface shadow-card ring-1 ring-line" open={list().length > 0}>
        <summary class="flex cursor-pointer list-none items-center gap-2 rounded-2xl px-4 py-3 text-[15px] font-medium select-none [&::-webkit-details-marker]:hidden">
          <MessagesSquare class="size-4.5 text-ink-3" aria-hidden="true" />
          Mentioned in chat
          <span class="text-ink-3 tabular-nums">{list().length}</span>
          <span class="ml-auto text-sm font-normal text-accent-text group-open:hidden">Show</span>
          <span class="ml-auto hidden text-sm font-normal text-accent-text group-open:inline">Hide</span>
        </summary>
        <Show
          when={list().length}
          fallback={<p class="border-t border-line px-4 py-3 text-[15px] text-ink-3">{messages.loading ? 'Loading…' : 'No chat messages mention this issue yet.'}</p>}
        >
          <ul class="divide-y divide-line border-t border-line">
            <For each={list()}>
              {(m) => (
                <li>
                  <A href={messageLink(m)} class="flex gap-3 px-4 py-2.5 transition-colors hover:bg-fill/50">
                    <Avatar name={m.author.username} agent={m.author.kind === 'agent'} />
                    <span class="min-w-0 flex-1">
                      <span class="flex items-baseline gap-2 text-[13px]">
                        <span class="truncate font-semibold text-ink">{m.author.display_name || m.author.username}</span>
                        <span class="shrink-0 text-ink-3">
                          in {where(m.channel)}
                          {m.parent_id ? ' (thread)' : ''}
                        </span>
                        <span class="ml-auto shrink-0 text-xs text-ink-3" title={dateTime(m.created_at)}>
                          {ago(m.created_at, now())}
                        </span>
                      </span>
                      <span class="block truncate text-[14px] text-ink-2">{excerpt(m.body, m.attachments)}</span>
                    </span>
                  </A>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </details>
    </Show>
  );
}
