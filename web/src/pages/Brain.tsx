// The Brain (DF-55): what the company knows. A space picker (the Company space, then each project), the page tree,
// decisions, lessons and findings, the space's skills and working agreement, and what waits for review; one search over
// everything in the app. Entries open in BrainEntryView, with Write / Preview editing, revisions and archive.
import { For, Match, Show, Switch, createMemo, createResource, createSignal, onCleanup, type JSX } from 'solid-js';
import { A, useNavigate, useParams, useSearchParams } from '@solidjs/router';
import {
  Archive, ArchiveRestore, BadgeCheck, Brain as BrainIcon, ChevronLeft, ChevronRight, CircleDashed, FileText, Folder, GitCompareArrows, Handshake, NotebookPen, Lightbulb, Pencil, Plus, Scale, Search,
  Sparkles, Telescope, TriangleAlert, X,
} from 'lucide-solid';
import { ApiError, api, enc, type Project, type Skill } from '../lib/api';
import {
  COMPANY, ENTRY_TYPES, KIND_LABEL, TEMPLATES, TYPE_LABEL, WRITTEN_TYPES, brain, spaceLabel, type BrainEntry, type BrainEntryDetail, type BrainHit, type BrainProposal, type BrainSpace, type EntryType,
} from '../lib/brain';
import { ago, dateTime, plural } from '../lib/format';
import { visible } from '../lib/invisible';
import { can, now, store, toast } from '../lib/store';
import { safe } from '../lib/resource';
import { Markdown } from '../components/Markdown';
import { HiddenSource } from '../components/knowledge/HiddenSource';
import { MarkdownEditor } from '../components/MarkdownEditor';
import { Highlighted } from '../components/Highlight';
import { DiffFile } from '../components/git/GitBits';
import { Changes, EditsSetting, RevisionHistory, TagField } from '../components/knowledge/KnowledgeBits';
import { SkillAudience } from './Skills';
import { knowledge } from '../lib/knowledge';
import { Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Segmented, Select, SelectChip, Skeleton, TextArea, cx } from '../components/ui';

const SECTIONS = ['pages', 'decisions', 'lessons', 'findings', 'memories', 'skills', 'agreement', 'changes', 'review'] as const;
type Section = (typeof SECTIONS)[number];
const TYPE_OF: Partial<Record<Section, EntryType>> = { pages: 'page', decisions: 'decision', lessons: 'lesson', findings: 'finding', memories: 'memory' };
const SECTION_OF: Record<EntryType, Section> = { page: 'pages', decision: 'decisions', lesson: 'lessons', finding: 'findings', memory: 'memories' };
const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));

const TYPE_ICON: Record<EntryType, (p: { class?: string }) => JSX.Element> = {
  page: (p) => <FileText class={p.class} aria-hidden="true" />,
  decision: (p) => <Scale class={p.class} aria-hidden="true" />,
  lesson: (p) => <Lightbulb class={p.class} aria-hidden="true" />,
  finding: (p) => <Telescope class={p.class} aria-hidden="true" />,
  memory: (p) => <NotebookPen class={p.class} aria-hidden="true" />,
};

/** Reviewed (approved by a reviewer) or not yet. */
export function ReviewBadge(props: { reviewed: boolean; class?: string }) {
  return (
    <Show
      when={props.reviewed}
      fallback={
        <span class={cx('inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-400/15 dark:text-amber-300', props.class)}>
          <CircleDashed class="size-3" aria-hidden="true" /> Unreviewed
        </span>
      }
    >
      <span class={cx('inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-900 dark:bg-emerald-400/15 dark:text-emerald-300', props.class)}>
        <BadgeCheck class="size-3" aria-hidden="true" /> Reviewed
      </span>
    </Show>
  );
}

const TRUST_STYLE: Record<BrainHit['trust'], string> = {
  reviewed: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-400/15 dark:text-emerald-300',
  unreviewed: 'bg-amber-100 text-amber-900 dark:bg-amber-400/15 dark:text-amber-300',
  curated: 'bg-accent-soft text-accent-text',
  record: 'bg-fill text-ink-3',
};

function EntryRow(props: { entry: BrainEntry; indent?: number; showSpace?: boolean }) {
  const e = () => props.entry;
  return (
    <A href={`/brain/entries/${e().id}`} class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill/60" style={props.indent ? { 'padding-left': `${1 + props.indent * 1.25}rem` } : undefined} data-entry={e().id}>
      <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text">{TYPE_ICON[e().type]({ class: 'size-4.5' })}</span>
      <span class="min-w-0 flex-1">
        <span class="flex items-center gap-2">
          <span class="truncate text-[15px] font-medium">{e().title}</span>
          <Show when={!e().reviewed && e().type !== 'memory'}>
            <ReviewBadge reviewed={false} />
          </Show>
          <Show when={e().use?.wrong}>
            <span class="inline-flex shrink-0 items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-900 dark:bg-red-400/15 dark:text-red-300">
              <TriangleAlert class="size-3" aria-hidden="true" /> {e().use.stopped ? 'Not handed out' : 'Marked wrong'}
            </span>
          </Show>
          <Show when={e().open_proposals}>
            <span class="shrink-0 rounded-full bg-fill px-2 py-0.5 text-xs text-ink-2">{plural(e().open_proposals, 'proposal')}</span>
          </Show>
          <Show when={e().archived}>
            <span class="shrink-0 rounded-full bg-fill px-2 py-0.5 text-xs text-ink-3">Archived</span>
          </Show>
        </span>
        <span class="block truncate text-sm text-ink-3">{e().read_when ? `Read ${e().read_when.replace(/^read\s+/i, '')}` : props.showSpace ? spaceLabel(e().space) : e().tags.map((t) => `#${t}`).join(' ') || ' '}</span>
      </span>
      <span class="hidden w-40 shrink-0 text-right text-xs text-ink-3 sm:block">
        {e().owner.user ?? (e().owner.function ? `${e().owner.function} (function)` : '')}
        <span class="block">checked {ago(e().checked_at, now())}</span>
      </span>
      <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

interface TreeNode {
  name: string;
  path: string;
  pages: BrainEntry[];
  children: TreeNode[];
}

/** Pages into a folder tree: folder paths split on "/", folders before pages, both by name. */
function pageTree(pages: BrainEntry[]): TreeNode {
  const root: TreeNode = { name: '', path: '', pages: [], children: [] };
  for (const p of pages) {
    let node = root;
    for (const part of p.folder ? p.folder.split('/') : []) {
      const path = node.path ? `${node.path}/${part}` : part;
      let child = node.children.find((c) => c.name.toLowerCase() === part.toLowerCase());
      if (!child) node.children.push((child = { name: part, path, pages: [], children: [] }));
      node = child;
    }
    node.pages.push(p);
  }
  const sort = (n: TreeNode) => {
    n.children.sort((a, b) => a.name.localeCompare(b.name));
    n.pages.sort((a, b) => a.title.localeCompare(b.title));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

function TreeRows(props: { node: TreeNode; depth: number }) {
  return (
    <>
      <For each={props.node.children}>
        {(c) => (
          <details open class="group" data-folder={c.path}>
            <summary class="flex cursor-pointer list-none items-center gap-2 py-2.5 pr-4 text-[15px] font-medium text-ink-2 hover:bg-fill/60" style={{ 'padding-left': `${1 + props.depth * 1.25}rem` }}>
              <ChevronRight class="size-4 shrink-0 text-ink-3 transition-transform group-open:rotate-90" aria-hidden="true" />
              <Folder class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
              {c.name}
              <span class="ml-auto text-xs font-normal text-ink-3">{plural(countPages(c), 'page')}</span>
            </summary>
            <div class="divide-y divide-line border-t border-line">
              <TreeRows node={c} depth={props.depth + 1} />
            </div>
          </details>
        )}
      </For>
      <For each={props.node.pages}>{(p) => <EntryRow entry={p} indent={props.depth} />}</For>
    </>
  );
}
const countPages = (n: TreeNode): number => n.pages.length + n.children.reduce((a, c) => a + countPages(c), 0);

/** Where search hits for a kind come from, and the trust badge. */
function HitRow(props: { hit: BrainHit }) {
  const h = () => props.hit;
  const trust = () => ({ reviewed: 'Reviewed', unreviewed: 'Unreviewed', curated: 'Curated', record: 'Record' })[h().trust];
  return (
    <A href={h().source.url} class="flex flex-col gap-1 px-4 py-3 transition-colors hover:bg-fill/60" data-hit-kind={h().kind}>
      <span class="flex items-center gap-2">
        <span class="shrink-0 rounded-full bg-fill-strong px-2 py-0.5 text-xs font-medium text-ink-2">{KIND_LABEL[h().kind]}{h().kind === 'entry' && h().subtype ? ` · ${TYPE_LABEL[h().subtype as EntryType]?.one ?? h().subtype}` : ''}</span>
        <span class="min-w-0 flex-1 truncate text-[15px] font-medium">{h().title}</span>
        <Show when={h().stopped}>
          <span class="shrink-0 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-900 dark:bg-red-400/15 dark:text-red-300" title="Marked wrong: agents are no longer given it on tickets">
            Not handed out
          </span>
        </Show>
        <span class={cx('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', TRUST_STYLE[h().trust])} title={trustHint[h().trust]}>
          {trust()}
        </span>
      </span>
      <Show when={h().match.snippet}>
        <span class="line-clamp-2 text-sm text-ink-2">
          <Highlighted text={h().match.snippet} ranges={h().match.highlights} />
        </span>
      </Show>
      <span class="text-xs text-ink-3">
        {h().source.label}
        {h().at ? ` · ${ago(h().at!, now())}` : ''}
      </span>
    </A>
  );
}
const trustHint: Record<BrainHit['trust'], string> = {
  reviewed: 'A Brain entry a reviewer approved',
  unreviewed: 'A Brain entry nobody has reviewed yet, or a skill an agent last changed',
  curated: 'A skill or working agreement a person last wrote or approved',
  record: 'What happened: a ticket, note, ask or chat message',
};

export function Brain() {
  const [params, setParams] = useSearchParams<{ space?: string; section?: string; q?: string; tag?: string; for?: string; by?: string; kind?: string; all?: string }>();
  const [ovRes, { refetch: refetchOv }] = createResource(() => brain.overview());
  const ov = safe(ovRes);
  const space = () => params.space || COMPANY;
  const here = createMemo<BrainSpace | undefined>(() => ov()?.spaces.find((s) => s.space.toLowerCase() === space().toLowerCase()));
  const section = (): Section => (SECTIONS.includes(params.section as Section) ? (params.section as Section) : 'pages');
  const type = () => TYPE_OF[section()];
  // Filters shared by the lists and the search: a tag, and who it is for (a member function).
  const [tagRes] = createResource(space, (s) => knowledge.tags(s));
  const tags = safe(tagRes);
  const withCurrent = (cur: string | undefined, all: string[]) => (cur && !all.includes(cur) ? [cur, ...all] : all);
  const tagOpts = () => [{ value: '', label: 'Any tag' }, ...withCurrent(params.tag, (tags()?.tags ?? []).filter((t) => t.entries + t.skills > 0).map((t) => t.tag)).map((t) => ({ value: t, label: `#${t}` }))];
  const [fnRes] = createResource(
    () => (space() === COMPANY ? null : space()),
    async (s) => [...new Set((await api.get<Project>(`/projects/${enc(s)}`)).members.flatMap((m) => m.functions ?? []))].sort(),
  );
  const fns = safe(fnRes);
  const fnOpts = () => [{ value: '', label: 'Any function' }, ...withCurrent(params.for, fns() ?? []).map((f) => ({ value: f, label: `For ${f}` }))];
  const Filters = () => (
    <Show when={tagOpts().length > 1 || fnOpts().length > 1}>
      <div class="-mb-2 flex flex-wrap items-center gap-2" data-testid="brain-filters">
        <Show when={tagOpts().length > 1}>
          <SelectChip label="Tag" value={params.tag ?? ''} options={tagOpts()} onChange={(v) => setParams({ tag: v || undefined })} />
        </Show>
        <Show when={fnOpts().length > 1}>
          <SelectChip label="For" value={params.for ?? ''} options={fnOpts()} onChange={(v) => setParams({ for: v || undefined })} />
        </Show>
      </div>
    </Show>
  );

  // Search box: debounced into the URL, like the ticket list.
  const [text, setText] = createSignal(params.q ?? '');
  let timer: number | undefined;
  const onSearch = (v: string) => {
    setText(v);
    clearTimeout(timer);
    timer = window.setTimeout(() => setParams({ q: v.trim() || undefined }, { replace: true }), 250);
  };
  onCleanup(() => clearTimeout(timer));
  const [searchAll, setSearchAll] = createSignal(true);
  const [hitsRes] = createResource(
    () => (params.q ? { q: params.q, space: searchAll() ? undefined : space(), tag: params.tag, function: params.for } : null),
    (k) => brain.search(k.q, k.space, { tag: k.tag, function: k.function }),
  );
  const hits = safe(hitsRes);

  const [listRes] = createResource(
    () => (type() && !params.q ? { space: space(), type: type()!, tag: params.tag, function: params.for } : null),
    (k) => brain.list({ ...k, limit: 500 }),
  );
  const list = safe(listRes);
  const tree = createMemo(() => (section() === 'pages' ? pageTree(list()?.entries ?? []) : null));

  const sectionCount = (s: Section) => {
    const h = here();
    if (!h) return undefined;
    const t = TYPE_OF[s];
    if (t) return h.counts[t] + (t === 'lesson' ? h.ticket_lessons : 0);
    if (s === 'review') return h.unreviewed + h.open_proposals;
    return undefined;
  };
  const sections = createMemo(() => {
    const out: { value: Section; label: string }[] = ENTRY_TYPES.filter((t) => t !== 'memory' || space() !== COMPANY).map((t) => ({ value: SECTION_OF[t], label: TYPE_LABEL[t].many }));
    out.push({ value: 'changes', label: 'Changes' }, { value: 'skills', label: 'Skills' }, { value: 'agreement', label: space() === COMPANY ? 'Agreements' : 'Agreement' });
    if (here()?.can_review || (sectionCount('review') ?? 0) > 0) out.push({ value: 'review', label: 'Needs review' });
    return out;
  });
  const spaceOpts = () => (ov()?.spaces ?? []).map((s) => ({ value: s.space, label: spaceLabel(s.space, s.name) }));
  const newHref = () => `/brain/new?space=${enc(space())}&type=${type() && type() !== 'memory' ? type() : 'page'}`;

  return (
    <div class="animate-page">
      <PageHeader
        title={
          <span class="flex items-center gap-2">
            <BrainIcon class="size-7 text-accent-text" aria-hidden="true" /> Brain
          </span>
        }
        subtitle={here() ? `${spaceLabel(here()!.space, here()!.name)} · ${plural(Object.values(here()!.counts).reduce((a, b) => a + b, 0), 'entry', 'entries')}` : ' '}
        actions={
          <Show when={here()?.can_write}>
            <A href={newHref()} class="inline-flex h-9 items-center gap-1.5 rounded-full bg-accent px-3.5 text-[15px] font-medium text-on-accent hover:bg-accent-hover">
              <Plus class="size-4" aria-hidden="true" /> New<span class="hidden sm:inline"> entry</span>
            </A>
          </Show>
        }
      >
        <div class="mt-3 flex flex-col gap-3">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center">
            <label class="relative block flex-1">
              <span class="sr-only">Search the Brain</span>
              <Search class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
              <input
                type="search"
                value={text()}
                onInput={(e) => onSearch(e.currentTarget.value)}
                placeholder="Search entries, skills, agreements, asks, tickets, notes and chat"
                class="h-9 w-full rounded-[10px] bg-fill pr-3 pl-9 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
              />
            </label>
            <SelectChip label="Space" value={space() === COMPANY ? COMPANY : space()} options={spaceOpts()} onChange={(v) => setParams({ space: v === COMPANY ? undefined : v })} />
          </div>
          <Show when={!params.q}>
            <nav aria-label="Brain sections" class="-mx-4 flex gap-1 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0">
              <For each={sections()}>
                {(s) => (
                  <button
                    type="button"
                    aria-current={section() === s.value ? 'page' : undefined}
                    onClick={() => setParams({ section: s.value === 'pages' ? undefined : s.value })}
                    class={cx(
                      'h-8 shrink-0 rounded-full px-3 text-[13px] font-medium whitespace-nowrap transition-colors',
                      section() === s.value ? 'bg-ink text-canvas' : 'text-ink-2 hover:bg-fill',
                    )}
                  >
                    {s.label}
                    <Show when={sectionCount(s.value)}>
                      <span class={cx('ml-1 tabular-nums', section() === s.value ? 'opacity-70' : 'text-ink-3')}>{sectionCount(s.value)}</span>
                    </Show>
                  </button>
                )}
              </For>
            </nav>
          </Show>
        </div>
      </PageHeader>

      <div class="mt-5 flex flex-col gap-6">
        <Show when={ov.error}>
          <ErrorBox error={ov.error} />
        </Show>
        <Show
          when={!params.q}
          fallback={
            <>
              <div class="flex flex-wrap items-center gap-2 px-1">
                <Segmented
                  label="Search in"
                  size="sm"
                  options={[
                    { value: 'all', label: 'Everything' },
                    { value: 'space', label: space() === COMPANY ? 'Company space' : `${space()} and Company` },
                  ]}
                  value={searchAll() ? 'all' : 'space'}
                  onChange={(v) => setSearchAll(v === 'all')}
                />
                <button type="button" class="ml-auto inline-flex items-center gap-1 text-sm text-accent-text hover:underline" onClick={() => onSearch('')}>
                  <X class="size-4" aria-hidden="true" /> Clear search
                </button>
              </div>
              <Filters />
              <Show when={hits.error}>
                <ErrorBox error={hits.error} />
              </Show>
              <Show when={hits()} fallback={<Show when={!hits.error}><Skeleton rows={4} /></Show>}>
                <Show
                  when={hits()!.results.length}
                  fallback={
                    <Group>
                      <EmptyState icon={<Search class="size-7" aria-hidden="true" />} title="Nothing found" body="Try other words, or fewer of them. word* matches the start of a word." />
                    </Group>
                  }
                >
                  <Group title={plural(hits()!.results.length, 'result')} footer="Reviewed and curated knowledge first when it matches as well. Records and unreviewed entries are evidence, not rules.">
                    <For each={hits()!.results}>{(h) => <HitRow hit={h} />}</For>
                  </Group>
                </Show>
              </Show>
            </>
          }
        >
          <Switch>
            <Match when={type()}>
              <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">{intro(type()!, space())}</p>
              <Filters />
              <Show when={list.error}>
                <ErrorBox error={list.error} />
              </Show>
              <Show when={list()} fallback={<Show when={!list.error}><Skeleton rows={3} /></Show>}>
                <Show
                  when={list()!.entries.length}
                  fallback={
                    <Show when={!(type() === 'lesson' && list()!.ticket_lessons?.length)}>
                      <Group>
                        <EmptyState
                          icon={TYPE_ICON[type()!]({ class: 'size-7' })}
                          title={params.tag || params.for ? 'Nothing here matches' : `No ${TYPE_LABEL[type()!].many.toLowerCase()} yet`}
                          body={params.tag || params.for ? 'Take a filter off to see more.' : type() === 'memory' ? 'An agent saves what it wants to remember with brain_save, and gets it back at its next check_in.' : here()?.can_write ? TYPE_LABEL[type()!].hint + '. People write them here; agents save them with brain_save.' : 'Members with the developer role save entries here; agents save them with brain_save.'}
                          action={
                            <Show when={here()?.can_write && type() !== 'memory' && !params.tag && !params.for}>
                              <A href={newHref()} class="inline-flex h-9 items-center gap-1.5 rounded-full bg-accent px-3.5 text-[15px] font-medium text-on-accent hover:bg-accent-hover">
                                <Plus class="size-4" aria-hidden="true" /> New {TYPE_LABEL[type()!].one.toLowerCase()}
                              </A>
                            </Show>
                          }
                        />
                      </Group>
                    </Show>
                  }
                >
                  <Show when={section() === 'pages'} fallback={<Show when={type() === 'memory'} fallback={<Group title={TYPE_LABEL[type()!].many}><For each={list()!.entries}>{(e) => <EntryRow entry={e} />}</For></Group>}><MemoryGroups entries={list()!.entries} /></Show>}>
                    <Group title="Page tree" action={<span class="text-[13px] text-ink-3">{plural(list()!.entries.length, 'page')}</span>}>
                      <TreeRows node={tree()!} depth={0} />
                    </Group>
                  </Show>
                </Show>
                <Show when={type() === 'lesson' && list()!.ticket_lessons?.length}>
                  <Group title="Lessons on tickets" footer="Lesson notes from tickets. Whoever works on something similar is given them, and matching entries.">
                    <For each={list()!.ticket_lessons}>
                      {(l) => (
                        <A href={`/issues/${l.issue}#note-${l.note_id}`} class="flex flex-col gap-1 px-4 py-3 transition-colors hover:bg-fill/60" data-ticket-lesson={l.note_id}>
                          <span class="flex items-center gap-2 text-sm text-ink-3">
                            <span class="font-mono text-ink-2">{l.issue}</span>
                            <span class="min-w-0 flex-1 truncate">{l.issue_summary}</span>
                            <Show when={l.private}>
                              <span class="rounded-full bg-fill px-2 py-0.5 text-xs">Private</span>
                            </Show>
                          </span>
                          <span class="line-clamp-3 text-[15px]">{l.body}</span>
                          <Show when={l.read_when}>
                            <span class="text-sm text-ink-3">Read when: {l.read_when}</span>
                          </Show>
                          <span class="text-xs text-ink-3">
                            {l.author} · {ago(l.created_at, now())}
                          </span>
                        </A>
                      )}
                    </For>
                  </Group>
                </Show>
              </Show>
            </Match>
            <Match when={section() === 'changes'}>
              <Changes
                space={space()}
                filters={{ by: params.by, kind: params.kind, tag: params.tag, for: params.for, all: params.all }}
                functions={fnOpts()}
                onFilter={(f) => setParams(f)}
                canRevert={(c) => (c.kind !== 'skill' ? !!ov()?.spaces.find((s) => s.space === c.space)?.can_write : canEditSkills(c.space, ov()?.spaces.find((s) => s.space === c.space)))}
                setting={<Show when={here()}>{(h) => <EditsSetting space={h().space} value={h().knowledge_edits} canSet={h().can_review} onChange={() => void refetchOv()} />}</Show>}
                onReverted={() => void refetchOv()}
              />
            </Match>
            <Match when={section() === 'skills'}>
              <SpaceSkills space={space()} />
            </Match>
            <Match when={section() === 'agreement'}>
              <SpaceAgreement space={space()} />
            </Match>
            <Match when={section() === 'review'}>
              <ReviewQueue space={space()} onChange={() => void refetchOv()} />
            </Match>
          </Switch>
        </Show>
      </div>
    </div>
  );
}

/** Whether I may write skills in a space (a skill for some functions may still refuse: the server says why). */
function canEditSkills(space: string, s: BrainSpace | undefined) {
  if (space === COMPANY) return !!s?.can_review;
  return can(space, 'manager') || (s?.knowledge_edits === 'direct' && can(space, 'developer'));
}

/** Memories by the agent they belong to. */
function MemoryGroups(props: { entries: BrainEntry[] }) {
  const groups = createMemo(() => {
    const out = new Map<string, BrainEntry[]>();
    for (const e of props.entries) out.set(e.owner.user ?? '?', [...(out.get(e.owner.user ?? '?') ?? []), e]);
    return [...out].sort(([a], [b]) => a.localeCompare(b));
  });
  return (
    <For each={groups()}>
      {([who, list]) => (
        <Group title={who} action={<span class="text-[13px] text-ink-3">{plural(list.length, 'memory', 'memories')}</span>}>
          <For each={list}>{(e) => <EntryRow entry={e} />}</For>
        </Group>
      )}
    </For>
  );
}

function intro(t: EntryType, space: string) {
  const where = space === COMPANY ? 'everywhere' : `in ${space}`;
  return {
    page: `How things work and how we do them ${where}, in folders. Agents read a page when its "read when" line matches their task.`,
    decision: `What was decided ${where}, by whom and why, with the ticket or ask it came from.`,
    lesson: `What went wrong ${where} and what to do now. A lesson is done when it has been turned into a skill, a page, a working-agreement line or a test.`,
    finding: `What was discovered ${where}: facts about the outside world, research, quirks, each with where it came from.`,
    memory: `What each agent keeps for itself in ${space}: it gets its own back at every check-in, and nobody else is handed them. Everyone on the project can read them; only the agent, or a person who manages the project, changes one.`,
  }[t];
}

/** The space's skills: global ones for the Company space, a project's own for a project. Skills keep their own pages. */
function SpaceSkills(props: { space: string }) {
  const [res] = createResource(
    () => props.space,
    (s) => api.get<{ skills: Skill[] }>('/skills', s === COMPANY ? { scope: 'global', audience: 'all' } : { project: s, scope: 'project', audience: 'all' }),
  );
  const data = safe(res);
  return (
    <>
      <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">
        Skills are the steps for a task: agents load one when its description matches what they are doing. {props.space === COMPANY ? 'Global skills apply on every project.' : `These are ${props.space}'s own; global skills apply here too.`}
      </p>
      <Show when={data.error}>
        <ErrorBox error={data.error} />
      </Show>
      <Show when={data()} fallback={<Show when={!data.error}><Skeleton rows={3} /></Show>}>
        <Group
          title={props.space === COMPANY ? 'Global skills' : `${props.space} skills`}
          action={
            <A href={props.space === COMPANY ? '/skills' : `/skills?project=${enc(props.space)}`} class="text-[13px] text-accent-text hover:underline">
              All skills
            </A>
          }
        >
          <Show when={data()!.skills.length} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No skills here yet.</p>}>
            <For each={data()!.skills}>
              {(s) => (
                <A href={`/skills/${s.id}`} class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill/60">
                  <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text">
                    <Sparkles class="size-4.5" aria-hidden="true" />
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-mono text-[15px] font-medium">{s.name}</span>
                    <span class="block truncate text-sm text-ink-3">{s.description}</span>
                  </span>
                  <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                </A>
              )}
            </For>
          </Show>
        </Group>
      </Show>
    </>
  );
}

/** A project's working agreement (edited on the project's Agents tab); the Company space lists every project's. */
function SpaceAgreement(props: { space: string }) {
  const [res] = createResource(
    () => (props.space === COMPANY ? null : props.space),
    (k) => api.get<Project>(`/projects/${enc(k)}`),
  );
  const p = safe(res);
  return (
    <Show
      when={props.space !== COMPANY}
      fallback={
        <>
          <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">
            Each project has its own working agreement: the rules agents follow there. Rules true everywhere go in a Company page.
          </p>
          <Group title="Projects">
            <For each={store.projects() ?? []}>
              {(pr) => (
                <A href={`/brain?space=${enc(pr.key)}&section=agreement`} class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill/60">
                  <Handshake class="size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate text-[15px]">
                    {pr.name} <span class="font-mono text-ink-3">{pr.key}</span>
                  </span>
                  <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                </A>
              )}
            </For>
          </Group>
        </>
      }
    >
      <Show when={p.error}>
        <ErrorBox error={p.error} />
      </Show>
      <Show when={p()} fallback={<Show when={!p.error}><Skeleton rows={3} /></Show>}>
        {(proj) => {
          const wa = () => proj().working_agreement;
          const empty = () => !wa().instructions.trim() && !wa().definition_of_done.trim() && !wa().no_go_areas.trim();
          return (
            <>
              <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">
                The rules agents follow in {proj().name}. {wa().updated_at ? `Updated by ${wa().updated_by} ${ago(wa().updated_at!, now())}.` : ''}{' '}
                <A href={`/projects/${enc(proj().key)}?tab=agents`} class="text-accent-text hover:underline">
                  Edit on the Agents tab
                </A>
              </p>
              <Show when={!empty()} fallback={<Group><EmptyState icon={<Handshake class="size-7" aria-hidden="true" />} title="Not written yet" body="A project manager writes it on the project's Agents tab." /></Group>}>
                <For each={[['Instructions', wa().instructions], ['Definition of Done', wa().definition_of_done], ['No-go areas', wa().no_go_areas]] as const}>
                  {([title, text]) => (
                    <Show when={text.trim()}>
                      <Group title={title}>
                        <Markdown text={text} class="px-4 py-4" />
                      </Group>
                    </Show>
                  )}
                </For>
              </Show>
            </>
          );
        }}
      </Show>
    </Show>
  );
}

/** Unreviewed entries and proposed edits in the space. */
function ReviewQueue(props: { space: string; onChange: () => void }) {
  const [entriesRes] = createResource(() => props.space, (s) => brain.list({ space: s, reviewed: false, limit: 200 }));
  const [wrongRes] = createResource(() => props.space, (s) => brain.list({ space: s, marked_wrong: true, limit: 200 }));
  const wrong = safe(wrongRes);
  const [propsRes] = createResource(() => props.space, (s) => brain.proposals(s));
  const entries = safe(entriesRes);
  const proposals = safe(propsRes);
  return (
    <>
      <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">
        Entries saved or edited by agents (and by people who don't review this space) are unreviewed. Agents can use them meanwhile; {props.space === COMPANY ? 'administrators' : 'project managers'} approve them here, along with any proposed edits.
      </p>
      <Show when={entries.error || proposals.error}>
        <ErrorBox error={entries.error ?? proposals.error} />
      </Show>
      <Show when={entries() && proposals()} fallback={<Skeleton rows={3} />}>
        <Show
          when={entries()!.entries.length || proposals()!.proposals.length || wrong()?.entries.length}
          fallback={
            <Group>
              <EmptyState icon={<BadgeCheck class="size-7" aria-hidden="true" />} title="Nothing waits for review" body="Every entry here is reviewed, and no edits are waiting." />
            </Group>
          }
        >
          <Show when={wrong()?.entries.length}>
            <Group title="Marked wrong by agents" footer="Fix the entry, or mark it checked if it is right.">
              <For each={wrong()!.entries}>{(e) => <EntryRow entry={e} />}</For>
            </Group>
          </Show>
          <Show when={proposals()!.proposals.length}>
            <Group title="Proposed edits">
              <For each={proposals()!.proposals}>
                {(p) => (
                  <A href={`/brain/entries/${p.entry}#proposal-${p.id}`} class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill/60">
                    <Pencil class="size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-[15px] font-medium">{p.entry_title}</span>
                      <span class="block truncate text-sm text-ink-3">
                        {p.proposed_by} · {ago(p.proposed_at, now())} · changes {changedList(p)}
                        {p.note ? ` · ${p.note}` : ''}
                      </span>
                    </span>
                    <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                  </A>
                )}
              </For>
            </Group>
          </Show>
          <Show when={entries()!.entries.length}>
            <Group title="Unreviewed entries">
              <For each={entries()!.entries}>{(e) => <EntryRow entry={e} />}</For>
            </Group>
          </Show>
        </Show>
      </Show>
    </>
  );
}

const FIELD_LABEL: Record<string, string> = {
  title: 'title', body: 'text', folder: 'folder', read_when: 'read when', source: 'source', tags: 'tags', audience: 'who it is for', issues: 'tickets', owner_user: 'owner', owner_function: 'owner', archived: 'archive',
};
const changedList = (p: BrainProposal) => [...new Set([...Object.keys(p.changes), ...(p.body ? ['body'] : [])].map((k) => FIELD_LABEL[k] ?? k))].join(', ');

// ------------------------------------------------------------------ one entry

export function BrainEntryView() {
  const params = useParams<{ id: string }>();
  const [res, { mutate, refetch }] = createResource(() => params.id, (id) => brain.get(id));
  const entry = safe(res);
  const [editing, setEditing] = createSignal(false);
  const [showHistory, setShowHistory] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [revRes] = createResource(
    () => (showHistory() && entry() ? `${entry()!.id}:${entry()!.revision}` : null),
    () => brain.revisions(entry()!.id),
  );
  const revisions = safe(revRes);
  const me = () => store.me()?.username;
  const [compareFrom, setCompareFrom] = createSignal<number | null>(null);
  /** Edited since a reviewer last approved it: which revision that was. */
  const reviewedBefore = () => (entry() && !entry()!.reviewed ? entry()!.last_reviewed : null);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast(done);
      await refetch();
    } catch (e) {
      toast(errText(e), 'error');
      void refetch();
    } finally {
      setBusy(false);
    }
  };
  const setArchived = (archived: boolean) =>
    act(async () => {
      const r = await brain.update(entry()!.id, { archived, expected_revision: entry()!.revision });
      if (!r.applied) throw new Error('Saved as a proposal: a reviewer decides whether it is archived.');
    }, archived ? 'Archived. Nothing is deleted; it can be restored.' : 'Restored');

  const headerActions = () => (
    <Show when={entry() && !editing()}>
      <Show when={entry()!.can_review && !entry()!.reviewed}>
        <Button size="sm" variant="primary" busy={busy()} icon={<BadgeCheck class="size-4" aria-hidden="true" />} onClick={() => act(() => brain.approve(entry()!.id, entry()!.revision), 'Approved: it is reviewed now')}>
          Approve
        </Button>
      </Show>
      <Show when={entry()!.can_write}>
        <Button size="sm" icon={<Pencil class="size-4" aria-hidden="true" />} onClick={() => setEditing(true)}>
          {entry()!.can_edit ? 'Edit' : 'Suggest edit'}
        </Button>
      </Show>
    </Show>
  );

  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A
            href={entry() ? `/brain?${entry()!.space === COMPANY ? '' : `space=${enc(entry()!.space)}&`}section=${SECTION_OF[entry()!.type]}` : '/brain'}
            class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline"
          >
            <ChevronLeft class="size-5" aria-hidden="true" /> {entry() ? `${spaceLabel(entry()!.space)} ${TYPE_LABEL[entry()!.type].many.toLowerCase()}` : 'Brain'}
          </A>
        }
        title={entry()?.title ?? 'Entry'}
        wrapTitle
        subtitle={entry() ? `${spaceLabel(entry()!.space, entry()!.space_name)} ${TYPE_LABEL[entry()!.type].one.toLowerCase()} · revision ${entry()!.revision} · updated by ${entry()!.updated_by} ${ago(entry()!.updated_at, now())}` : ' '}
        actions={<div class="hidden items-center gap-2 sm:flex">{headerActions()}</div>}
      >
        {/* On a phone the buttons sit under the title so a long title is not cut short. */}
        <div class="mt-3 flex items-center gap-2 empty:hidden sm:hidden">{headerActions()}</div>
      </PageHeader>
      <div class="mt-5 flex max-w-3xl flex-col gap-6">
        <Show when={entry.error}>
          <ErrorBox error={entry.error} />
        </Show>
        <Show when={entry()} fallback={<Show when={!entry.error}><Skeleton rows={4} /></Show>}>
          {(e) => (
            <Show
              when={!editing()}
              fallback={
                <EntryForm
                  entry={e()}
                  onSaved={(n) => {
                    setEditing(false);
                    if (n) mutate({ ...e(), ...n });
                    void refetch();
                  }}
                  onCancel={() => setEditing(false)}
                />
              }
            >
              {/* First thing under the Approve button: what it vouches for and the page below doesn't show. */}
              <Show when={e().can_review && !e().reviewed && e().hidden}>
                {(h) => <HiddenSource parts={h()} fields={{ title: e().title, read_when: e().read_when, source: e().source, tags: e().tags.join(', '), body: e().body }} />}
              </Show>
              <div class="flex flex-wrap items-center gap-2" data-testid="entry-status">
                <Show when={e().type !== 'memory'} fallback={<span class="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent-text">{e().owner.user}'s memory</span>}>
                  <ReviewBadge reviewed={e().reviewed} />
                </Show>
                <Show when={e().archived}>
                  <span class="rounded-full bg-fill px-2 py-0.5 text-xs text-ink-3">Archived</span>
                </Show>
                <span class="text-sm text-ink-3">
                  {e().reviewed && e().reviewed_by ? `Approved by ${e().reviewed_by} ${ago(e().reviewed_at!, now())}. ` : ''}
                  {e().type === 'memory' ? 'Only that agent, or a person who manages the project, changes it. It comes back at its every check-in.' : reviewedBefore() ? `Changed since ${reviewedBefore()!.by ?? 'a reviewer'} approved revision ${reviewedBefore()!.revision}.` : !e().reviewed ? `Saved by ${e().created_by}; agents can use it, and a ${e().space === COMPANY ? 'administrator' : 'project manager'} approves it.` : ''}
                </span>
                <Show when={reviewedBefore()}>
                  <Button
                    size="sm"
                    variant="plain"
                    icon={<GitCompareArrows class="size-4" aria-hidden="true" />}
                    onClick={() => {
                      setShowHistory(true);
                      setCompareFrom(null);
                      setCompareFrom(reviewedBefore()!.revision);
                      requestAnimationFrame(() => document.getElementById('history')?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
                    }}
                  >
                    See what changed
                  </Button>
                </Show>
              </div>
              <Show when={e().archived}>
                <p class="rounded-2xl bg-fill px-4 py-3 text-[15px] text-ink-2">Archived: it no longer shows in lists or search. Nothing is deleted; it can be restored.</p>
              </Show>
              <Show when={e().wrong_marks?.length}>
                <section class="rounded-2xl bg-red-50 p-4 ring-1 ring-red-200 dark:bg-red-400/10 dark:ring-red-400/20" data-testid="wrong-marks" aria-label="Marked wrong">
                  <h2 class="flex items-center gap-2 text-[15px] font-semibold">
                    <TriangleAlert class="size-4 text-red-700 dark:text-red-300" aria-hidden="true" /> Marked wrong
                  </h2>
                  <ul class="mt-2 flex flex-col gap-1.5 text-[15px]">
                    <For each={e().wrong_marks}>
                      {(m) => (
                        <li>
                          {m.reason || 'No reason given'}{' '}
                          <span class="text-sm text-ink-3">
                            {m.by}
                            {m.from_run ? "'s run" : ''}
                            {m.issue ? ` on ${m.issue}` : ''}, {ago(m.at, now())}
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                  <p class="mt-2 text-sm text-ink-2">
                    {e().use.stopped ? 'Agents are no longer given it on tickets, until someone edits it or marks it checked.' : e().from_ask ? 'Agents are still given it on tickets: it is what a person decided, so their marks alone never stop that. Edit it if it no longer holds, or mark it checked.' : `Agents are still given it on tickets. ${e().reviewed || e().space === COMPANY ? 'When two agents say so on tickets' : 'When two agents say so, or one on two tickets'}, that stops until someone edits it or marks it checked.`}
                  </p>
                </section>
              </Show>
              <For each={e().proposals}>
                {(p) => <ProposalCard p={p} entry={e()} me={me()} busy={busy()} onAct={act} />}
              </For>
              <Group title="About">
                <dl class="divide-y divide-line">
                  <Meta label="Read when">{e().read_when || <span class="text-ink-3">Not set</span>}</Meta>
                  <Show when={e().audience.length}>
                    <Meta label="For">
                      <SkillAudience audience={e().audience} alwaysLoad={false} />
                    </Meta>
                  </Show>
                  <Meta label="Owner">{e().owner.user ?? (e().owner.function ? `${e().owner.function} (function)` : <span class="text-ink-3">Nobody yet</span>)}</Meta>
                  <Meta label="Last checked">
                    <span class="flex flex-wrap items-center justify-end gap-2">
                      {dateTime(e().checked_at)} by {e().checked_by}
                      <Show when={(e().can_edit || e().owner.user === me()) && e().can_write}>
                        <Button size="sm" variant="plain" busy={busy()} onClick={() => act(() => brain.update(e().id, { checked: true }), 'Marked checked today')}>
                          Mark checked
                        </Button>
                      </Show>
                    </span>
                  </Meta>
                  <Show when={e().use?.delivered || e().use?.helped}>
                    <Meta label="Given to agents">
                      {plural(e().use.delivered, 'time')}
                      {e().use.helped ? `, helped ${plural(e().use.helped, 'time')}` : ''}
                    </Meta>
                  </Show>
                  <Show when={e().folder}>
                    <Meta label="Folder">{e().folder.replace(/\//g, ' / ')}</Meta>
                  </Show>
                  <Show when={e().tags.length}>
                    <Meta label="Tags">
                      <span class="flex flex-wrap justify-end gap-1">
                        <For each={e().tags}>{(t) => <span class="rounded-full bg-fill px-2 py-0.5 text-xs text-ink-2">#{t}</span>}</For>
                      </span>
                    </Meta>
                  </Show>
                  <Show when={e().issues.length}>
                    <Meta label="Tickets">
                      <span class="flex flex-col items-end gap-0.5">
                        <For each={e().issues}>
                          {(i) => (
                            <A href={`/issues/${i.key}`} class="text-accent-text hover:underline">
                              <span class="font-mono">{i.key}</span> {i.summary}
                            </A>
                          )}
                        </For>
                      </span>
                    </Meta>
                  </Show>
                  <Show when={e().source}>
                    <Meta label="Source">
                      <Show when={/^https?:\/\//.test(e().source)} fallback={e().source}>
                        <a href={e().source} rel="noopener noreferrer external" target="_blank" class="break-all text-accent-text hover:underline">
                          {e().source}
                        </a>
                      </Show>
                    </Meta>
                  </Show>
                </dl>
              </Group>
              <Group title={TYPE_LABEL[e().type].one}>
                <Show when={e().body.trim()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">Nothing written yet</p>}>
                  <Markdown text={e().body} class="px-4 py-4" />
                </Show>
              </Group>
              <div id="history" class="scroll-mt-28">
                <RevisionHistory
                  kind="entry"
                  id={e().id}
                  title={e().title}
                  current={e().revision}
                  revisions={revisions()?.revisions.map((r) => ({ ...r, extra: r.proposal ? ` · from ${r.proposal.proposed_by ?? 'a'}'s proposal` : undefined }))}
                  open={showHistory()}
                  onToggle={() => setShowHistory(!showHistory())}
                  created={`Created by ${e().created_by} on ${dateTime(e().created_at)}. Every revision is kept.`}
                  canRevert={e().can_write}
                  compareFrom={compareFrom()}
                  onReverted={() => void refetch()}
                />
              </div>
              <Show when={e().can_write}>
                <div class="flex justify-end">
                  <Show
                    when={e().archived}
                    fallback={
                      <Button size="sm" variant="danger" busy={busy()} icon={<Archive class="size-4" aria-hidden="true" />} onClick={() => setArchived(true)}>
                        {e().can_edit ? 'Archive' : 'Suggest archiving'}
                      </Button>
                    }
                  >
                    <Show when={e().can_edit}>
                      <Button size="sm" busy={busy()} icon={<ArchiveRestore class="size-4" aria-hidden="true" />} onClick={() => setArchived(false)}>
                        Restore
                      </Button>
                    </Show>
                  </Show>
                </div>
              </Show>
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}

function Meta(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex min-h-11 items-start justify-between gap-4 px-4 py-2.5">
      <dt class="shrink-0 text-[15px] text-ink-2">{props.label}</dt>
      <dd class="min-w-0 text-right text-[15px] break-words text-ink">{props.children}</dd>
    </div>
  );
}

function ProposalCard(props: { p: BrainProposal; entry: BrainEntryDetail; me: string | undefined; busy: boolean; onAct: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [rejecting, setRejecting] = createSignal(false);
  const [reason, setReason] = createSignal('');
  const p = () => props.p;
  /** The entry's text as approving would leave it. */
  const after = () => {
    const c = p().changes as { title?: string; read_when?: string; source?: string; tags?: string[] };
    const e = props.entry;
    return { title: c.title ?? e.title, read_when: c.read_when ?? e.read_when, source: c.source ?? e.source, tags: (c.tags ?? e.tags).join(', '), body: p().body?.proposed ?? e.body };
  };
  return (
    <section id={`proposal-${p().id}`} class="scroll-mt-24 rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200 dark:bg-amber-400/10 dark:ring-amber-400/20" data-proposal={p().id}>
      <h2 class="text-[15px] font-semibold">
        Proposed edit by {p().proposed_by} <span class="font-normal text-ink-3">· {ago(p().proposed_at, now())}</span>
      </h2>
      <p class="mt-1 text-sm text-ink-2">
        Changes {changedList(p())}. The entry keeps its text until a reviewer decides.
        {p().stale ? ` The entry changed since: this was written against revision ${p().base_revision}. The diff below is against the text now, and approving applies the proposed fields over it.` : ''}
        {p().reverted_from ? ` It goes back to revision ${p().reverted_from}.` : ''}
      </p>
      <Show when={p().note}>
        <p class="mt-2 text-[15px]">“{p().note}”</p>
      </Show>
      <ul class="mt-2 flex flex-col gap-1 text-sm">
        <For each={Object.entries(p().changes)}>
          {([k, v]) => (
            <li>
              <span class="text-ink-3">{FIELD_LABEL[k] ?? k}:</span> {Array.isArray(v) ? v.join(', ') || 'none' : v === null ? 'none' : typeof v === 'boolean' ? (k === 'archived' ? (v ? 'archive it' : 'restore it') : String(v)) : visible(String(v))}
            </li>
          )}
        </For>
      </ul>
      <Show when={p().body}>
        <div class="mt-3">
          <DiffFile file={{ path: 'Text', previous_path: null, status: 'modified', additions: p().body!.diff.additions, deletions: p().body!.diff.deletions, patch: p().body!.diff.patch, sha: null } as any} />
        </div>
      </Show>
      <Show when={props.entry.can_review && p().hidden.length}>
        <div class="mt-3">
          <HiddenSource parts={p().hidden} fields={after()} />
        </div>
      </Show>
      <div class="mt-3 flex flex-wrap justify-end gap-2">
        <Show when={p().proposed_by === props.me}>
          <Button size="sm" busy={props.busy} onClick={() => props.onAct(() => brain.withdraw(p().id), 'Withdrawn')}>
            Withdraw
          </Button>
        </Show>
        <Show when={props.entry.can_review}>
          <Show
            when={rejecting()}
            fallback={
              <>
                <Button size="sm" busy={props.busy} onClick={() => setRejecting(true)}>
                  Reject
                </Button>
                <Button size="sm" variant="primary" busy={props.busy} onClick={() => props.onAct(() => brain.approve(props.entry.id, props.entry.revision, p().id, p().stale), 'Approved and applied')}>
                  {p().stale ? `Approve over revision ${props.entry.revision}` : 'Approve edit'}
                </Button>
              </>
            }
          >
            <div class="flex w-full flex-col gap-2">
              <TextArea aria-label="Why it is rejected" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} placeholder="Why, for whoever proposed it" class="min-h-20" />
              <div class="flex justify-end gap-2">
                <Button size="sm" onClick={() => setRejecting(false)}>
                  Cancel
                </Button>
                <Button size="sm" variant="danger" busy={props.busy} disabled={!reason().trim()} onClick={() => props.onAct(() => brain.reject(p().id, reason().trim()), 'Rejected')}>
                  Reject edit
                </Button>
              </div>
            </div>
          </Show>
        </Show>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ create and edit

const splitList = (v: string) => [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))];

function EntryForm(props: { entry?: BrainEntryDetail; space?: string; type?: EntryType; folder?: string; spaces?: BrainSpace[]; onSaved: (e?: BrainEntry) => void; onCancel: () => void }) {
  const navigate = useNavigate();
  const e = props.entry;
  const writable = () => (props.spaces ?? []).filter((s) => s.can_write);
  const [space, setSpace] = createSignal(e?.space ?? (writable().some((s) => s.space === props.space) ? props.space! : (writable()[0]?.space ?? COMPANY)));
  const [type, setType] = createSignal<EntryType>(e?.type ?? props.type ?? 'page');
  const [title, setTitle] = createSignal(e?.title ?? '');
  const [folder, setFolder] = createSignal(e?.folder ?? props.folder ?? '');
  const [readWhen, setReadWhen] = createSignal(e?.read_when ?? '');
  const [source, setSource] = createSignal(e?.source ?? '');
  const [tags, setTags] = createSignal((e?.tags ?? []).join(', '));
  const [audience, setAudience] = createSignal((e?.audience ?? []).join(', '));
  const [issues, setIssues] = createSignal((e?.issues ?? []).map((i) => i.key).join(', '));
  const [owner, setOwner] = createSignal(e?.owner.user ?? '');
  const [ownerFn, setOwnerFn] = createSignal(e?.owner.function ?? '');
  const [body, setBody] = createSignal(e?.body ?? TEMPLATES[props.type ?? 'page']);
  const [note, setNote] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const isMemory = e?.type === 'memory';
  const willPropose = () => !!e && !e.can_edit;
  const pickType = (t: EntryType) => {
    if (!e && (body() === TEMPLATES[type()] || !body().trim())) setBody(TEMPLATES[t]);
    setType(t);
  };
  const save = async (ev: Event) => {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    const fields = {
      title: title().trim(),
      body: body(),
      ...(type() === 'page' ? { folder: folder() } : {}),
      read_when: readWhen().trim(),
      source: source().trim(),
      tags: splitList(tags().toLowerCase()),
      ...(isMemory ? {} : { audience: splitList(audience().toLowerCase()) }),
      issues: splitList(issues().toUpperCase()),
      ...(isMemory ? {} : owner().trim() ? { owner_user: owner().trim() } : ownerFn().trim() ? { owner_function: ownerFn().trim().toLowerCase() } : e && (e.owner.user || e.owner.function) ? { owner_user: null, owner_function: null } : {}),
    };
    try {
      if (e) {
        const r = await brain.update(e.id, { ...fields, reason: note().trim() || undefined, expected_revision: e.revision });
        toast(r.applied ? `Saved (revision ${r.revision})` : 'Saved as a proposed edit: a reviewer approves it before it replaces the reviewed text');
        props.onSaved(r);
      } else {
        const r = await brain.create({ space: space(), type: type(), ...fields });
        toast(r.reviewed ? `Saved ${r.title}` : `Saved ${r.title}. It is unreviewed until a reviewer approves it.`);
        navigate(`/brain/entries/${r.id}`, { replace: true });
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="flex flex-col gap-4" onSubmit={save} aria-label={e ? 'Edit entry' : 'New entry'}>
      <Show when={error()}>
        <ErrorBox error={error()} />
      </Show>
      <Show when={willPropose()}>
        <p class="rounded-2xl bg-amber-50 px-4 py-3 text-[15px] text-ink-2 ring-1 ring-amber-200 dark:bg-amber-400/10 dark:ring-amber-400/20">
          This entry is reviewed. Your edit is saved as a proposal; the entry keeps its reviewed text until a {e!.space === COMPANY ? 'administrator' : 'project manager'} approves it.
        </p>
      </Show>
      <Show when={!e}>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Space" id="be-space" hint="Company: true everywhere. A project: true there.">
            <Select id="be-space" value={space()} onChange={(ev) => setSpace(ev.currentTarget.value)} options={writable().map((s) => ({ value: s.space, label: spaceLabel(s.space, s.name) }))} />
          </Field>
          <div class="flex flex-col gap-1.5">
            <span class="text-[13px] font-medium text-ink-2">Type</span>
            <Segmented label="Type" options={WRITTEN_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t].one }))} value={type()} onChange={pickType} />
            <span class="text-xs text-ink-3">{TYPE_LABEL[type()].hint}</span>
          </div>
        </div>
      </Show>
      <Field label="Title" id="be-title">
        <Input id="be-title" value={title()} onInput={(ev) => setTitle(ev.currentTarget.value)} maxLength={200} required placeholder={type() === 'decision' ? 'Why we chose SQLite' : 'How a release works'} autocomplete="off" />
      </Field>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Read when" id="be-read" hint="One line: when to read this. Agents decide from it whether to open the entry.">
          <Input id="be-read" value={readWhen()} onInput={(ev) => setReadWhen(ev.currentTarget.value.replace(/[\r\n]+/g, ' '))} maxLength={300} placeholder="before cutting a release" />
        </Field>
        <Show when={type() === 'page'}>
          <Field label="Folder" id="be-folder" hint="Folders separated by /, e.g. Operations/Releases. Empty: the top.">
            <Input id="be-folder" value={folder()} onInput={(ev) => setFolder(ev.currentTarget.value)} maxLength={200} placeholder="Operations/Releases" autocomplete="off" />
          </Field>
        </Show>
        <Show when={!isMemory}>
          <Field label="Owner" id="be-owner" hint="Who keeps it current: a username.">
            <Input id="be-owner" value={owner()} onInput={(ev) => setOwner(ev.currentTarget.value)} placeholder="Username" autocomplete="off" list="be-users" />
          </Field>
          <Field label="Or owner function" id="be-ownerfn" hint="Or a member function, e.g. lead.">
            <Input id="be-ownerfn" value={ownerFn()} onInput={(ev) => setOwnerFn(ev.currentTarget.value)} placeholder="lead" autocomplete="off" disabled={!!owner().trim()} />
          </Field>
          <Field label="For" id="be-audience" hint="Functions it is for, comma-separated (e.g. android). Empty: everyone. Agents get it on a ticket when it is for them.">
            <Input id="be-audience" value={audience()} onInput={(ev) => setAudience(ev.currentTarget.value)} placeholder="Everyone" autocomplete="off" />
          </Field>
        </Show>
        <TagField id="be-tags" value={tags()} onInput={setTags} />
        <Field label="Tickets" id="be-issues" hint="Ticket keys it is about or came from, comma-separated">
          <Input id="be-issues" value={issues()} onInput={(ev) => setIssues(ev.currentTarget.value)} placeholder="YT-12, DF-3" autocomplete="off" />
        </Field>
      </div>
      <Field label="Source" id="be-source" hint="Where it came from: a link, a ticket, a run, a conversation">
        <Input id="be-source" value={source()} onInput={(ev) => setSource(ev.currentTarget.value)} maxLength={500} placeholder="https://..." autocomplete="off" />
      </Field>
      <datalist id="be-users">
        <For each={store.users() ?? []}>{(u) => <option value={u.username} />}</For>
      </datalist>
      <MarkdownEditor id="be-body" label="Text" value={body()} onInput={setBody} />
      <Show when={e}>
        <Field label="Why" id="be-note" hint="What changed and why, kept with the revision (or the proposal)">
          <Input id="be-note" value={note()} onInput={(ev) => setNote(ev.currentTarget.value)} maxLength={1000} autocomplete="off" />
        </Field>
      </Show>
      <div class="flex justify-end gap-2">
        <Button onClick={() => props.onCancel()}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy()} disabled={!title().trim() || (!e && !writable().length)}>
          {e ? (willPropose() ? 'Propose edit' : 'Save') : 'Save entry'}
        </Button>
      </div>
    </form>
  );
}

export function BrainNew() {
  const [sp] = useSearchParams<{ space?: string; type?: string; folder?: string }>();
  const [ovRes] = createResource(() => brain.overview());
  const ov = safe(ovRes);
  const t = () => (WRITTEN_TYPES.includes(sp.type as EntryType) ? (sp.type as EntryType) : 'page');
  const back = () => `/brain?${sp.space && sp.space !== COMPANY ? `space=${enc(sp.space)}&` : ''}section=${SECTION_OF[t()]}`;
  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A href={back()} class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> Brain
          </A>
        }
        title="New entry"
      />
      <div class="mt-5 max-w-3xl">
        <Show when={ov.error}>
          <ErrorBox error={ov.error} />
        </Show>
        <Show when={ov()} fallback={<Show when={!ov.error}><Skeleton rows={3} /></Show>}>
          <Show when={ov()!.spaces.some((s) => s.can_write)} fallback={<ErrorBox error={new Error('You can save entries where you have the developer role (the Company space: a developer on any project).')} />}>
            <EntryForm spaces={ov()!.spaces} space={sp.space ?? COMPANY} type={t()} folder={sp.folder} onSaved={() => undefined} onCancel={() => history.back()} />
          </Show>
        </Show>
      </div>
    </div>
  );
}
