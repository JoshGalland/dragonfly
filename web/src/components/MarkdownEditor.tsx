// A Markdown field with Write and Preview, as the ticket page's editors have: the same renderer (sanitised Markdown)
// shows the preview, so it looks the way it will once saved.
import { Show, createSignal } from 'solid-js';
import { Markdown } from './Markdown';
import { Segmented, TextArea, cx } from './ui';

export function MarkdownEditor(props: { id: string; label: string; value: string; onInput: (v: string) => void; placeholder?: string; class?: string }) {
  const [mode, setMode] = createSignal<'write' | 'preview'>('write');
  return (
    <div class="flex flex-col gap-2">
      <div class="flex items-center gap-2">
        <label for={props.id} class="text-[13px] font-medium text-ink-2">
          {props.label}
        </label>
        <Segmented
          class="ml-auto"
          label="Write or preview"
          size="sm"
          options={[
            { value: 'write', label: 'Write' },
            { value: 'preview', label: 'Preview' },
          ]}
          value={mode()}
          onChange={setMode}
        />
      </div>
      <Show
        when={mode() === 'preview'}
        fallback={
          <TextArea id={props.id} value={props.value} onInput={(e) => props.onInput(e.currentTarget.value)} placeholder={props.placeholder} class={cx('min-h-72 font-mono text-[14px]', props.class)} />
        }
      >
        <div aria-label={`${props.label} preview`} role="region" class={cx('min-h-72 rounded-xl bg-fill/60 px-3 py-2.5 ring-1 ring-line', props.class)}>
          <Show when={props.value.trim()} fallback={<p class="text-[15px] text-ink-3">Nothing to preview.</p>}>
            <Markdown text={props.value} />
          </Show>
        </div>
      </Show>
      <p class="text-xs text-ink-3">Markdown: headings, lists, links, code. Links to tickets (/issues/YT-12) work.</p>
    </div>
  );
}
