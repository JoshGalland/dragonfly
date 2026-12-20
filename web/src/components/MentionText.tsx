// @mentions outside chat (ticket notes): a textarea that completes @names like the chat composer, and Markdown that
// shows @names of known users as chips like chat messages do.
import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on, splitProps, type JSX } from 'solid-js';
import { decorateChatHtml, mentionQuery } from '../lib/chat';
import { renderMarkdown } from '../lib/markdown';
import { store } from '../lib/store';
import { Avatar, TextArea, cx, statusDot } from './ui';

/** Markdown with @username of any known user rendered as a mention chip (the server decides who was notified). */
export function MentionMarkdown(props: { text: string; class?: string }) {
  const html = createMemo(() =>
    decorateChatHtml(renderMarkdown(props.text), {
      mentions: (store.users() ?? []).map((u) => u.username),
      me: store.me()?.username,
      dotClass: (s) => statusDot(s as never),
    }),
  );
  return <div class={cx('md', props.class)} innerHTML={html()} />;
}

/** A TextArea that offers people to mention after @ (arrow keys, Enter or Tab to pick, Escape to dismiss). */
export function MentionTextArea(
  props: Omit<JSX.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onInput'> & { value: string; onValue: (v: string) => void },
) {
  let ta!: HTMLTextAreaElement;
  const listId = createUniqueId();
  const [caret, setCaret] = createSignal(0);
  const [active, setActive] = createSignal(0);
  const [dismissed, setDismissed] = createSignal<number | null>(null);
  const trigger = createMemo(() => {
    const t = mentionQuery(props.value.slice(0, caret()));
    return t && t.start !== dismissed() ? t : null;
  });
  const options = createMemo(() => {
    const t = trigger();
    if (!t) return [];
    const needle = t.query.toLowerCase();
    const me = store.me()?.username;
    return (store.users() ?? [])
      .filter((u) => u.username !== me && (u.username.toLowerCase().startsWith(needle) || u.display_name.toLowerCase().split(/\s+/).some((w) => w.startsWith(needle))))
      .sort((a, b) => a.username.localeCompare(b.username))
      .slice(0, 7);
  });
  createEffect(on(options, () => setActive(0)));
  const open = () => options().length > 0;
  const pick = (username: string) => {
    const t = trigger();
    if (!t) return;
    const before = props.value.slice(0, t.start);
    const after = props.value.slice(caret()).replace(/^\s/, '');
    const insert = `@${username} `;
    props.onValue(before + insert + after);
    const pos = before.length + insert.length;
    queueMicrotask(() => {
      ta.focus();
      ta.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  };
  const sync = () => setCaret(ta.selectionStart ?? props.value.length);
  const [, rest] = splitProps(props, ['value', 'onValue']);
  return (
    <div class="relative">
      <TextArea
        {...rest}
        ref={ta}
        value={props.value}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open()}
        aria-controls={open() ? listId : undefined}
        aria-activedescendant={open() ? `${listId}-${active()}` : undefined}
        onInput={(e) => {
          props.onValue(e.currentTarget.value);
          setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
        }}
        onClick={sync}
        onKeyUp={(e) => {
          if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) sync();
        }}
        onKeyDown={(e) => {
          if (!open()) return;
          const n = options().length;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
          } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
            e.preventDefault();
            pick(options()[active()]!.username);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setDismissed(trigger()!.start);
          }
        }}
      />
      <Show when={open()}>
        <ul
          id={listId}
          role="listbox"
          aria-label="People to mention"
          class="absolute inset-x-0 top-full z-30 mt-1 max-h-72 overflow-y-auto overscroll-contain rounded-2xl bg-raised p-1 shadow-sheet ring-1 ring-line"
        >
          <For each={options()}>
            {(u, i) => (
              <li
                id={`${listId}-${i()}`}
                role="option"
                aria-selected={i() === active()}
                class={cx('flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5', i() === active() ? 'bg-accent-soft' : 'hover:bg-fill')}
                onPointerDown={(e) => {
                  e.preventDefault();
                  pick(u.username);
                }}
                onPointerEnter={() => setActive(i())}
              >
                <Avatar name={u.username} agent={u.kind === 'agent'} />
                <span class="min-w-0 flex-1 truncate text-[14px]">
                  <span class="font-medium text-ink">@{u.username}</span> <span class="text-ink-3">{u.display_name}</span>
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
