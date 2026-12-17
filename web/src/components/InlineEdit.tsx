// Editing an issue's fields where they are shown. Each field saves on its own (PATCH with expected_revision); a
// revision conflict only stops a save when someone else changed the same field, and then theirs is shown next to
// the draft. Rules in lib/inlineEdit.ts.
import { For, Show, createSignal, createUniqueId, onCleanup, type JSX } from 'solid-js';
import { Check, ChevronDown, Pencil, TriangleAlert } from 'lucide-solid';
import { api, enc, ApiError, type IssueDetail } from '../lib/api';
import { afterConflict, beforeSave, editorKey, type FieldValue } from '../lib/inlineEdit';
import { Button, ErrorBox, Input, Segmented, Spinner, TextArea, cx } from './ui';
import { Markdown } from './Markdown';

export interface EditCtx {
  issue: () => IssueDetail;
  /** A save went through: the issue at its new revision. */
  onSaved: (d: IssueDetail) => void;
  /** Read again after a revision conflict: the issue as the server holds it now. */
  onFresh: (d: IssueDetail) => void;
}

export const isRevisionConflict = (e: unknown) => e instanceof ApiError && e.code === 'REVISION_CONFLICT';

/** Fields cleared with null rather than ''. */
const NULLABLE = new Set(['category', 'target_version', 'handler', 'commit_sha', 'branch']);

/** Saving one field: state for the editor, plus save / keep mine / use theirs. */
export function createFieldSave(ctx: EditCtx, field: string, name: string) {
  const read = (i: IssueDetail): string | null => ((i as unknown as Record<string, unknown>)[field] as string | null | undefined) ?? null;
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [conflict, setConflict] = createSignal<{ theirs: string | null; revision: number } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const done = () => {
    setConflict(null);
    setSaved(true);
    clearTimeout(timer);
    timer = setTimeout(() => setSaved(false), 2500);
    return true;
  };
  const key = () => enc(ctx.issue().key);

  const send = async (draft: FieldValue, base: FieldValue, revision: number, tries = 0): Promise<boolean> => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const value = NULLABLE.has(field) && !(draft ?? '').trim() ? null : field === 'summary' || NULLABLE.has(field) ? (draft ?? '').trim() : draft ?? '';
      ctx.onSaved(await api.patch<IssueDetail>(`/issues/${key()}`, { [field]: value, expected_revision: revision }));
      return done();
    } catch (e) {
      if (!isRevisionConflict(e) || tries >= 3) {
        setError(e);
        return false;
      }
      try {
        const fresh = await api.get<IssueDetail>(`/issues/${key()}`);
        ctx.onFresh(fresh);
        const theirs = read(fresh);
        const next = afterConflict(base, theirs, draft);
        if (next === 'done') return done();
        if (next === 'retry') return await send(draft, base, fresh.revision, tries + 1);
        setConflict({ theirs, revision: fresh.revision });
      } catch (e2) {
        setError(e2);
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  return {
    read: () => read(ctx.issue()),
    saving,
    saved,
    error,
    conflict,
    /** Save a draft started from `base`. Resolves true once the field holds the draft. */
    save(draft: FieldValue, base: FieldValue): Promise<boolean> {
      setError(null);
      const i = ctx.issue();
      const cur = read(i);
      const step = beforeSave(base, cur, draft);
      if (step === 'unchanged') return Promise.resolve(done());
      if (step === 'conflict') {
        setConflict({ theirs: cur, revision: i.revision });
        return Promise.resolve(false);
      }
      return send(draft, base, i.revision);
    },
    /** Overwrite their value with the draft, now that it has been seen. */
    keepMine(draft: FieldValue): Promise<boolean> {
      const c = conflict();
      if (!c) return this.save(draft, read(ctx.issue()));
      return send(draft, c.theirs, c.revision);
    },
    reset() {
      setConflict(null);
      setError(null);
    },
    /** What screen readers hear (and the short visible text). */
    status: () => (saving() ? [`Saving ${name}…`, 'Saving…'] : saved() ? [`${name} saved`, 'Saved'] : ['', '']) as [string, string],
  };
}
type FieldSave = ReturnType<typeof createFieldSave>;

/** "Saving…" / "Saved", announced politely. Always rendered so the live region exists before it changes. */
export function SaveState(props: { text: [string, string]; class?: string }) {
  return (
    <span role="status" class={cx('inline-flex items-center gap-1 text-xs text-ink-3', props.class)}>
      <Show when={props.text[1] === 'Saving…'}>
        <Spinner class="size-3" />
      </Show>
      <Show when={props.text[1] === 'Saved'}>
        <Check class="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
      </Show>
      <span aria-hidden="true">{props.text[1]}</span>
      <span class="sr-only">{props.text[0]}</span>
    </span>
  );
}

/** Someone else changed this field: their value next to the draft, and a choice. */
function ConflictPanel(props: { name: string; theirs: JSX.Element; mine: JSX.Element; busy: boolean; onTheirs: () => void; onMine: () => void }) {
  return (
    <div class="rounded-2xl bg-amber-50 px-4 py-3 text-[15px] ring-1 ring-amber-200 dark:bg-amber-400/10 dark:ring-amber-400/30" data-conflict>
      <p role="alert" class="flex gap-2 font-medium">
        <TriangleAlert class="mt-0.5 size-4.5 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden="true" />
        Someone else changed the {props.name} while you were editing
      </p>
      <div class="mt-2 grid gap-2 sm:grid-cols-2">
        <div class="min-w-0 rounded-xl bg-surface px-3 py-2 ring-1 ring-line" aria-label={`Their ${props.name}`} role="group">
          <p class="mb-1 text-xs font-semibold tracking-wide text-ink-3 uppercase">Theirs (saved)</p>
          {props.theirs}
        </div>
        <div class="min-w-0 rounded-xl bg-surface px-3 py-2 ring-1 ring-line" aria-label={`Your ${props.name}`} role="group">
          <p class="mb-1 text-xs font-semibold tracking-wide text-ink-3 uppercase">Yours (not saved)</p>
          {props.mine}
        </div>
      </div>
      <div class="mt-2 flex flex-wrap justify-end gap-2">
        <Button size="sm" onClick={props.onTheirs} disabled={props.busy}>
          Use theirs
        </Button>
        <Button size="sm" variant="primary" onClick={props.onMine} busy={props.busy}>
          Keep mine (save again)
        </Button>
      </div>
    </div>
  );
}

const md = (v: FieldValue) => (v && v.trim() ? <Markdown text={v} /> : <p class="text-[15px] text-ink-3">Empty</p>);
const plain = (v: FieldValue, empty = 'None') => (v && v.trim() ? <p class="text-[15px] break-words">{v}</p> : <p class="text-[15px] text-ink-3">{empty}</p>);

/** The pencil that opens a field's editor: always visible (not on hover only), labelled with the field's name. */
function EditButton(props: { name: string; onClick: () => void; ref?: (el: HTMLButtonElement) => void; text?: boolean; class?: string }) {
  return (
    <button
      ref={props.ref}
      type="button"
      aria-label={`Edit ${props.name}`}
      title={`Edit ${props.name}`}
      onClick={props.onClick}
      class={cx(
        'inline-flex shrink-0 items-center justify-center gap-1 rounded-full font-medium text-accent-text hover:bg-accent-soft',
        props.text ? 'h-8 px-2.5 text-[13px]' : 'size-8',
        props.class,
      )}
    >
      <Pencil class="size-3.5" aria-hidden="true" />
      <Show when={props.text}>Edit</Show>
    </button>
  );
}

/** Focus the field's edit button once the view is back, or `fallback` (by id) when the field's view has gone. */
function refocus(get: () => HTMLElement | undefined, fallback?: string) {
  queueMicrotask(() => {
    const el = get();
    if (el?.isConnected) el.focus();
    else if (fallback) document.getElementById(fallback)?.focus();
  });
}

// ------------------------------------------------------------------ Markdown fields

/** A Markdown section of the issue body (description, steps...): rendered text, or a Write / Preview editor. */
export function InlineMarkdown(props: {
  ctx: EditCtx;
  field: string;
  title: string;
  hint?: string;
  canEdit: boolean;
  editing: boolean;
  setEditing: (on: boolean) => void;
}) {
  const name = props.title.toLowerCase();
  const fs = createFieldSave(props.ctx, props.field, name);
  const hid = createUniqueId();
  const [draft, setDraft] = createSignal('');
  const [mode, setMode] = createSignal<'write' | 'preview'>('write');
  let base: FieldValue = null;
  let editBtn: HTMLButtonElement | undefined;

  const open = () => {
    base = fs.read();
    setDraft(base ?? '');
    setMode('write');
    fs.reset();
    props.setEditing(true);
  };
  // Opened from outside (the "Add" buttons): start from the current value.
  if (props.editing) open();
  const close = () => {
    fs.reset();
    props.setEditing(false);
    refocus(() => editBtn, `add-${props.field}`);
  };
  const save = async () => {
    if (fs.saving()) return;
    if (await fs.save(draft(), base)) close();
  };
  const keepMine = async () => {
    if (await fs.keepMine(draft())) close();
  };
  const onKey = (e: KeyboardEvent) => {
    const k = editorKey(e, true);
    if (!k) return;
    e.preventDefault();
    if (k === 'save') void save();
    else close();
  };

  return (
    <section aria-labelledby={hid} data-field={props.field} class="border-b border-line py-4 last:border-0">
      <div class="mb-1.5 flex min-h-8 items-center gap-2">
        <h3 id={hid} class="text-[13px] font-semibold tracking-wide text-ink-3 uppercase">
          {props.title}
        </h3>
        <SaveState text={fs.status()} />
        <Show when={props.canEdit && !props.editing}>
          <EditButton name={name} onClick={open} ref={(el) => (editBtn = el)} text class="-my-1 ml-auto" />
        </Show>
      </div>
      <Show when={props.editing} fallback={<Markdown text={fs.read() ?? ''} />}>
        <div class="flex flex-col gap-2" onKeyDown={onKey}>
          <div class="flex items-center gap-2">
            <Segmented
              label="Write or preview"
              size="sm"
              options={[
                { value: 'write', label: 'Write' },
                { value: 'preview', label: 'Preview' },
              ]}
              value={mode()}
              onChange={setMode}
            />
            <span class="ml-auto hidden text-xs text-ink-3 sm:inline">Markdown · Ctrl+Enter saves · Esc cancels</span>
          </div>
          <Show
            when={mode() === 'preview'}
            fallback={
              <TextArea
                ref={(el) => queueMicrotask(() => el.focus())}
                aria-label={props.title}
                aria-describedby={props.hint ? `${hid}-hint` : undefined}
                value={draft()}
                onInput={(e) => setDraft(e.currentTarget.value)}
                class="min-h-32"
              />
            }
          >
            <div aria-label={`${props.title} preview`} role="region" class="min-h-32 rounded-xl bg-fill/60 px-3 py-2.5 ring-1 ring-line">
              <Show when={draft().trim()} fallback={<p class="text-[15px] text-ink-3">Nothing to preview.</p>}>
                <Markdown text={draft()} />
              </Show>
            </div>
          </Show>
          <Show when={props.hint}>
            <p id={`${hid}-hint`} class="text-xs text-ink-3">
              {props.hint}
            </p>
          </Show>
          <Show when={fs.conflict()}>
            {(c) => (
              <ConflictPanel
                name={name}
                theirs={md(c().theirs)}
                mine={md(draft())}
                busy={fs.saving()}
                onTheirs={close}
                onMine={() => void keepMine()}
              />
            )}
          </Show>
          <Show when={fs.error()}>
            <ErrorBox error={fs.error()} />
          </Show>
          <div class="flex justify-end gap-2">
            <Button size="sm" onClick={close}>
              Cancel
            </Button>
            <Show when={!fs.conflict()}>
              <Button size="sm" variant="primary" busy={fs.saving()} onClick={() => void save()}>
                Save
              </Button>
            </Show>
          </div>
        </div>
      </Show>
    </section>
  );
}

// ------------------------------------------------------------------ one-line fields

/** A one-line field (summary, commit, branch): its view with a pencil, or an input with Save and Cancel. */
export function InlineLine(props: {
  ctx: EditCtx;
  field: string;
  name: string;
  canEdit: boolean;
  /** The field as shown when not editing. */
  children: JSX.Element;
  /** Classes of the view's wrapper. */
  viewClass?: string;
  inputClass?: string;
  placeholder?: string;
  minLength?: number;
  maxLength?: number;
  mono?: boolean;
  /** A detail row: the pencil keeps the row at its usual height. */
  compact?: boolean;
}) {
  const fs = createFieldSave(props.ctx, props.field, props.name);
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal('');
  let base: FieldValue = null;
  let editBtn: HTMLButtonElement | undefined;
  const open = () => {
    base = fs.read();
    setDraft(base ?? '');
    fs.reset();
    setEditing(true);
  };
  const close = () => {
    fs.reset();
    setEditing(false);
    refocus(() => editBtn);
  };
  const save = async (e?: SubmitEvent) => {
    e?.preventDefault();
    if (fs.saving()) return;
    if (await fs.save(draft(), base)) close();
  };
  const keepMine = async () => {
    if (await fs.keepMine(draft())) close();
  };
  return (
    <Show
      when={editing()}
      fallback={
        <div class={cx('flex items-start gap-2', props.viewClass)}>
          {props.children}
          <SaveState text={fs.status()} class="self-center" />
          <Show when={props.canEdit}>
            <EditButton name={props.name} onClick={open} ref={(el) => (editBtn = el)} class={props.compact ? '-my-1.5 -mr-1.5' : undefined} />
          </Show>
        </div>
      }
    >
      <form onSubmit={(e) => void save(e)} class={cx('flex flex-col gap-2', props.viewClass)}>
        <div class="flex flex-col gap-2 sm:flex-row">
          <Input
            ref={(el) => queueMicrotask(() => el.focus())}
            aria-label={props.name.charAt(0).toUpperCase() + props.name.slice(1)}
            value={draft()}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (editorKey(e, false) !== 'cancel') return;
              e.preventDefault();
              close();
            }}
            placeholder={props.placeholder}
            minLength={props.minLength}
            maxLength={props.maxLength}
            required={!!props.minLength}
            spellcheck={!props.mono}
            class={cx('min-w-0 flex-1', props.mono && 'font-mono', props.inputClass)}
          />
          <div class="flex shrink-0 justify-end gap-2">
            <Button size="sm" class="h-10" onClick={close}>
              Cancel
            </Button>
            <Show when={!fs.conflict()}>
              <Button type="submit" size="sm" variant="primary" class="h-10" busy={fs.saving()}>
                Save
              </Button>
            </Show>
          </div>
        </div>
        <span class="sr-only" role="status">
          {fs.status()[0]}
        </span>
        <Show when={fs.conflict()}>
          {(c) => (
            <ConflictPanel name={props.name} theirs={plain(c().theirs)} mine={plain(draft())} busy={fs.saving()} onTheirs={close} onMine={() => void keepMine()} />
          )}
        </Show>
        <Show when={fs.error()}>
          <ErrorBox error={fs.error()} />
        </Show>
      </form>
    </Show>
  );
}

// ------------------------------------------------------------------ choices

/**
 * A detail row whose value is a native select styled as text (keyboard and phone pickers work as usual); choosing
 * saves. Read-only users get plain text instead.
 */
export function InlineSelectRow(props: {
  ctx: EditCtx;
  field: string;
  label: string;
  options: readonly { value: string; label: string }[];
  canEdit: boolean;
  /** Plain view for read-only users. */
  children: JSX.Element;
}) {
  const name = props.label.toLowerCase();
  const fs = createFieldSave(props.ctx, props.field, name);
  const id = createUniqueId();
  const [pending, setPending] = createSignal<string | null>(null);
  const shown = () => pending() ?? fs.read() ?? '';
  const labelOf = (v: FieldValue) => props.options.find((o) => o.value === (v ?? ''))?.label ?? (v || 'None');
  // The current and chosen values stay listed even when no longer offered (a released version, a former developer).
  const options = () => {
    const list = [...props.options];
    for (const v of [fs.read() ?? '', pending() ?? '']) if (!list.some((o) => o.value === v)) list.push({ value: v, label: v || 'None' });
    return list;
  };
  // The select never disables (that would drop keyboard focus): a choice made while one is saving waits for it, and
  // a choice made while a conflict is shown counts as keeping mine, since theirs is on screen.
  let queued: string | undefined;
  const choose = async (v: string) => {
    setPending(v);
    if (fs.saving()) {
      queued = v;
      return;
    }
    for (let next: string | undefined = v; next !== undefined; next = queued) {
      queued = undefined;
      const ok = fs.conflict() ? await fs.keepMine(next) : await fs.save(next, fs.read());
      if (!ok) return;
    }
    setPending(null);
  };
  const keepMine = async () => {
    if (await fs.keepMine(pending())) setPending(null);
  };
  return (
    <div class="px-4 py-2.5" data-field={props.field}>
      <div class="flex min-h-6 items-center gap-3">
        <Show when={props.canEdit} fallback={<span class="shrink-0 text-[15px] text-ink-2">{props.label}</span>}>
          <label for={id} class="shrink-0 text-[15px] text-ink-2">
            {props.label}
          </label>
        </Show>
        <SaveState text={fs.status()} class="ml-auto" />
        <Show when={props.canEdit} fallback={<span class="min-w-0 text-right text-[15px] break-words text-ink">{props.children}</span>}>
          <span class="relative -my-1.5 -mr-1.5 min-w-0">
            <select
              id={id}
              value={shown()}
              aria-busy={fs.saving() ? 'true' : undefined}
              onChange={(e) => void choose(e.currentTarget.value)}
              class={cx(
                'h-9 max-w-full cursor-pointer appearance-none truncate rounded-lg bg-transparent pr-7 pl-2 text-right text-[16px] text-ink [text-align-last:right] sm:text-[15px]',
                'hover:bg-fill aria-busy:opacity-70',
              )}
            >
              <For each={options()}>
                {(o) => (
                  <option value={o.value} selected={o.value === shown()}>
                    {o.label}
                  </option>
                )}
              </For>
            </select>
            <ChevronDown class="pointer-events-none absolute top-1/2 right-2 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          </span>
        </Show>
      </div>
      <Show when={fs.conflict()}>
        {(c) => (
          <div class="mt-2">
            <ConflictPanel
              name={name}
              theirs={plain(labelOf(c().theirs))}
              mine={plain(labelOf(pending()))}
              busy={fs.saving()}
              onTheirs={() => {
                setPending(null);
                fs.reset();
              }}
              onMine={() => void keepMine()}
            />
          </div>
        )}
      </Show>
      <Show when={fs.error()}>
        <ErrorBox
          error={fs.error()}
          class="mt-2"
          action={
            <Button
              size="sm"
              onClick={() => {
                setPending(null);
                fs.reset();
              }}
            >
              Dismiss
            </Button>
          }
        />
      </Show>
    </div>
  );
}
