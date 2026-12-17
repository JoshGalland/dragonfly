import { For, Show, createMemo, createSignal, createUniqueId, onCleanup, onMount, type JSX } from 'solid-js';
import { CircleAlert, MessageSquareReply, Pencil, RotateCw, SmilePlus } from 'lucide-solid';
import { REACTIONS, MAX_BODY, decorateChatHtml, timeOfDay, withEditedMark, type ChatUser, type MessageEdit } from '../../lib/chat';
import { chatApi } from '../../lib/chat';
import { chat, type ChatMessage } from '../../lib/chatStore';
import { renderMarkdown } from '../../lib/markdown';
import { ago, dateTime, dayLabel, plural } from '../../lib/format';
import { can, canWrite, now, store, toast } from '../../lib/store';
import { AttachmentList } from '../Attachments';
import { Avatar, Button, Sheet, Spinner, cx, statusDot } from '../ui';
import type { Status } from '../../lib/api';

/** The small "Agent" label next to an agent's name. */
export function AgentBadge() {
  return <span class="rounded-full bg-accent-soft px-1.5 py-px text-[10.5px] font-semibold tracking-wide text-accent-text uppercase">Agent</span>;
}

export function DaySeparator(props: { iso: string }) {
  return (
    <div class="relative flex items-center px-4 pt-4 pb-1 lg:px-5" role="separator" aria-label={dayLabel(props.iso)}>
      <div class="h-px flex-1 bg-line" />
      <span class="mx-3 rounded-full bg-surface px-3 py-0.5 text-xs font-medium text-ink-2 ring-1 ring-line">{dayLabel(props.iso)}</span>
      <div class="h-px flex-1 bg-line" />
    </div>
  );
}

export function NewDivider() {
  return (
    <div class="flex items-center gap-2 px-4 py-1 lg:px-5" role="separator" aria-label="New messages">
      <div class="h-px flex-1 bg-accent/50" />
      <span class="text-[11px] font-semibold tracking-wide text-accent-text uppercase">New</span>
    </div>
  );
}

// ------------------------------------------------------------------ reactions

/** A popover of the fixed emoji set. Arrow keys move, Escape closes and returns focus to the trigger. */
export function ReactionPicker(props: { onPick: (emoji: string) => void; onClose: () => void; class?: string; trigger?: HTMLElement }) {
  let ref!: HTMLDivElement;
  onMount(() => {
    (ref.querySelector('button') as HTMLButtonElement | null)?.focus();
    const away = (e: PointerEvent) => {
      if (!ref.contains(e.target as Node) && !props.trigger?.contains(e.target as Node)) props.onClose();
    };
    document.addEventListener('pointerdown', away, true);
    onCleanup(() => document.removeEventListener('pointerdown', away, true));
  });
  const close = () => {
    props.onClose();
    props.trigger?.focus();
  };
  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Add reaction"
      class={cx(
        'absolute z-30 grid w-max grid-cols-5 gap-0.5 rounded-2xl bg-raised p-1.5 shadow-sheet ring-1 ring-line',
        'origin-top-right transition duration-150 ease-out-soft starting:scale-95 starting:opacity-0',
        props.class,
      )}
      onKeyDown={(e) => {
        const items = [...ref.querySelectorAll('button')];
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 5, ArrowUp: -5 }[e.key];
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        } else if (step) {
          e.preventDefault();
          items[(i + step + items.length) % items.length]?.focus();
        }
      }}
    >
      <For each={REACTIONS}>
        {(emoji) => (
          <button
            type="button"
            role="menuitem"
            class="flex size-9 items-center justify-center rounded-xl text-xl transition-transform hover:scale-110 hover:bg-fill focus-visible:bg-fill"
            aria-label={`React with ${emoji}`}
            onClick={() => {
              props.onPick(emoji);
              close();
            }}
          >
            {emoji}
          </button>
        )}
      </For>
    </div>
  );
}

function Reactions(props: { m: ChatMessage }) {
  const [picking, setPicking] = createSignal(false);
  let addBtn!: HTMLButtonElement;
  const who = (users: string[]) => {
    const me = store.me()?.username;
    const names = users.map((u) => (u === me ? 'You' : u));
    return names.length > 6 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', ');
  };
  return (
    <Show when={props.m.reactions.length}>
      <div class="mt-1 flex flex-wrap items-center gap-1">
        <For each={props.m.reactions}>
          {(r) => (
            <button
              type="button"
              disabled={!canAct(props.m)}
              aria-pressed={r.mine}
              title={`${who(r.users)} reacted with ${r.emoji}`}
              aria-label={`${r.emoji} ${r.count}: ${who(r.users)}. ${r.mine ? 'Remove your reaction' : 'Add yours'}`}
              onClick={() => void chat.react(props.m, r.emoji)}
              class={cx(
                'inline-flex h-6 items-center gap-1 rounded-full px-2 text-[13px] ring-1 transition-colors disabled:cursor-default',
                r.mine ? 'bg-accent-soft text-accent-text ring-accent/40' : 'bg-fill text-ink-2 ring-transparent hover:ring-line-strong',
              )}
            >
              <span class="text-[14px] leading-none">{r.emoji}</span>
              <span class="font-medium tabular-nums">{r.count}</span>
            </button>
          )}
        </For>
        <Show when={canAct(props.m)}>
          <div class="relative">
            <button
              ref={addBtn}
              type="button"
              class="inline-flex h-6 items-center rounded-full px-1.5 text-ink-3 hover:bg-fill hover:text-ink"
              aria-label="Add reaction"
              aria-haspopup="menu"
              aria-expanded={picking()}
              onClick={() => setPicking((v) => !v)}
            >
              <SmilePlus class="size-4" aria-hidden="true" />
            </button>
            <Show when={picking()}>
              <ReactionPicker trigger={addBtn} class="top-full left-0 mt-1 origin-top-left" onPick={(e) => void chat.react(props.m, e)} onClose={() => setPicking(false)} />
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}

// ------------------------------------------------------------------ thread link

export function ReplyAvatars(props: { users: ChatUser[] }) {
  return (
    <span class="flex -space-x-1.5">
      <For each={props.users.slice(0, 3)}>
        {(u) => <Avatar name={u.username} agent={u.kind === 'agent'} class="size-5! text-[9px]! ring-2 ring-surface [&_svg]:size-3!" />}
      </For>
    </span>
  );
}

// ------------------------------------------------------------------ message

/** Reacting and editing follow the channel's posting rule (a viewer on a project channel can only read). */
const canAct = (m: ChatMessage) => canWrite() && !m.pending && chat.channel(m.channel)?.can_post !== false;

const iconBtn = 'flex size-8 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-fill hover:text-ink';

export function MessageItem(props: {
  m: ChatMessage;
  head: boolean;
  /** Shown inside the thread pane: no thread link or reply action. */
  inThread?: boolean;
  selected?: boolean;
  /** Tinted, e.g. the root of the open thread. */
  highlight?: boolean;
  onSelect?: () => void;
  onOpenThread?: (id: number, from: HTMLElement) => void;
}) {
  const m = () => props.m;
  const me = () => store.me()?.username;
  const mine = () => m().author.username === me();
  const [editing, setEditing] = createSignal(false);
  const [picking, setPicking] = createSignal(false);
  const [history, setHistory] = createSignal(false);
  let pickBtn!: HTMLButtonElement;
  const html = createMemo(() => {
    const h = decorateChatHtml(renderMarkdown(m().body), { issues: m().issues, issueRefs: m().issue_refs, mentions: m().mentions, me: me(), dotClass: (st) => statusDot(st as Status) });
    return m().edited_at ? withEditedMark(h, `Edited ${dateTime(m().edited_at)}. Show edit history`) : h;
  });
  const writable = () => canAct(m());

  /** Touch has no hover: a tap on the message (not on a link or control) shows its actions. */
  const tap = (e: MouseEvent) => {
    if (!props.onSelect || !window.matchMedia('(hover: none)').matches) return;
    if ((e.target as HTMLElement).closest('a, button, textarea, input, [role="menu"], dialog')) return;
    if (window.getSelection()?.toString()) return;
    props.onSelect();
  };

  return (
    <article
      class={cx(
        'group relative flex gap-3 px-4 transition-colors lg:px-5',
        props.head ? 'pt-2 pb-0.5' : 'py-0.5',
        props.selected ? 'bg-fill/70' : props.highlight ? 'bg-accent-soft/50' : 'hover:bg-fill/45',
        m().kind === 'system' && 'text-ink-2',
        m().pending === 'sending' && 'opacity-60',
      )}
      aria-label={`${m().author.display_name || m().author.username}, ${dateTime(m().created_at)}`}
      data-msg={m().pending ? undefined : m().id}
      data-kind={m().kind ?? 'message'}
      onClick={tap}
    >
      <div class="w-9 shrink-0">
        <Show
          when={props.head}
          fallback={
            <time
              datetime={m().created_at}
              title={dateTime(m().created_at)}
              class="block pt-[3px] text-right text-[10.5px] whitespace-nowrap text-ink-3 tabular-nums opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
            >
              {timeOfDay(m().created_at)}
            </time>
          }
        >
          <Avatar name={m().author.username} agent={m().author.kind === 'agent'} size="md" class="mt-0.5" />
        </Show>
      </div>
      <div class="min-w-0 flex-1">
        <Show when={props.head}>
          <div class="flex flex-wrap items-baseline gap-x-2">
            <span class="text-[15px] font-semibold text-ink">{m().author.display_name || m().author.username}</span>
            <Show when={m().author.kind === 'agent'}>
              <AgentBadge />
            </Show>
            <time datetime={m().created_at} title={dateTime(m().created_at)} class="text-xs text-ink-3 tabular-nums">
              {timeOfDay(m().created_at)}
            </time>
            <Show when={m().kind === 'system'}>
              <span class="rounded-full bg-fill px-1.5 py-px text-[11px] font-medium text-ink-3">Status change</span>
            </Show>
          </div>
        </Show>
        <Show
          when={editing()}
          fallback={<div class="md" innerHTML={html()} onClick={(e) => (e.target as HTMLElement).closest('.edited-mark') && setHistory(true)} />}
        >
          <EditBox m={m()} onDone={() => setEditing(false)} />
        </Show>
        <AttachmentList
          items={m().attachments}
          canHide={(a) => !m().pending && canWrite() && (a.uploader === me() || !!store.me()?.is_admin || can(chat.channel(m().channel)?.project ?? undefined, 'manager'))}
          onHidden={(a) => chat.dropAttachment(m(), a.id)}
        />
        <Show when={m().pending === 'failed'}>
          <p class="mt-1 flex items-center gap-2 text-[13px] text-danger" role="alert">
            <CircleAlert class="size-4" aria-hidden="true" /> Not sent.
            <button type="button" class="inline-flex items-center gap-1 font-medium text-accent-text hover:underline" onClick={() => chat.retry(m())}>
              <RotateCw class="size-3.5" aria-hidden="true" /> Retry
            </button>
          </p>
        </Show>
        <Show when={m().pending === 'sending'}>
          <span class="sr-only">Sending</span>
        </Show>
        <Reactions m={m()} />
        <Show when={!props.inThread && m().reply_count > 0}>
          <button
            type="button"
            class="-ml-1.5 mt-1 inline-flex max-w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left ring-line transition hover:bg-surface hover:ring-1"
            onClick={(e) => props.onOpenThread?.(m().id, e.currentTarget)}
          >
            <ReplyAvatars users={m().reply_users} />
            <span class="text-[13px] font-semibold text-accent-text">{plural(m().reply_count, 'reply', 'replies')}</span>
            <Show when={m().last_reply_at}>
              <span class="truncate text-xs text-ink-3">Last reply {ago(m().last_reply_at, now())}</span>
            </Show>
          </button>
        </Show>
      </div>

      {/* Actions: on hover or keyboard focus (desktop), or after a tap (touch). */}
      <Show when={!editing() && !m().pending}>
        <div
          class={cx(
            'absolute -top-3.5 right-3 z-10 flex items-center rounded-xl bg-raised p-0.5 shadow-card ring-1 ring-line transition-opacity duration-150 lg:right-4',
            props.selected || picking()
              ? 'opacity-100'
              : 'pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100',
          )}
          role="toolbar"
          aria-label="Message actions"
        >
          <Show when={writable()}>
            <For each={['👍', '✅', '👀'] as const}>
              {(emoji) => (
                <button type="button" class={cx(iconBtn, 'text-base')} aria-label={`React with ${emoji}`} title={`React with ${emoji}`} onClick={() => void chat.react(m(), emoji)}>
                  {emoji}
                </button>
              )}
            </For>
            <div class="relative">
              <button
                ref={pickBtn}
                type="button"
                class={iconBtn}
                aria-label="Add reaction"
                title="Add reaction"
                aria-haspopup="menu"
                aria-expanded={picking()}
                onClick={() => setPicking((v) => !v)}
              >
                <SmilePlus class="size-4.5" aria-hidden="true" />
              </button>
              <Show when={picking()}>
                <ReactionPicker trigger={pickBtn} class="top-full right-0 mt-1" onPick={(e) => void chat.react(m(), e)} onClose={() => setPicking(false)} />
              </Show>
            </div>
          </Show>
          <Show when={!props.inThread && !m().parent_id}>
            <button type="button" class={iconBtn} aria-label="Reply in thread" title="Reply in thread" onClick={(e) => props.onOpenThread?.(m().id, e.currentTarget)}>
              <MessageSquareReply class="size-4.5" aria-hidden="true" />
            </button>
          </Show>
          <Show when={mine() && writable() && m().kind !== 'system'}>
            <button type="button" class={iconBtn} aria-label="Edit message" title="Edit" onClick={() => setEditing(true)}>
              <Pencil class="size-4" aria-hidden="true" />
            </button>
          </Show>
        </div>
      </Show>
      <EditHistory open={history()} id={m().id} body={m().body} onClose={() => setHistory(false)} />
    </article>
  );
}

function EditBox(props: { m: ChatMessage; onDone: () => void }) {
  const [text, setText] = createSignal(props.m.body);
  const [busy, setBusy] = createSignal(false);
  let ta!: HTMLTextAreaElement;
  onMount(() => {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  });
  const save = async () => {
    const body = text().trim();
    if ((!body && !props.m.attachments?.length) || body.length > MAX_BODY) return;
    if (body === props.m.body.trim()) return props.onDone();
    setBusy(true);
    try {
      await chat.edit(props.m, body);
      props.onDone();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const id = createUniqueId();
  return (
    <div class="mt-1">
      <label for={id} class="sr-only">
        Edit message
      </label>
      <textarea
        id={id}
        ref={ta}
        value={text()}
        rows={Math.min(10, text().split('\n').length)}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            props.onDone();
          } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            void save();
          }
        }}
        class="field-sizing-content block max-h-64 min-h-10 w-full resize-none rounded-xl bg-surface px-3 py-2 text-[16px] leading-relaxed sm:text-[15px] text-ink ring-2 ring-accent outline-none"
      />
      <div class="mt-1.5 flex items-center gap-2">
        <span class="text-xs text-ink-3">Escape to cancel · Enter to save</span>
        <Button size="sm" class="ml-auto" onClick={props.onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" busy={busy()} disabled={!text().trim() && !props.m.attachments?.length} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </div>
  );
}

function EditHistory(props: { open: boolean; id: number; body: string; onClose: () => void }) {
  const [edits, setEdits] = createSignal<MessageEdit[] | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const load = async () => {
    setErr(null);
    try {
      setEdits(await chatApi.edits(props.id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Show when={props.open}>
      <HistorySheet onOpen={load} onClose={props.onClose}>
        <ol class="flex flex-col gap-3">
          <li class="rounded-2xl bg-accent-soft/50 px-3 py-2.5 ring-1 ring-line">
            <p class="mb-1 text-xs font-medium text-ink-3">Current</p>
            <div class="md" innerHTML={renderMarkdown(props.body)} />
          </li>
          <Show when={edits()} fallback={<Show when={!err()} fallback={<p class="text-sm text-danger">{err()}</p>}><Spinner /></Show>}>
            <For each={[...edits()!].reverse()}>
              {(e) => (
                <li class="rounded-2xl bg-fill/60 px-3 py-2.5 ring-1 ring-line">
                  <p class="mb-1 text-xs text-ink-3">
                    Before an edit by {e.edited_by}, {dateTime(e.edited_at)}
                  </p>
                  <div class="md text-ink-2" innerHTML={renderMarkdown(e.body)} />
                </li>
              )}
            </For>
          </Show>
        </ol>
      </HistorySheet>
    </Show>
  );
}

function HistorySheet(props: { onOpen: () => void; onClose: () => void; children: JSX.Element }) {
  onMount(props.onOpen);
  return (
    <Sheet open onClose={props.onClose} title="Edit history">
      {props.children}
    </Sheet>
  );
}
