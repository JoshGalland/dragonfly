// Self-maintained knowledge (DF-56): what the Brain and Skills pages share. A comparison of two revisions, the history of
// an entry or a skill (each revision with who, why and which ticket; compare any two; revert to any), the switch between
// direct edits and review, a tag field that suggests the tags in use, and the log of changes.
import { For, Show, createEffect, createMemo, createResource, createSignal, on, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { ArrowRight, Bot, GitCompareArrows, History, Undo2, User } from 'lucide-solid';
import { ApiError } from '../../lib/api';
import { CHANGE_TYPES, CHANGED_LABEL, changedText, knowledge, pickTag, tagSuggestions, type ChangeType, type ItemKind, type KnowledgeChange, type KnowledgeEdits, type RevisionDiff } from '../../lib/knowledge';
import { spaceLabel } from '../../lib/brain';
import { ago, dateTime, plural } from '../../lib/format';
import { now, store, toast } from '../../lib/store';
import { safe } from '../../lib/resource';
import { visible } from '../../lib/invisible';
import { DiffFile } from '../git/GitBits';
import { Button, EmptyState, ErrorBox, Field, Group, Input, Segmented, SelectChip, Sheet, Skeleton, cx } from '../ui';

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));

const show = (field: string, v: unknown): string => {
  if (Array.isArray(v)) return v.length ? v.join(', ') : field === 'audience' ? 'everyone' : 'none';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  return v === null || v === undefined || v === '' ? 'none' : visible(String(v));
};

/** What differs between two revisions: short fields as before and after, the text and each file as a diff. */
export function RevisionDiffView(props: { diff: RevisionDiff }) {
  const file = (path: string, d: { patch: string; additions: number; deletions: number }, status = 'modified') => (
    <DiffFile file={{ path, previous_path: null, status, additions: d.additions, deletions: d.deletions, patch: d.patch, sha: null } as any} />
  );
  return (
    <div class="flex flex-col gap-3" data-testid="revision-diff">
      <Show when={props.diff.changed.length} fallback={<p class="text-sm text-ink-3">These two revisions read the same.</p>}>
        <Show when={Object.keys(props.diff.fields).length}>
          <dl class="flex flex-col gap-1.5 rounded-xl bg-fill/60 px-3 py-2.5 text-sm">
            <For each={Object.entries(props.diff.fields)}>
              {([k, v]) => (
                <div class="flex flex-wrap items-baseline gap-x-2">
                  <dt class="text-ink-3 first-letter:uppercase">{CHANGED_LABEL[k] ?? k}</dt>
                  <dd class="min-w-0 break-words">
                    <Show when={v.from !== null}>
                      <span class="text-ink-2 line-through decoration-ink-3">{show(k, v.from)}</span>
                      <span aria-label="becomes" class="mx-1.5 text-ink-3">
                        →
                      </span>
                    </Show>
                    <span class="font-medium">{show(k, v.to)}</span>
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
        {/* keyed: the diff is drawn from the value once, so another comparison must draw it again */}
        <Show when={props.diff.body} keyed>
          {(b) => file('Text', b)}
        </Show>
        <For each={props.diff.files}>{(f) => file(f.path, f, f.status)}</For>
      </Show>
    </div>
  );
}

/** Loads and shows one comparison. from 0: the first revision, against nothing. */
export function Compare(props: { kind: ItemKind; id: number; from: number; to: number }) {
  const [res] = createResource(
    () => `${props.kind}:${props.id}:${props.from}:${props.to}`,
    () => knowledge.compare(props.kind, props.id, props.from, props.to),
  );
  const cmp = safe(res);
  return (
    <Show when={cmp()} fallback={<p class="text-sm text-ink-3">{cmp.error ? errText(cmp.error) : 'Loading…'}</p>}>
      <RevisionDiffView diff={cmp()!} />
    </Show>
  );
}

/** A lesson that was replaced, and the one in its place, as they read on the ticket. */
function LessonPair(props: { change: KnowledgeChange }) {
  const [res] = createResource(() => props.change.issue, (k) => knowledge.lessonsOn(k));
  const notes = safe(res);
  const restored = () => props.change.action === 'restored';
  const Text = (p: { label: string; id: number }) => {
    const n = () => notes()?.find((x) => x.id === p.id);
    return (
      <div class="rounded-xl bg-fill/60 px-3 py-2.5 text-sm" data-lesson={p.id}>
        <p class="text-ink-3">
          {p.label}, by {n()?.author}
        </p>
        <p class="mt-1 break-words whitespace-pre-wrap">{visible(n()?.body ?? '')}</p>
        <Show when={n()?.read_when}>
          <p class="mt-1 text-ink-3">Read when: {visible(n()!.read_when!)}</p>
        </Show>
      </div>
    );
  };
  return (
    <Show when={notes()} fallback={<p class="text-sm text-ink-3">{notes.error ? errText(notes.error) : 'Loading…'}</p>}>
      <div class="flex flex-col gap-2">
        <Text label={restored() ? 'Brought back' : 'Before'} id={props.change.id} />
        <Text label={restored() ? 'No longer given' : 'In its place'} id={props.change.note!.by} />
      </div>
    </Show>
  );
}

/** Asks why, then brings an earlier revision back as a new one (or a lesson that another replaced). */
export function RevertSheet(props: { target: { kind: ItemKind | 'lesson'; id: number; title: string; revision: number; current: number; lesson?: KnowledgeChange } | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  createEffect(on(() => props.target, () => (setReason(''), setError(null))));
  const go = async (e: Event) => {
    e.preventDefault();
    const t = props.target!;
    setBusy(true);
    setError(null);
    try {
      if (t.kind === 'lesson') {
        await knowledge.restoreLesson(t.id, reason().trim());
        toast('Brought back: agents are given it again, and not the lesson that replaced it');
        props.onDone();
        return props.onClose();
      }
      const r = await knowledge.revert(t.kind, t.id, t.revision, reason().trim(), t.current);
      toast(r.applied === false ? 'Saved as a proposal: a reviewer decides whether it goes back' : `Back to revision ${t.revision}, saved as revision ${r.revision}`);
      props.onDone();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={!!props.target}
      onClose={props.onClose}
      wide
      title={props.target?.lesson ? 'Bring back the lesson' : props.target ? `Revert to revision ${props.target.revision}` : 'Revert'}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form="revert-form" variant="primary" busy={busy()}>
            Revert
          </Button>
        </>
      }
    >
      <Show when={props.target}>
        {(t) => (
          <form id="revert-form" class="flex flex-col gap-4" onSubmit={go}>
            <p class="text-[15px] text-ink-2">
              {t().lesson
                ? `Agents are given the earlier lesson on ${t().lesson!.issue} again, and no longer the one that replaced it. Nothing is lost: both stay on the ticket.`
                : `“${t().title}” goes back to how it read at revision ${t().revision}, as a new revision. Nothing is lost: revision ${t().current} stays in the history.`}
            </p>
            <Show when={error()}>
              <ErrorBox error={error()} />
            </Show>
            <Field label="Why" id="rv-reason" hint={t().lesson ? 'Whoever wrote the lesson that goes is told' : 'Kept with the new revision, so whoever made the change can see it'}>
              <Input id="rv-reason" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} maxLength={1000} autocomplete="off" />
            </Field>
            {t().lesson ? <LessonPair change={t().lesson!} /> : <Compare kind={t().kind as ItemKind} id={t().id} from={t().current} to={t().revision} />}
          </form>
        )}
      </Show>
    </Sheet>
  );
}

export interface HistoryRevision {
  revision: number;
  edited_by: string;
  edited_at: string;
  reason: string;
  issue: string | null;
  reverted_from: number | null;
  archived: boolean;
  reviewed?: boolean;
  /** Anything more to say on the summary line. */
  extra?: JSX.Element;
}

/**
 * The history of an entry or a skill. Each revision opens to what it changed; Compare puts any two side by side; Revert
 * brings one back. compareFrom starts a comparison against the current revision (the last reviewed one, for instance).
 */
export function RevisionHistory(props: {
  kind: ItemKind;
  id: number;
  title: string;
  current: number;
  revisions: HistoryRevision[] | undefined;
  open: boolean;
  onToggle: () => void;
  created: JSX.Element;
  canRevert: boolean;
  compareFrom?: number | null;
  onReverted: () => void;
}) {
  const [from, setFrom] = createSignal<number | null>(null);
  const [to, setTo] = createSignal<number | null>(null);
  const [target, setTarget] = createSignal<{ kind: ItemKind; id: number; title: string; revision: number; current: number } | null>(null);
  createEffect(on(() => props.compareFrom, (r) => r && (setFrom(r), setTo(props.current))));
  const opts = () => (props.revisions ?? []).map((r) => ({ value: String(r.revision), label: `Revision ${r.revision}${r.reviewed ? ' (reviewed)' : ''}` }));
  const start = () => (setFrom(Math.max(1, props.current - 1)), setTo(props.current));
  return (
    <>
      <Group
        title="History"
        action={
          <span class="flex items-center gap-1">
            <Show when={props.open && props.current > 1 && from() === null}>
              <Button size="sm" variant="plain" icon={<GitCompareArrows class="size-4" aria-hidden="true" />} onClick={start}>
                Compare
              </Button>
            </Show>
            <Button size="sm" variant="plain" icon={<History class="size-4" aria-hidden="true" />} onClick={props.onToggle}>
              {props.open ? 'Hide' : `Show ${plural(props.current, 'revision')}`}
            </Button>
          </span>
        }
      >
        <Show when={props.open} fallback={<p class="px-4 py-3 text-sm text-ink-3">{props.created}</p>}>
          <Show when={props.revisions} fallback={<p class="px-4 py-3 text-sm text-ink-3">Loading…</p>}>
            <Show when={from() !== null && to() !== null}>
              <div class="flex flex-col gap-3 px-4 py-3" data-testid="compare">
                <div class="flex flex-wrap items-center gap-2">
                  <SelectChip label="From revision" value={String(from())} options={opts()} onChange={(v) => setFrom(Number(v))} />
                  <ArrowRight class="size-4 text-ink-3" aria-hidden="true" />
                  <SelectChip label="To revision" value={String(to())} options={opts()} onChange={(v) => setTo(Number(v))} />
                  <Button size="sm" variant="plain" class="ml-auto" onClick={() => (setFrom(null), setTo(null))}>
                    Close
                  </Button>
                </div>
                <Compare kind={props.kind} id={props.id} from={from()!} to={to()!} />
              </div>
            </Show>
            <For each={props.revisions}>
              {(r) => {
                const [seen, setSeen] = createSignal(false);
                return (
                  <details class="px-4 py-2.5" data-revision={r.revision} onToggle={(e) => e.currentTarget.open && setSeen(true)}>
                    <summary class={cx('cursor-pointer text-[15px]', r.archived && 'text-ink-3')}>
                      Revision {r.revision} · {r.edited_by} · {dateTime(r.edited_at)}
                      {r.reviewed ? ' · reviewed' : ''}
                      {r.archived ? ' · archived' : ''}
                      {r.reverted_from ? ` · back to revision ${r.reverted_from}` : ''}
                      {r.extra}
                      <Show when={r.reason || r.issue}>
                        <span class="block pl-4 text-sm text-ink-2">
                          {r.reason}
                          <Show when={r.issue}>
                            {' '}
                            <A href={`/issues/${r.issue}`} class="font-mono text-accent-text hover:underline">
                              {r.issue}
                            </A>
                          </Show>
                        </span>
                      </Show>
                    </summary>
                    <Show when={seen()}>
                      <div class="mt-3 flex flex-col gap-3">
                        <Compare kind={props.kind} id={props.id} from={r.revision - 1} to={r.revision} />
                        <Show when={props.canRevert && r.revision !== props.current}>
                          <div class="flex justify-end">
                            <Button
                              size="sm"
                              icon={<Undo2 class="size-4" aria-hidden="true" />}
                              onClick={() => setTarget({ kind: props.kind, id: props.id, title: props.title, revision: r.revision, current: props.current })}
                            >
                              Revert to this
                            </Button>
                          </div>
                        </Show>
                      </div>
                    </Show>
                  </details>
                );
              }}
            </For>
          </Show>
        </Show>
      </Group>
      <RevertSheet
        target={target()}
        onClose={() => setTarget(null)}
        onDone={() => {
          setFrom(null);
          setTo(null);
          props.onReverted();
        }}
      />
    </>
  );
}

/** Who changes a space's skills and entries: at once (direct), or through managers and review. A person sets it. */
export function EditsSetting(props: { space: string; value: KnowledgeEdits; canSet: boolean; onChange: (v: KnowledgeEdits) => void }) {
  const [busy, setBusy] = createSignal(false);
  const company = () => props.space === 'company';
  const set = async (v: KnowledgeEdits) => {
    if (v === props.value || busy()) return;
    setBusy(true);
    try {
      props.onChange((await knowledge.setEdits(props.space, v)).knowledge_edits);
      toast(v === 'direct' ? 'Agents now change entries and their skills at once; every change is listed under Changes' : "Agents' edits to reviewed entries wait for a person again");
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-testid="edits-setting">
      <span class="min-w-0 flex-1 basis-64">
        <span class="block text-[15px]">Edits by agents and developers</span>
        <span class="block text-xs text-ink-3">
          {props.value === 'direct'
            ? company()
              ? 'Direct: they change Company entries at once. Global skills stay with administrators.'
              : 'Direct: they change entries, and skills for everyone or their own functions, at once. Any change can be reverted.'
            : company()
              ? 'Review: an edit to a reviewed Company entry waits for an administrator.'
              : 'Review: managers write skills, and an edit to a reviewed entry waits for a manager.'}
        </span>
      </span>
      <Show when={props.canSet} fallback={<span class="text-[15px] text-ink-2">{props.value === 'direct' ? 'Direct' : 'Review'}</span>}>
        <Segmented
          label="Edits by agents and developers"
          size="sm"
          options={[
            { value: 'review', label: 'Review' },
            { value: 'direct', label: 'Direct' },
          ]}
          value={props.value}
          onChange={(v) => void set(v as KnowledgeEdits)}
        />
      </Show>
    </div>
  );
}

/** A comma-separated tag field with the tags already in use under it, so a topic keeps one spelling. */
export function TagField(props: { id: string; value: string; onInput: (v: string) => void }) {
  const [res] = createResource(() => knowledge.tags());
  const all = safe(res);
  const near = createMemo(() => tagSuggestions(props.value, (all()?.tags ?? []).map((t) => t.tag)));
  let input: HTMLInputElement | undefined;
  return (
    <div class="flex flex-col gap-1.5">
      <label for={props.id} class="text-[13px] font-medium text-ink-2">
        Tags
      </label>
      <Input id={props.id} ref={(el: HTMLInputElement) => (input = el)} value={props.value} onInput={(e) => props.onInput(e.currentTarget.value)} placeholder="release, android" autocomplete="off" />
      <Show when={near().length} fallback={<p class="text-xs text-ink-3">Comma-separated</p>}>
        <div class="flex flex-wrap items-center gap-1.5 text-xs text-ink-3" data-testid="tag-suggestions">
          In use:
          <For each={near()}>
            {(t) => (
              <button
                type="button"
                class="rounded-full bg-fill px-2 py-1 text-ink-2 hover:bg-fill-strong"
                aria-label={`Add tag ${t}`}
                onClick={() => {
                  props.onInput(pickTag(props.value, t));
                  input?.focus();
                }}
              >
                #{t}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

const ACTION: Record<KnowledgeChange['action'], string> = { created: 'added', edited: 'edited', archived: 'archived', restored: 'restored', reverted: 'reverted', checked: 'checked', replaced: 'replaced' };
const TYPE_WORD: Record<ChangeType, string> = { page: 'Page', decision: 'Decision', lesson: 'Lesson', finding: 'Finding', memory: 'Memory', skill: 'Skill', brief: 'Brief' };

function ChangeRow(props: { change: KnowledgeChange; showSpace: boolean; onRevert: (c: KnowledgeChange) => void; canRevert: boolean }) {
  const c = () => props.change;
  const [seen, setSeen] = createSignal(false);
  return (
    <details class="group/change" data-change={`${c().kind}-${c().id}-${c().note?.by ?? c().revision}`} onToggle={(e) => e.currentTarget.open && setSeen(true)}>
      <summary class="flex cursor-pointer list-none items-start gap-3 px-4 py-3 transition-colors hover:bg-fill/60">
        <span class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-fill text-ink-2" title={c().by_kind === 'agent' ? 'An agent' : 'A person'}>
          {c().by_kind === 'agent' ? <Bot class="size-4" aria-hidden="true" /> : <User class="size-4" aria-hidden="true" />}
        </span>
        <span class="min-w-0 flex-1">
          <span class="block text-[15px] break-words">
            <span class="font-medium">{c().by}</span> <span class="text-ink-2">{ACTION[c().action]}</span> <span class="font-medium">{c().title}</span>
            {c().action === 'reverted' ? <span class="text-ink-2"> to revision {c().reverted_from}</span> : ''}
          </span>
          <Show when={c().reason}>
            <span class="block text-sm break-words text-ink-2">{c().reason}</span>
          </Show>
          <span class="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-ink-3">
            <span>{TYPE_WORD[c().type]}</span>
            <Show when={props.showSpace}>
              <span>· {spaceLabel(c().space)}</span>
            </Show>
            <Show when={c().kind !== 'lesson'}>
              <span>· revision {c().revision}</span>
            </Show>
            <Show when={c().changed.length}>
              <span>· {changedText(c().changed)}</span>
            </Show>
            <Show when={c().issue}>
              <span>
                ·{' '}
                <A href={`/issues/${c().issue}`} class="font-mono text-accent-text hover:underline">
                  {c().issue}
                </A>
              </span>
            </Show>
            <Show when={c().proposal}>
              <span>· proposed by {c().proposal!.proposed_by}</span>
            </Show>
            <For each={c().tags}>{(t) => <span>#{t}</span>}</For>
          </span>
        </span>
        <span class="shrink-0 text-xs whitespace-nowrap text-ink-3" title={dateTime(c().at)}>
          {ago(c().at, now())}
        </span>
      </summary>
      <Show when={seen()}>
        <div class="flex flex-col gap-3 px-4 pb-4">
          {c().kind === 'lesson' ? <LessonPair change={c()} /> : <Compare kind={c().kind as ItemKind} id={c().id} from={c().revision - 1} to={c().revision} />}
          <div class="flex flex-wrap items-center justify-end gap-2">
            <A href={c().url} class="mr-auto text-sm text-accent-text hover:underline">
              Open {TYPE_WORD[c().type].toLowerCase()}
            </A>
            <Show when={props.canRevert && (c().kind === 'lesson' ? c().current : c().revision > 1)}>
              <Button size="sm" icon={<Undo2 class="size-4" aria-hidden="true" />} onClick={() => props.onRevert(c())}>
                {c().current ? 'Revert this change' : `Go back to before it (revision ${c().revision - 1})`}
              </Button>
            </Show>
          </div>
        </div>
      </Show>
    </details>
  );
}

/** Every change to the space's skills, briefs, memories and entries, newest first, with filters, diffs and Revert. */
export function Changes(props: {
  space: string;
  filters: { by?: string; kind?: string; tag?: string; for?: string; all?: string };
  /** Member functions to filter by, as select options (the first: any). */
  functions: { value: string; label: string }[];
  onFilter: (f: { by?: string; kind?: string; tag?: string; for?: string; all?: string }) => void;
  canRevert: (c: KnowledgeChange) => boolean;
  setting: JSX.Element;
  onReverted: () => void;
}) {
  // The Company space alone is mostly quiet, so without a picked project the list starts with every space.
  const everywhere = () => (props.filters.all ?? (props.space === 'company' ? '1' : '0')) === '1';
  const q = createMemo(
    () => ({ space: everywhere() ? undefined : props.space, agent: props.filters.by || undefined, type: props.filters.kind || undefined, tag: props.filters.tag || undefined, audience: props.filters.for || undefined }),
    undefined,
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
  const [more, setMore] = createSignal(false);
  // The first page is the resource's own value, so an answer to older filters that comes late is dropped with it. The
  // pages after it remember which first page they follow, and count only while that is still the one shown.
  type Page = { changes: KnowledgeChange[]; next_cursor: string | null };
  const [res, { refetch }] = createResource(q, (k): Promise<Page> => knowledge.changes({ ...k, limit: 30 }));
  const loaded = safe(res);
  const [tail, setTail] = createSignal<{ after: Page; pages: Page[] } | null>(null);
  const pages = (): Page[] => {
    const first = loaded();
    return first ? [first, ...(tail()?.after === first ? tail()!.pages : [])] : [];
  };
  const rows = () => pages().flatMap((p) => p.changes);
  const cursor = () => pages().at(-1)?.next_cursor ?? null;
  const [tagRes] = createResource(() => (everywhere() ? '' : props.space), (s) => knowledge.tags(s || undefined));
  const tags = safe(tagRes);
  const [target, setTarget] = createSignal<Parameters<typeof RevertSheet>[0]['target']>(null);
  const revert = async (c: KnowledgeChange) => {
    if (c.kind === 'lesson') return setTarget({ kind: 'lesson', id: c.id, title: c.title, revision: 0, current: 0, lesson: c });
    // The revision the item is at now: the list may be older than the item.
    try {
      const now_ = await knowledge.compare(c.kind, c.id, c.revision - 1, c.revision);
      setTarget({ kind: c.kind, id: c.id, title: c.title, revision: c.revision - 1, current: now_.current_revision });
    } catch (e) {
      toast(errText(e), 'error');
    }
  };
  const loadMore = async () => {
    const first = loaded();
    if (!first || res.loading) return;
    const before = pages().slice(1);
    setMore(true);
    try {
      const r = await knowledge.changes({ ...q(), cursor: cursor()!, limit: 30 });
      setTail({ after: first, pages: [...before, r] });
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setMore(false);
    }
  };
  const users = () => [{ value: '', label: 'Anyone' }, ...(store.users() ?? []).map((u) => ({ value: u.username, label: u.username }))];
  const types = [{ value: '', label: 'Every type' }, ...CHANGE_TYPES.map((t) => ({ value: t, label: TYPE_WORD[t] }))];
  const tagOpts = () => {
    const used = (tags()?.tags ?? []).filter((t) => t.entries + t.skills > 0).map((t) => t.tag);
    const all = props.filters.tag && !used.includes(props.filters.tag) ? [props.filters.tag, ...used] : used;
    return [{ value: '', label: 'Any tag' }, ...all.map((t) => ({ value: t, label: `#${t}` }))];
  };
  const filtered = () => !!(props.filters.by || props.filters.kind || props.filters.tag || props.filters.for);
  return (
    <>
      <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">
        Every change to skills, briefs, memories and entries, and every lesson on a ticket that was replaced: who made it, why and for which ticket. Open one to see what it changed, or take it back.
      </p>
      <Group>{props.setting}</Group>
      <div class="flex flex-wrap items-center gap-2" data-testid="change-filters">
        <Segmented
          label="Show changes in"
          size="sm"
          options={[
            { value: '0', label: props.space === 'company' ? 'Company' : props.space },
            { value: '1', label: 'Every space' },
          ]}
          value={everywhere() ? '1' : '0'}
          onChange={(v) => props.onFilter({ all: v })}
        />
        <SelectChip label="By" value={props.filters.by ?? ''} options={users()} onChange={(v) => props.onFilter({ by: v || undefined })} />
        <SelectChip label="Type" value={props.filters.kind ?? ''} options={types} onChange={(v) => props.onFilter({ kind: v || undefined })} />
        <SelectChip label="Tag" value={props.filters.tag ?? ''} options={tagOpts()} onChange={(v) => props.onFilter({ tag: v || undefined })} />
        <Show when={props.functions.length > 1}>
          <SelectChip label="For" value={props.filters.for ?? ''} options={props.functions} onChange={(v) => props.onFilter({ for: v || undefined })} />
        </Show>
      </div>
      <Show when={loaded.error}>
        <ErrorBox error={loaded.error} />
      </Show>
      <Show when={loaded()} fallback={<Show when={!loaded.error}><Skeleton rows={4} /></Show>}>
        <Group>
          <Show
            when={rows().length}
            fallback={
              <EmptyState
                icon={<History class="size-7" aria-hidden="true" />}
                title={filtered() ? 'No changes match' : 'No changes yet'}
                body={filtered() ? 'Take a filter off to see more.' : 'When an agent or a person changes a skill, a memory or an entry here, it shows with its reason.'}
              />
            }
          >
            <For each={rows()}>{(c) => <ChangeRow change={c} showSpace={everywhere()} canRevert={props.canRevert(c)} onRevert={(x) => void revert(x)} />}</For>
          </Show>
        </Group>
        <Show when={cursor()}>
          <div class="flex justify-center">
            <Button size="sm" busy={more()} onClick={() => void loadMore()}>
              Show older changes
            </Button>
          </div>
        </Show>
      </Show>
      <RevertSheet
        target={target()}
        onClose={() => setTarget(null)}
        onDone={() => {
          void refetch();
          props.onReverted();
        }}
      />
    </>
  );
}
