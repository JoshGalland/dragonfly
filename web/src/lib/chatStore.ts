// Chat state for the whole app: channels with unread counts, loaded messages and threads, and the live stream.
// The stream runs while signed in (so the nav badge updates on any page); events are applied idempotently.
import { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup } from 'solid-js';
import { createStore, produce, reconcile } from 'solid-js/store';
import { ApiError } from './api';
import { currentToken, handleUnauthorized, signedIn } from './auth';
import { chatApi, insertionIndex, mentionsMe, type Channel, type Message } from './chat';
import type { Attachment } from './attachments';
import { SseParser } from './sse';
import { store as appStore, toast } from './store';

export interface ChatMessage extends Message {
  /** Set while an optimistic message is unsent: "sending", or "failed" (offer a retry). */
  pending?: 'sending' | 'failed';
  /** The Idempotency-Key of an optimistic message, reused on retry so it is never posted twice. */
  client_key?: string;
}
/** Whether a confirmed message is the server's copy of an optimistic one: same text and the same files. */
function sameContent(a: Pick<Message, 'body' | 'attachments'>, b: Pick<Message, 'body' | 'attachments'>) {
  const ids = (m: Pick<Message, 'attachments'>) => (m.attachments ?? []).map((x) => x.id).sort().join(',');
  return a.body.trim() === b.body.trim() && ids(a) === ids(b);
}

export interface ChanState {
  messages: ChatMessage[];
  hasMoreBefore: boolean;
  loaded: boolean;
  loadingOlder: boolean;
  error: string | null;
  notFound: boolean;
}
export interface ThreadState {
  root: ChatMessage | null;
  replies: ChatMessage[];
  loaded: boolean;
  error: string | null;
}

interface State {
  channels: Channel[];
  channelsLoaded: boolean;
  channelsError: string | null;
  /** Channels opened by slug, with members (GET /chat/channels/:slug), including ones I haven't joined. */
  details: Record<string, Channel>;
  chans: Record<string, ChanState>;
  threads: Record<string, ThreadState>;
}

const POLL_MS = 10_000;
const MIN_BACKOFF = 1_000;
const MAX_BACKOFF = 30_000;
const STALL_MS = 50_000; // the server pings every 20 s; silence this long means the connection is dead

const initial = (): State => ({ channels: [], channelsLoaded: false, channelsError: null, details: {}, chans: {}, threads: {} });

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const chat = createRoot(() => {
  const [state, setState] = createStore<State>(initial());
  const [live, setLive] = createSignal(false);
  const [activeSlug, setActiveSlug] = createSignal<string | null>(null);
  const [activeThread, setActiveThread] = createSignal<number | null>(null);
  const me = () => appStore.me()?.username;

  // ------------------------------------------------------------ lookups

  const channel = (slug: string | null | undefined): Channel | undefined => {
    if (!slug) return undefined;
    const lower = slug.toLowerCase();
    return state.channels.find((c) => c.slug.toLowerCase() === lower) ?? state.details[lower];
  };
  const joined = createMemo(() => state.channels.filter((c) => c.member && !c.archived));
  const totals = createMemo(() => {
    let unread = 0;
    let mentions = 0;
    let dms = 0;
    for (const c of joined()) {
      unread += c.unread;
      mentions += c.mentions;
      if (c.kind === 'dm') dms += c.unread;
    }
    return { unread, mentions, dms };
  });

  // ------------------------------------------------------------ channels

  const upsertChannel = (c: Channel) => {
    const key = c.slug.toLowerCase();
    batch(() => {
      const i = state.channels.findIndex((x) => x.id === c.id);
      // A channel list refresh carries no members: keep the ones fetched with the channel's details.
      if (i >= 0) setState('channels', i, (old) => ({ ...old, ...c, members: c.members ?? old.members ?? state.details[key]?.members }));
      // Copies: a store keeps the object it's given, so one object in both lists would be one node, and the channel
      // list's reconcile (which carries no members) would strip the details' members too.
      else if (c.member) setState('channels', state.channels.length, { ...c });
      if (state.details[key] || c.members) setState('details', key, (old) => ({ ...(old ?? {}), ...c, members: c.members ?? old?.members }));
    });
  };

  const patchChannel = (slug: string, fn: (c: Channel) => Partial<Channel>) => {
    const lower = slug.toLowerCase();
    const i = state.channels.findIndex((x) => x.slug.toLowerCase() === lower);
    batch(() => {
      if (i >= 0) setState('channels', i, (c) => ({ ...c, ...fn(c) }));
      if (state.details[lower]) setState('details', lower, (c) => ({ ...c, ...fn(c) }));
    });
  };

  let channelsInFlight: Promise<void> | null = null;
  const refreshChannels = () =>
    (channelsInFlight ??= chatApi
      .channels()
      .then((list) => {
        batch(() => {
          setState('channels', reconcile(list, { key: 'id', merge: true }));
          setState('channelsLoaded', true);
          setState('channelsError', null);
          for (const c of list) if (state.details[c.slug.toLowerCase()]) upsertChannel(c);
        });
      })
      .catch((e) => {
        setState('channelsError', errText(e));
      })
      .finally(() => (channelsInFlight = null)));

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshChannelsSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refreshChannels(), 400);
  };

  const loadDetail = async (slug: string) => {
    try {
      const c = await chatApi.channel(slug);
      setState('details', c.slug.toLowerCase(), { ...c });
      upsertChannel(c);
      return c;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) {
        setState('chans', slug.toLowerCase(), (s) => ({ ...(s ?? emptyChan()), notFound: true, loaded: true }));
      }
      return null;
    }
  };

  // ------------------------------------------------------------ messages

  const emptyChan = (): ChanState => ({ messages: [], hasMoreBefore: false, loaded: false, loadingOlder: false, error: null, notFound: false });

  type ListRef = { kind: 'chan'; slug: string } | { kind: 'thread'; root: number };
  const listOf = (ref: ListRef): ChatMessage[] | undefined =>
    ref.kind === 'chan' ? state.chans[ref.slug]?.messages : state.threads[String(ref.root)]?.replies;
  const setList = (ref: ListRef, fn: (l: ChatMessage[]) => void) => {
    if (ref.kind === 'chan') setState('chans', ref.slug, 'messages', produce(fn));
    else setState('threads', String(ref.root), 'replies', produce(fn));
  };
  const refFor = (m: Pick<Message, 'channel' | 'parent_id'>): ListRef =>
    m.parent_id ? { kind: 'thread', root: m.parent_id } : { kind: 'chan', slug: m.channel.toLowerCase() };

  /** Put a confirmed message into its list: update it if present, replace my matching optimistic copy, else insert by id. */
  const upsertInto = (ref: ListRef, m: Message, insertIfMissing: boolean) => {
    const list = listOf(ref);
    if (!list) return;
    const i = list.findIndex((x) => x.id === m.id);
    if (i >= 0) {
      if (ref.kind === 'chan') setState('chans', ref.slug, 'messages', i, reconcile(m as ChatMessage));
      else setState('threads', String(ref.root), 'replies', i, reconcile(m as ChatMessage));
      return;
    }
    if (!insertIfMissing) return;
    if (m.author.username === me()) {
      const p = list.findIndex((x) => x.pending && sameContent(x, m));
      if (p >= 0) {
        replacePending(ref, p, m);
        return;
      }
    }
    // Older than everything loaded while more exists before: it belongs to a page we haven't fetched.
    if (ref.kind === 'chan' && state.chans[ref.slug]?.hasMoreBefore && list.length && !list[0]!.pending && m.id < list[0]!.id) return;
    setList(ref, (l) => void l.splice(insertionIndex(l, m.id), 0, m));
  };

  const replacePending = (ref: ListRef, index: number, m: Message) => {
    const list = listOf(ref)!;
    const prev = list.slice(0, index).filter((x) => !x.pending);
    const outOfOrder = prev.length > 0 && prev[prev.length - 1]!.id > m.id;
    if (outOfOrder) {
      setList(ref, (l) => {
        l.splice(index, 1);
        l.splice(insertionIndex(l, m.id), 0, m);
      });
    } else if (ref.kind === 'chan') setState('chans', ref.slug, 'messages', index, reconcile(m as ChatMessage));
    else setState('threads', String(ref.root), 'replies', index, reconcile(m as ChatMessage));
  };

  /** Apply a message from the server (stream, poll or a response). `isNew` bumps unread counts. */
  const applyMessage = (m: Message, isNew: boolean) => {
    batch(() => {
      const ref = refFor(m);
      upsertInto(ref, m, true);
      const t = state.threads[String(m.id)];
      if (t?.root) setState('threads', String(m.id), 'root', reconcile(m as ChatMessage));
      if (!isNew) return;
      const c = channel(m.channel);
      if (!c) {
        refreshChannelsSoon(); // a new DM or channel I was just added to
        return;
      }
      const mine = m.author.username === me();
      patchChannel(m.channel, (x) => ({
        last_message_at: m.created_at,
        last_message_id: Math.max(x.last_message_id ?? 0, m.id),
        // System messages (issue status changes) never count as unread, and don't move my read marker.
        ...(m.kind === 'system'
          ? {}
          : mine
          ? { last_read_id: Math.max(x.last_read_id, m.id), unread: 0, mentions: 0 }
          : x.member && m.id > x.last_read_id
            ? { unread: x.unread + 1, mentions: x.mentions + (mentionsMe(m, me()) ? 1 : 0) }
            : {}),
      }));
    });
  };

  const applyUpdated = (m: Message) => {
    batch(() => {
      upsertInto(refFor(m), m, false);
      if (state.threads[String(m.id)]?.root) setState('threads', String(m.id), 'root', reconcile(m as ChatMessage));
    });
  };

  const applyPage = (slug: string, messages: Message[], hasMoreBefore: boolean) => {
    const key = slug.toLowerCase();
    const cur = state.chans[key];
    const pending = cur?.messages.filter((x) => x.pending) ?? [];
    const newest = cur?.messages.filter((x) => !x.pending).at(-1)?.id ?? 0;
    const oldestFetched = messages[0]?.id ?? Infinity;
    // A gap between what we have and the newest page (or nothing loaded yet): start over from this page.
    if (!cur?.loaded || (hasMoreBefore && oldestFetched > newest)) {
      setState('chans', key, { ...emptyChan(), messages: [...messages, ...pending.filter((p) => !messages.some((x) => x.author.username === me() && sameContent(x, p)))], hasMoreBefore, loaded: true });
      return;
    }
    batch(() => {
      for (const m of messages) upsertInto({ kind: 'chan', slug: key }, m, true);
    });
  };

  const loadChannel = async (slug: string) => {
    const key = slug.toLowerCase();
    if (!state.chans[key]) setState('chans', key, emptyChan());
    void loadDetail(slug);
    try {
      const page = await chatApi.messages(slug, { limit: 50 });
      applyPage(slug, page.messages, page.has_more_before);
      setState('chans', key, 'error', null);
      return page;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setState('chans', key, { notFound: true, loaded: true });
      else setState('chans', key, 'error', errText(e));
      return null;
    }
  };

  const loadOlder = async (slug: string) => {
    const key = slug.toLowerCase();
    const s = state.chans[key];
    if (!s || !s.hasMoreBefore || s.loadingOlder) return;
    const first = s.messages.find((x) => !x.pending);
    if (!first) return;
    setState('chans', key, 'loadingOlder', true);
    try {
      const page = await chatApi.messages(slug, { before: first.id, limit: 50 });
      batch(() => {
        const have = new Set(state.chans[key]!.messages.map((x) => x.id));
        const older = page.messages.filter((m) => !have.has(m.id));
        setState('chans', key, 'messages', (l) => [...older, ...l]);
        setState('chans', key, 'hasMoreBefore', page.has_more_before);
      });
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setState('chans', key, 'loadingOlder', false);
    }
  };

  /** After a reconnect or on a poll: fetch the newest page and merge (catches new messages, edits and reactions). */
  const catchUp = async (slug: string) => {
    const s = state.chans[slug.toLowerCase()];
    if (!s?.loaded || s.notFound) return;
    try {
      const page = await chatApi.messages(slug, { limit: 50 });
      applyPage(slug, page.messages, page.has_more_before);
    } catch {
      // the next poll or reconnect tries again
    }
  };

  // ------------------------------------------------------------ threads

  const loadThread = async (id: number) => {
    const key = String(id);
    if (!state.threads[key]) setState('threads', key, { root: null, replies: [], loaded: false, error: null });
    try {
      const t = await chatApi.thread(id);
      const pending = state.threads[key]?.replies.filter((x) => x.pending) ?? [];
      setState('threads', key, {
        root: t.root,
        replies: [...t.replies, ...pending.filter((p) => !t.replies.some((r) => r.author.username === me() && sameContent(r, p)))],
        loaded: true,
        error: null,
      });
    } catch (e) {
      setState('threads', key, { loaded: true, error: errText(e) });
    }
  };

  // ------------------------------------------------------------ writes

  const send = (slug: string, body: string, parentId: number | null = null, attachments: Attachment[] = []) => {
    const user = appStore.me();
    if (!user) return;
    const key = crypto.randomUUID();
    const temp: ChatMessage = {
      id: -Date.now() - Math.random(),
      channel: channel(slug)?.slug ?? slug,
      author: { username: user.username, display_name: user.display_name, kind: user.kind },
      body,
      parent_id: parentId,
      reply_count: 0,
      last_reply_at: null,
      reply_users: [],
      reactions: [],
      mentions: [],
      issue_refs: [],
      attachments,
      edited_at: null,
      created_at: new Date().toISOString(),
      pending: 'sending',
      client_key: key,
    };
    const ref: ListRef = parentId ? { kind: 'thread', root: parentId } : { kind: 'chan', slug: slug.toLowerCase() };
    if (!listOf(ref)) {
      if (ref.kind === 'chan') setState('chans', ref.slug, { ...emptyChan(), loaded: true });
      else setState('threads', String(ref.root), { root: null, replies: [], loaded: false, error: null });
    }
    setList(ref, (l) => void l.push(temp));
    void deliver(slug, ref, key);
  };

  const deliver = async (slug: string, ref: ListRef, key: string) => {
    const find = () => listOf(ref)?.findIndex((x) => x.client_key === key) ?? -1;
    const i0 = find();
    if (i0 < 0) return;
    const draft = listOf(ref)![i0]!;
    const setPending = (p: ChatMessage['pending']) => {
      const i = find();
      if (i < 0) return;
      if (ref.kind === 'chan') setState('chans', ref.slug, 'messages', i, 'pending', p);
      else setState('threads', String(ref.root), 'replies', i, 'pending', p);
    };
    setPending('sending');
    try {
      const m = await chatApi.post(slug, draft.body, draft.parent_id, key, (draft.attachments ?? []).map((a) => a.id));
      batch(() => {
        const i = find();
        const exists = listOf(ref)?.some((x) => x.id === m.id);
        if (exists) {
          if (i >= 0) setList(ref, (l) => void l.splice(i, 1));
        } else if (i >= 0) replacePending(ref, i, m);
        patchChannel(m.channel, (x) => ({
          member: true,
          last_message_at: m.created_at,
          last_message_id: Math.max(x.last_message_id ?? 0, m.id),
          last_read_id: Math.max(x.last_read_id, m.id),
        }));
        if (!channel(m.channel)?.member || !state.channels.some((c) => c.slug === m.channel)) refreshChannelsSoon(); // posting auto-joins
      });
    } catch (e) {
      setPending('failed');
      toast(e instanceof ApiError && e.status ? e.message : "Message not sent. Check your connection and retry.", 'error');
    }
  };

  const retry = (m: ChatMessage) => {
    if (!m.client_key) return;
    void deliver(m.channel, refFor(m), m.client_key);
  };

  /** A file was removed from a message: drop it now (the live stream confirms it). */
  const dropAttachment = (m: ChatMessage, id: string) => applyUpdated({ ...m, attachments: (m.attachments ?? []).filter((a) => a.id !== id) });

  const edit = async (m: ChatMessage, body: string) => {
    const m2 = await chatApi.edit(m.id, body);
    applyUpdated(m2);
    return m2;
  };

  const react = async (m: ChatMessage, emoji: string) => {
    const user = me();
    if (!user || m.pending) return;
    const had = m.reactions.find((r) => r.emoji === emoji)?.mine ?? false;
    const optimistic: Message = {
      ...m,
      reactions: (() => {
        const rs = m.reactions.map((r) => ({ ...r, users: [...r.users] }));
        const r = rs.find((x) => x.emoji === emoji);
        if (had && r) {
          r.count -= 1;
          r.mine = false;
          r.users = r.users.filter((u) => u !== user);
          return rs.filter((x) => x.count > 0);
        }
        if (r) {
          r.count += 1;
          r.mine = true;
          r.users.push(user);
          return rs;
        }
        return [...rs, { emoji, count: 1, users: [user], mine: true }];
      })(),
    };
    const before: Message = { ...m, reactions: m.reactions.map((r) => ({ ...r, users: [...r.users] })) };
    applyUpdated(optimistic);
    try {
      applyUpdated(await chatApi.react(m.id, emoji, !had));
    } catch (e) {
      applyUpdated(before);
      toast(errText(e), 'error');
    }
  };

  const readInFlight = new Set<string>();
  const markRead = async (slug: string) => {
    const c = channel(slug);
    if (!c || !c.member) return;
    const s = state.chans[slug.toLowerCase()];
    const loadedMax = s?.messages.reduce((a, x) => (x.pending ? a : Math.max(a, x.id)), 0) ?? 0;
    const target = Math.max(c.last_message_id ?? 0, loadedMax);
    if (target <= c.last_read_id && c.unread === 0) return;
    if (readInFlight.has(c.slug)) return;
    readInFlight.add(c.slug);
    try {
      const r = await chatApi.read(c.slug, Math.max(target, c.last_read_id));
      patchChannel(c.slug, (x) => ({
        last_read_id: Math.max(x.last_read_id, r.last_read_id),
        unread: r.unread,
        mentions: r.unread === 0 ? 0 : x.mentions,
      }));
    } catch {
      // harmless: the badge stays until the next try
    } finally {
      readInFlight.delete(c.slug);
    }
  };

  const createChannel = async (b: { slug: string; name?: string; topic?: string; project?: string }) => {
    const c = await chatApi.createChannel(b);
    upsertChannel(c);
    return c;
  };
  const startDm = async (usernames: string[]) => {
    const c = await chatApi.dm(usernames);
    upsertChannel(c);
    return c;
  };
  const join = async (slug: string) => {
    const c = await chatApi.join(slug);
    upsertChannel(c);
    void refreshChannels();
    return c;
  };
  const leave = async (slug: string) => {
    const c = await chatApi.leave(slug);
    batch(() => {
      upsertChannel(c);
      setState('channels', (l) => l.filter((x) => x.id !== c.id));
    });
    return c;
  };
  const updateChannel = async (slug: string, b: { name?: string; topic?: string; archived?: boolean }) => {
    const c = await chatApi.updateChannel(slug, b);
    upsertChannel(c);
    if (b.archived !== undefined) void refreshChannels();
    return c;
  };

  // ------------------------------------------------------------ live stream

  let abort: AbortController | null = null;
  let running = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | null = null;

  const poll = async () => {
    if (document.visibilityState !== 'visible') return;
    await refreshChannels();
    const slug = activeSlug();
    if (slug) await catchUp(slug);
    const t = activeThread();
    if (t && state.threads[String(t)]?.loaded) await loadThread(t);
  };
  const startPolling = () => {
    if (pollTimer) return;
    pollTimer = setInterval(() => void poll(), POLL_MS);
  };
  const stopPolling = () => {
    clearInterval(pollTimer);
    pollTimer = undefined;
  };

  /** Everything we hold may be stale after the stream was down: refetch it. */
  const resync = () => {
    void refreshChannels();
    for (const slug of Object.keys(state.chans)) if (state.chans[slug]?.loaded) void catchUp(slug);
    for (const id of Object.keys(state.threads)) if (state.threads[id]?.loaded) void loadThread(Number(id));
  };

  const onEvent = (name: string, data: string) => {
    let d: any;
    try {
      d = JSON.parse(data);
    } catch {
      return;
    }
    switch (name) {
      case 'ready':
        setLive(true);
        stopPolling();
        backoff = MIN_BACKOFF;
        resync();
        break;
      case 'message':
        if (d?.message) {
          applyMessage(d.message, true);
          for (const fn of listeners) fn(d.message);
        }
        break;
      case 'message_updated':
        if (d?.message) {
          applyUpdated(d.message);
          for (const fn of listeners) fn(d.message);
        }
        break;
      case 'channel':
        if (d?.channel) {
          const c: Channel = d.channel;
          if (!c.member || c.archived) {
            batch(() => {
              upsertChannel(c);
              if (!c.member) setState('channels', (l) => l.filter((x) => x.id !== c.id));
            });
          } else upsertChannel(c);
        }
        break;
      case 'read':
        if (d?.channel != null) {
          const slug = typeof d.channel === 'string' ? d.channel : d.channel.slug;
          const c = channel(slug);
          if (!c) break;
          const id = Number(d.last_read_id) || 0;
          if (id >= (c.last_message_id ?? 0)) patchChannel(slug, (x) => ({ last_read_id: Math.max(x.last_read_id, id), unread: 0, mentions: 0 }));
          else {
            patchChannel(slug, (x) => ({ last_read_id: Math.max(x.last_read_id, id) }));
            refreshChannelsSoon(); // counts for a partial read come from the server
          }
        }
        break;
    }
  };

  let backoff = MIN_BACKOFF;

  /** Live messages (new or updated) for pages outside Chat, e.g. an issue's "Mentioned in chat". Returns an unsubscribe. */
  const listeners = new Set<(m: Message) => void>();
  const onMessage = (fn: (m: Message) => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };

  const connectOnce = async (ctrl: AbortController) => {
    const token = await currentToken();
    if (!token || ctrl.signal.aborted) return;
    const res = await fetch('/api/v1/chat/stream', {
      headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      if (!(await handleUnauthorized())) running = false;
      return;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`stream ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser((e) => onEvent(e.event, e.data));
    let stall: ReturnType<typeof setTimeout> | undefined;
    const kick = () => {
      clearTimeout(stall);
      stall = setTimeout(() => ctrl.abort(), STALL_MS);
    };
    kick();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        kick();
        parser.push(decoder.decode(value, { stream: true }));
      }
    } finally {
      clearTimeout(stall);
      parser.end();
    }
  };

  const runStream = async () => {
    while (running) {
      const ctrl = new AbortController();
      abort = ctrl;
      try {
        await connectOnce(ctrl);
      } catch {
        // network error, server restart, stall: fall through to the backoff
      }
      if (!running) break;
      setLive(false);
      startPolling();
      void poll();
      const wait = Math.min(backoff, MAX_BACKOFF) * (0.8 + Math.random() * 0.4);
      backoff = Math.min(backoff * 2, MAX_BACKOFF);
      await new Promise<void>((r) => {
        wake = r;
        retryTimer = setTimeout(r, wait);
      });
      wake = null;
    }
  };

  /** Coming back online or to the tab: reconnect now instead of waiting out the backoff. */
  const nudge = () => {
    if (!running || live()) return;
    clearTimeout(retryTimer);
    backoff = MIN_BACKOFF;
    wake?.();
  };

  const start = () => {
    if (running) return;
    running = true;
    void refreshChannels();
    void runStream();
    window.addEventListener('online', nudge);
    document.addEventListener('visibilitychange', nudge);
  };
  const stop = () => {
    running = false;
    abort?.abort();
    abort = null;
    clearTimeout(retryTimer);
    clearTimeout(refreshTimer);
    wake?.();
    stopPolling();
    setLive(false);
    window.removeEventListener('online', nudge);
    document.removeEventListener('visibilitychange', nudge);
    setState(reconcile(initial()));
  };

  createEffect(
    on(signedIn, (inside) => {
      if (inside) start();
      else stop();
    }),
  );
  onCleanup(stop);

  return {
    state,
    live,
    joined,
    totals,
    channel,
    activeSlug,
    setActiveSlug,
    activeThread,
    setActiveThread,
    refreshChannels,
    loadChannel,
    loadDetail,
    loadOlder,
    loadThread,
    send,
    retry,
    edit,
    dropAttachment,
    react,
    markRead,
    createChannel,
    startDm,
    join,
    leave,
    updateChannel,
    onMessage,
  };
});
