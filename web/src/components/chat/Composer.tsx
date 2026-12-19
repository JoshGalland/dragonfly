import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, createUniqueId, on, onCleanup } from 'solid-js';
import { ArrowUp, Lock } from 'lucide-solid';
import { MAX_BODY, issueQuery, mentionQuery, type ChatUser } from '../../lib/chat';
import { api, type Issue, type SearchResult } from '../../lib/api';
import { label } from '../../lib/format';
import { chat } from '../../lib/chatStore';
import { canWrite, store, toast } from '../../lib/store';
import { Avatar, cx, statusDot } from '../ui';
import { AgentBadge } from './Message';
import { createUploads, filesFrom, type Uploads } from '../../lib/attachments';
import { AttachButtons, UploadTray, createDropTarget } from '../Attachments';

/** Unsent text per channel and thread, kept while you move around the app. */
const drafts = new Map<string, string>();
/** Files added but not sent yet, per channel and thread, likewise. */
const pendingFiles = new Map<string, Uploads>();

export function Composer(props: {
  slug: string;
  parentId?: number | null;
  placeholder: string;
  autofocus?: boolean;
  compact?: boolean;
  /** Text to start with (e.g. "YT-12 " from an issue's "Discuss in chat"); it replaces the draft and takes focus. */
  initial?: string;
  onSent?: () => void;
}) {
  const draftKey = () => `${props.slug.toLowerCase()}:${props.parentId ?? ''}`;
  const [text, setText] = createSignal(props.initial || (drafts.get(draftKey()) ?? ''));
  const [caret, setCaret] = createSignal(0);
  const [active, setActive] = createSignal(0);
  const [dismissed, setDismissed] = createSignal<number | null>(null);
  const listId = createUniqueId();
  const hintId = createUniqueId();
  let ta!: HTMLTextAreaElement;

  createEffect(on(draftKey, (k) => setText(drafts.get(k) ?? ''), { defer: true }));
  const uploads = createMemo(() => {
    const k = draftKey();
    let u = pendingFiles.get(k);
    if (!u) pendingFiles.set(k, (u = createUploads()));
    return u;
  });
  const addFiles = (files: File[]) => {
    if (reason()) return;
    const problem = uploads().add(files);
    if (problem) toast(problem, 'error');
  };
  const drop = createDropTarget(addFiles);
  createEffect(() => drafts.set(draftKey(), text()));
  /** Focus the box when it first appears (desktop only: on a phone that would pop the keyboard over the messages). */
  let focusedOnce = false;
  const attach = (el: HTMLTextAreaElement) => {
    ta = el;
    if (focusedOnce) return;
    if (props.initial) {
      // Asked for explicitly, so focus even on a phone, with the caret after the prefilled text.
      focusedOnce = true;
      queueMicrotask(() => {
        if (!el.isConnected) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
        setCaret(el.value.length);
      });
      return;
    }
    if (!props.autofocus || !window.matchMedia('(hover: hover)').matches) return;
    focusedOnce = true;
    queueMicrotask(() => el.isConnected && el.focus());
  };

  const ch = () => chat.channel(props.slug);
  const reason = createMemo(() => {
    const c = ch();
    if (store.me() && !canWrite()) return 'You signed in with a read-only token, so you can read but not post.';
    if (!c) return null;
    if (c.archived) return 'This channel is archived. You can read it, but nobody can post.';
    if (!c.can_post) return c.project ? `Posting here needs the reporter role or higher on ${c.project}.` : "You can't post in this channel.";
    return null;
  });

  // ---- autocomplete: @people, and issues by #text or a project key and dash (YT-, YT-1)
  type Trigger = { kind: 'mention'; query: string; start: number } | NonNullable<ReturnType<typeof issueQuery>>;
  const trigger = createMemo<Trigger | null>(() => {
    const before = text().slice(0, caret());
    const m = mentionQuery(before);
    const t: Trigger | null = m ? { kind: 'mention', ...m } : issueQuery(before, (store.projects() ?? []).map((p) => p.key));
    return t && t.start !== dismissed() ? t : null;
  });
  const people = createMemo(() => {
    const c = ch();
    const seen = new Map<string, ChatUser>();
    for (const u of [...(c?.members ?? []), ...(c?.dm_users ?? [])]) seen.set(u.username, u);
    // A DM is fixed to its participants; elsewhere anyone who can see the channel may be mentioned, and the server checks.
    if (c?.kind !== 'dm') for (const u of store.users() ?? []) if (!seen.has(u.username)) seen.set(u.username, u);
    seen.delete(store.me()?.username ?? '');
    return [...seen.values()];
  });

  // Issue lookups are debounced and keyed by what's typed, so fast typing makes one request.
  const [issueQ, setIssueQ] = createSignal<string | null>(null);
  let issueTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const t = trigger();
    clearTimeout(issueTimer);
    if (!t || t.kind === 'mention') return setIssueQ(null);
    const key = JSON.stringify(t.kind === 'key' ? { kind: 'key', project: t.project, number: t.number } : { kind: 'search', text: t.text, project: ch()?.project ?? null });
    issueTimer = setTimeout(() => setIssueQ(key), 150);
  });
  onCleanup(() => clearTimeout(issueTimer));
  const [issues] = createResource(issueQ, async (key): Promise<Issue[]> => {
    const q = JSON.parse(key) as { kind: 'key'; project: string; number: string } | { kind: 'search'; text: string; project: string | null };
    try {
      if (q.kind === 'key') {
        const prefix = `${q.project}-${q.number}`;
        const r = await api.get<SearchResult>('/issues', { project: q.project, sort: q.number ? 'number' : 'updated', order: 'desc', limit: q.number ? 200 : 8 });
        const num = (k: string) => Number(k.split('-')[1]);
        return r.issues.filter((i) => i.key.startsWith(prefix)).sort((x, y) => num(x.key) - num(y.key)).slice(0, 8);
      }
      const r = await api.get<SearchResult>('/issues', { text: q.text || undefined, project: q.project ?? undefined, sort: 'updated', order: 'desc', limit: 8 });
      return r.issues;
    } catch {
      return [];
    }
  });

  type Opt =
    | { kind: 'user'; insert: string; user: ChatUser }
    | { kind: 'channel'; insert: string }
    | { kind: 'issue'; insert: string; issue: Issue };
  const options = createMemo<Opt[]>(() => {
    const t = trigger();
    if (!t) return [];
    if (t.kind !== 'mention') {
      if (!issueQ()) return [];
      // The lookup is debounced: until it catches up, narrow the last results to what's typed now, so a quick Enter
      // after "YT-5" never picks YT-1 from the list for "YT-".
      const prefix = t.kind === 'key' ? `${t.project}-${t.number}` : null;
      return (issues.latest ?? []).filter((i) => !prefix || i.key.startsWith(prefix)).map((i) => ({ kind: 'issue' as const, insert: i.key, issue: i }));
    }
    const needle = t.query.toLowerCase();
    const out: Opt[] = people()
      .filter((u) => u.username.toLowerCase().startsWith(needle) || u.display_name.toLowerCase().split(/\s+/).some((w) => w.startsWith(needle)))
      .sort((a, b) => a.username.localeCompare(b.username))
      .slice(0, 7)
      .map((u) => ({ kind: 'user' as const, insert: '@' + u.username, user: u }));
    if (ch()?.kind !== 'dm' && 'channel'.startsWith(needle)) out.push({ kind: 'channel', insert: '@channel' });
    return out;
  });
  createEffect(on(options, () => setActive(0)));
  const open = () => options().length > 0;
  const listLabel = () => (trigger()?.kind === 'mention' ? 'People to mention' : 'Tickets to reference');

  const pick = (o: Opt) => {
    const t = trigger();
    if (!t) return;
    const before = text().slice(0, t.start);
    const after = text().slice(caret());
    const insert = `${o.insert} `;
    setText(before + insert + after.replace(/^\s/, ''));
    const pos = before.length + insert.length;
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  };

  const syncCaret = () => setCaret(ta.selectionStart ?? text().length);

  const canSend = () => {
    const u = uploads();
    return (!!text().trim() || u.ready().length > 0) && !over() && !u.busy() && !u.failed();
  };
  const submit = () => {
    const body = text().trim();
    if (!canSend() || reason()) return;
    chat.send(props.slug, body, props.parentId ?? null, uploads().ready());
    uploads().clear();
    setText('');
    setCaret(0);
    props.onSent?.();
    ta.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (open()) {
      const n = options().length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        pick(options()[active()]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(trigger()!.start);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const over = () => text().length > MAX_BODY;
  const lines = () => Math.min(8, text().split('\n').length);

  return (
    <div class="relative shrink-0 border-t border-line bg-surface px-3 pt-2 pb-2.5 lg:px-4 lg:pb-3" {...drop.handlers}>
      <Show when={drop.over() && !reason()}>
        <div class="pointer-events-none absolute inset-1 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-accent-soft/80 text-[14px] font-medium text-accent-text">
          Drop files to attach
        </div>
      </Show>
      <Show
        when={!reason()}
        fallback={
          <p class="flex items-center gap-2 rounded-2xl bg-fill px-4 py-3 text-[14px] text-ink-2">
            <Lock class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
            {reason()}
          </p>
        }
      >
        <div class="relative">
          <Show when={open()}>
            <ul
              id={listId}
              role="listbox"
              aria-label={listLabel()}
              class="absolute inset-x-0 bottom-full z-30 mb-2 max-h-72 overflow-y-auto overscroll-contain rounded-2xl bg-raised p-1 shadow-sheet ring-1 ring-line transition duration-150 ease-out-soft starting:translate-y-1 starting:opacity-0"
            >
              <For each={options()}>
                {(o, i) => (
                  <li
                    id={`${listId}-${i()}`}
                    role="option"
                    aria-selected={i() === active()}
                    class={cx('flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5', i() === active() ? 'bg-accent-soft' : 'hover:bg-fill')}
                    onPointerDown={(e) => {
                      e.preventDefault(); // keep focus in the textarea
                      pick(o);
                    }}
                    onPointerEnter={() => setActive(i())}
                  >
                    <Switch>
                      <Match when={o.kind === 'issue' && o.issue}>
                        {(it) => (
                          <>
                            <span class="flex size-7 shrink-0 items-center justify-center" aria-hidden="true">
                              <span class={cx('size-2 rounded-full', statusDot(it().status))} />
                            </span>
                            <span class="min-w-0 flex-1 truncate text-[14px]">
                              <span class={cx('font-mono text-[13px] font-medium', it().status === 'resolved' || it().status === 'closed' ? 'text-ink-3 line-through' : 'text-ink')}>{it().key}</span>{' '}
                              <span class="text-ink-2">{it().summary}</span>
                            </span>
                            <span class="shrink-0 text-xs text-ink-3">{label(it().status)}</span>
                          </>
                        )}
                      </Match>
                      <Match when={o.kind === 'user' && o.user}>
                        {(u) => (
                          <>
                            <Avatar name={u().username} agent={u().kind === 'agent'} />
                            <span class="min-w-0 flex-1 truncate text-[14px]">
                              <span class="font-medium text-ink">@{u().username}</span> <span class="text-ink-3">{u().display_name}</span>
                            </span>
                            <Show when={u().kind === 'agent'}>
                              <AgentBadge />
                            </Show>
                          </>
                        )}
                      </Match>
                      <Match when={o.kind === 'channel'}>
                        <span class="flex size-7 items-center justify-center rounded-full bg-fill text-[13px] font-semibold text-ink-2">@</span>
                        <span class="min-w-0 flex-1 truncate text-[14px]">
                          <span class="font-medium text-ink">@channel</span> <span class="text-ink-3">Notify everyone in this channel</span>
                        </span>
                      </Match>
                    </Switch>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <UploadTray uploads={uploads()} class="mb-2" />
          <div
            class={cx(
              'flex items-end gap-1 rounded-[22px] bg-fill py-1.5 pr-1.5 pl-1.5 ring-1 ring-transparent transition',
              'focus-within:bg-surface focus-within:ring-2 focus-within:ring-accent',
              over() && 'ring-2 ring-danger! focus-within:ring-danger!',
            )}
          >
            <AttachButtons onFiles={addFiles} class="self-end" />
            <textarea
              ref={attach}
              rows={lines()}
              value={text()}
              placeholder={props.placeholder}
              aria-label={props.placeholder}
              aria-describedby={hintId}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={open()}
              aria-controls={open() ? listId : undefined}
              aria-activedescendant={open() ? `${listId}-${active()}` : undefined}
              enterkeyhint="send"
              onInput={(e) => {
                setText(e.currentTarget.value);
                setDismissed(null);
                syncCaret();
              }}
              onKeyDown={onKeyDown}
              onPaste={(e) => {
                const files = filesFrom(e.clipboardData);
                if (!files.length) return;
                e.preventDefault();
                addFiles(files);
              }}
              onKeyUp={syncCaret}
              onClick={syncCaret}
              onBlur={() => setDismissed(trigger()?.start ?? null)}
              onFocus={() => {
                setDismissed(null);
                syncCaret();
              }}
              class="field-sizing-content block max-h-48 min-h-6 flex-1 resize-none self-center bg-transparent py-1 pl-1 text-[16px] leading-6 sm:text-[15px] text-ink outline-none placeholder:text-ink-3"
            />
            <button
              type="button"
              onClick={submit}
              disabled={!canSend()}
              aria-label="Send"
              class="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent shadow-sm transition hover:bg-accent-hover disabled:bg-fill-strong disabled:text-ink-3 disabled:shadow-none"
            >
              <ArrowUp class="size-4.5" stroke-width={2.4} aria-hidden="true" />
            </button>
          </div>
          <p
            id={hintId}
            // Compact (the thread pane): the hint keeps its height but isn't drawn, so the reply box lines up with the
            // channel's composer beside it; it still describes the box for screen readers.
            class={cx('mt-1 hidden justify-between gap-3 px-2 text-[11px] text-ink-3 sm:flex', props.compact && 'invisible overflow-hidden whitespace-nowrap')}
          >
            <span>
              <kbd class="font-sans">Enter</kbd> to send, <kbd class="font-sans">Shift Enter</kbd> for a new line. Markdown, @mentions and ticket keys work; paste or drop files to attach.
            </span>
            <Show when={text().length > MAX_BODY - 1000}>
              <span class={cx('tabular-nums', over() && 'font-medium text-danger')}>
                {text().length} / {MAX_BODY}
              </span>
            </Show>
          </p>
        </div>
      </Show>
    </div>
  );
}
