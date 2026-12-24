// Skills: instructions agents load when a task matches the description. Global skills (administrators) and project
// skills (that project's managers, and its developers where edits are direct); `dfly sync` writes them into each agent's skill folder. A skill is for everyone or
// for some functions (lead, web...); always-load skills (briefs) are read at session start. This page shows every skill
// you can read, whoever it is for.
import { For, Show, createMemo, createResource, createSignal } from 'solid-js';
import { A, useNavigate, useParams, useSearchParams } from '@solidjs/router';
import { Archive, ArchiveRestore, ChevronLeft, ChevronRight, FileText, Pencil, Plus, Sparkles } from 'lucide-solid';
import { ApiError, FUNCTION_NAME, SKILL_NAME, api, enc, type Skill, type SkillRevision } from '../lib/api';
import { brain } from '../lib/brain';
import { ago, dateTime, plural } from '../lib/format';
import { can, now, store, toast } from '../lib/store';
import { safe } from '../lib/resource';
import { Markdown } from '../components/Markdown';
import { RevisionHistory, TagField } from '../components/knowledge/KnowledgeBits';
import { ProposedChanges } from '../components/proposals/ProposalBits';
import { Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Segmented, Select, SelectChip, Skeleton, TextArea, cx } from '../components/ui';

/**
 * Where I may create skills: "" for global (administrators), or project keys I manage, plus those whose edits are direct
 * where I am a developer (from the Brain's overview).
 */
function writableScopes(direct: string[] = []): { value: string; label: string }[] {
  const me = store.me();
  const out: { value: string; label: string }[] = [];
  if (me?.is_admin && me.scopes.includes('admin') && me.scopes.includes('write')) out.push({ value: '', label: 'Global (every project)' });
  for (const p of store.projects() ?? []) if (can(p.key, 'manager') || (direct.includes(p.key) && can(p.key, 'developer'))) out.push({ value: p.key, label: `${p.key} · ${p.name}` });
  return out;
}

/** Projects whose developers edit skills directly. */
function directProjects() {
  const [res] = createResource(() => brain.overview().then((o) => o.spaces.filter((s) => s.knowledge_edits === 'direct').map((s) => s.space)));
  return safe(res);
}

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));

/** Who a skill is for (its audience, or everyone) and whether it is a brief. */
export function SkillAudience(props: { audience: string[]; alwaysLoad: boolean; class?: string }) {
  return (
    <span class={cx('flex shrink-0 flex-wrap items-center justify-end gap-1', props.class)} aria-label={props.audience.length ? `For ${props.audience.join(', ')}` : 'For everyone'}>
      <Show when={props.alwaysLoad}>
        <span class="rounded-full bg-accent px-2 py-0.5 text-xs font-medium text-on-accent">Always load</span>
      </Show>
      <Show when={props.audience.length} fallback={<span class="rounded-full bg-fill px-2 py-0.5 text-xs text-ink-3">Everyone</span>}>
        <For each={props.audience}>{(f) => <span class="rounded-full bg-accent-soft px-2 py-0.5 font-mono text-xs text-accent-text">{f}</span>}</For>
      </Show>
    </span>
  );
}

/** Comma-separated functions to a clean list. */
const splitFunctions = (v: string) => [...new Set(v.toLowerCase().split(',').map((x) => x.trim()).filter(Boolean))];

function SkillRow(props: { skill: Skill }) {
  return (
    <A href={`/skills/${props.skill.id}`} class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill/60">
      <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text">
        <Sparkles class="size-4.5" aria-hidden="true" />
      </span>
      <span class="min-w-0 flex-1">
        <span class="flex items-center gap-2">
          <span class="truncate font-mono text-[15px] font-medium">{props.skill.name}</span>
          <Show when={props.skill.archived}>
            <span class="rounded-full bg-fill px-2 py-0.5 text-xs text-ink-3">Archived</span>
          </Show>
        </span>
        <span class="block truncate text-sm text-ink-3">
          {props.skill.description}
          <For each={props.skill.tags ?? []}>{(t) => <span> #{t}</span>}</For>
        </span>
      </span>
      <SkillAudience audience={props.skill.audience ?? []} alwaysLoad={!!props.skill.always_load} class="hidden sm:flex" />
      <span class="hidden w-44 shrink-0 text-right text-xs text-ink-3 sm:block">
        r{props.skill.revision} · {ago(props.skill.updated_at, now())}
        <Show when={props.skill.usage}>
          {(u) => (
            <span class="block" title={u().last_loaded_at ? `Last loaded by ${u().last_loaded_by} ${ago(u().last_loaded_at!, now())}` : 'Not loaded yet'}>
              {plural(u().loads_7d, 'load')} in 7 days · {u().loads_30d} in 30
            </span>
          )}
        </Show>
      </span>
      <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

export function Skills() {
  const [showArchived, setShowArchived] = createSignal<'active' | 'archived'>('active');
  const [res] = createResource(showArchived, (a) => api.get<{ skills: Skill[]; can_write_global: boolean }>('/skills', { audience: 'all', archived: a === 'archived' ? true : undefined }));
  const data = safe(res);
  const [params, setParams] = useSearchParams<{ project?: string; tag?: string; for?: string }>();
  const direct = directProjects();
  const inView = () => (data()?.skills ?? []).filter((s) => (showArchived() === 'archived' ? s.archived : true));
  const skills = () => inView().filter((s) => (!params.tag || s.tags?.includes(params.tag)) && (!params.for || !s.audience?.length || s.audience.includes(params.for)));
  const filterOpts = (any: string, cur: string | undefined, all: string[], label: (v: string) => string) => [
    { value: '', label: any }, ...[...new Set([...(cur ? [cur] : []), ...all])].sort().map((v) => ({ value: v, label: label(v) })),
  ];
  const tagOpts = () => filterOpts('Any tag', params.tag, inView().flatMap((s) => s.tags ?? []), (t) => `#${t}`);
  const fnOpts = () => filterOpts('Any function', params.for, inView().flatMap((s) => s.audience ?? []), (f) => `For ${f}`);
  /** One group per project that has skills, by key, then the skills not tied to a project (key ""). Briefs first. */
  const groups = createMemo(() => {
    const out = new Map<string, Skill[]>();
    for (const s of skills()) {
      const k = s.project ?? '';
      if (!out.has(k)) out.set(k, []);
      out.get(k)!.push(s);
    }
    for (const list of out.values()) list.sort((x, y) => Number(!!y.always_load) - Number(!!x.always_load) || x.name.localeCompare(y.name));
    return [...out.entries()].sort(([x], [y]) => (x === '' ? 1 : y === '' ? -1 : x.localeCompare(y)));
  });
  const projectName = (key: string) => (store.projects() ?? []).find((p) => p.key === key)?.name;
  const groupTitle = (key: string) => (key ? (projectName(key) ? `${projectName(key)} · ${key}` : key) : 'Every project');
  /** The picker's value for the group of skills not tied to a project. */
  const SHARED = 'none';
  const picked = () => params.project ?? '';
  const shown = () => groups().filter(([k]) => !picked() || (picked() === SHARED ? k === '' : k === picked()));
  const projectOpts = () => [
    { value: '', label: 'All skills' },
    ...groups().map(([k, list]) => ({ value: k || SHARED, label: `${k ? groupTitle(k) : 'Every project (no project)'} (${list.length})` })),
  ];
  return (
    <div class="animate-page">
      <PageHeader
        title="Skills"
        subtitle={data() ? plural(skills().length, showArchived() === 'archived' ? 'archived skill' : 'skill') : ' '}
        actions={
          <Show when={writableScopes(direct()).length}>
            <A href="/skills/new" class="inline-flex h-9 items-center gap-1.5 rounded-full bg-accent px-3.5 text-[15px] font-medium text-on-accent hover:bg-accent-hover">
              <Plus class="size-4" aria-hidden="true" /> New skill
            </A>
          </Show>
        }
      >
        <Segmented
          class="mt-3"
          label="Show"
          options={[
            { value: 'active', label: 'Active' },
            { value: 'archived', label: 'Archived' },
          ]}
          value={showArchived()}
          onChange={setShowArchived}
        />
      </PageHeader>
      <div class="mt-5 flex flex-col gap-6">
        <p class="max-w-2xl px-1 text-[15px] leading-relaxed text-ink-2">
          Agents load a skill when its description matches the task. Skills are grouped by project. Skills under Every project apply everywhere; a project skill with the same name replaces
          the global one there. A skill is for everyone, or for members with one of its functions (lead, web...); always-load skills are briefs agents read at the
          start of every session. Agents get the skills for them over MCP, and <code class="font-mono text-[13px]">dfly sync</code> writes them into each agent's skill folder.
        </p>
        <Show when={data.error}>
          <ErrorBox error={data.error} />
        </Show>
        <ProposedChanges />
        <Show when={data()} fallback={<Show when={!data.error}><Skeleton rows={3} /></Show>}>
          <Show when={groups().length > 1 || picked() || tagOpts().length > 1 || fnOpts().length > 1}>
            <div class="-mb-2 flex flex-wrap items-center gap-2" data-testid="skill-filters">
              <Show when={groups().length > 1 || picked()}>
                <SelectChip label="Project" value={picked()} options={projectOpts()} onChange={(v) => setParams({ project: v || undefined })} />
              </Show>
              <Show when={tagOpts().length > 1}>
                <SelectChip label="Tag" value={params.tag ?? ''} options={tagOpts()} onChange={(v) => setParams({ tag: v || undefined })} />
              </Show>
              <Show when={fnOpts().length > 1}>
                <SelectChip label="For" value={params.for ?? ''} options={fnOpts()} onChange={(v) => setParams({ for: v || undefined })} />
              </Show>
            </div>
          </Show>
          <Show
            when={skills().length}
            fallback={
              <Group>
                <EmptyState
                  icon={<Sparkles class="size-7" aria-hidden="true" />}
                  title={params.tag || params.for ? 'No skills match' : showArchived() === 'archived' ? 'No archived skills' : 'No skills yet'}
                  body={params.tag || params.for ? 'Take a filter off to see more.' : writableScopes(direct()).length ? 'Write down how your agents should do a recurring task, once, for every agent.' : 'Administrators and project managers can add skills.'}
                />
              </Group>
            }
          >
            <For each={shown()}>
              {([key, list]) => (
                <div data-skill-group={key || 'none'}>
                  <Group
                    title={groupTitle(key)}
                    action={<span class="text-[13px] text-ink-3">{plural(list.length, 'skill')}</span>}
                    footer={key ? undefined : 'Not tied to one project: agents on every project get these, unless a project has a skill of the same name.'}
                  >
                    <For each={list}>{(s) => <SkillRow skill={s} />}</For>
                  </Group>
                </div>
              )}
            </For>
            <Show when={picked() && !shown().length}>
              <Group>
                <EmptyState icon={<Sparkles class="size-7" aria-hidden="true" />} title="No skills here" body="Nothing in this group. Pick All skills to see the rest." />
              </Group>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  );
}

/** Create or edit form. */
function SkillForm(props: { skill?: Skill; project?: string; direct?: string[]; onSaved: (s: Skill) => void; onCancel: () => void }) {
  const scopes = writableScopes(props.direct);
  const [name, setName] = createSignal(props.skill?.name ?? '');
  const [scope, setScope] = createSignal(props.skill ? (props.skill.project ?? '') : scopes.some((s) => s.value === props.project) ? props.project! : (scopes[0]?.value ?? ''));
  const [description, setDescription] = createSignal(props.skill?.description ?? '');
  const [body, setBody] = createSignal(props.skill?.body ?? '');
  const [audience, setAudience] = createSignal((props.skill?.audience ?? []).join(', '));
  const [tags, setTags] = createSignal((props.skill?.tags ?? []).join(', '));
  const [reason, setReason] = createSignal('');
  const [alwaysLoad, setAlwaysLoad] = createSignal(!!props.skill?.always_load);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const nameError = () => (name() && !SKILL_NAME.test(name()) ? 'Lowercase letters, digits and single hyphens, e.g. release-checklist' : undefined);
  const audienceError = () => {
    const bad = splitFunctions(audience()).filter((f) => !FUNCTION_NAME.test(f));
    return bad.length ? `Not a function name: ${bad.join(', ')}. Use lowercase letters, digits and hyphens.` : undefined;
  };
  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = props.skill
        ? await api.patch<Skill>(`/skills/${props.skill.id}`, { description: description().trim(), body: body(), audience: splitFunctions(audience()), always_load: alwaysLoad(), tags: splitFunctions(tags()), reason: reason().trim() || undefined, expected_revision: props.skill.revision })
        : await api.post<Skill>('/skills', { name: name().trim(), description: description().trim(), body: body(), project: scope() || undefined, audience: splitFunctions(audience()), always_load: alwaysLoad(), tags: splitFunctions(tags()) });
      toast(props.skill ? `Saved ${s.name} (revision ${s.revision})` : `Created ${s.name}`);
      props.onSaved(s);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="flex flex-col gap-4" onSubmit={save} aria-label={props.skill ? 'Edit skill' : 'New skill'}>
      <Show when={error()}>
        <ErrorBox error={error()} />
      </Show>
      <Show when={!props.skill}>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Name" id="sk-name" hint="Becomes the skill's folder and slash-command name" error={nameError()}>
            <Input id="sk-name" value={name()} onInput={(e) => setName(e.currentTarget.value.toLowerCase())} placeholder="release-checklist" maxLength={64} required autocomplete="off" />
          </Field>
          <Field label="Applies to" id="sk-scope">
            <Select id="sk-scope" value={scope()} onChange={(e) => setScope(e.currentTarget.value)} options={scopes} />
          </Field>
        </div>
      </Show>
      <Field label="Description" id="sk-desc" hint="One line: what it does and when to use it. Agents decide whether to load the skill from this.">
        <Input id="sk-desc" value={description()} onInput={(e) => setDescription(e.currentTarget.value.replace(/[\r\n]+/g, ' '))} maxLength={1024} required placeholder="Use when cutting a release: version bump, changelog, tag" />
      </Field>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="For" id="sk-audience" hint="Functions it is for, comma-separated (e.g. lead, web). Empty: everyone." error={audienceError()}>
          <Input id="sk-audience" value={audience()} onInput={(e) => setAudience(e.currentTarget.value)} placeholder="Everyone" autocomplete="off" />
        </Field>
        <label class="flex items-start gap-3 self-center rounded-xl px-1 py-2" for="sk-always">
          <input id="sk-always" type="checkbox" class="mt-0.5 size-5 shrink-0 accent-[var(--df-accent)]" checked={alwaysLoad()} onChange={(e) => setAlwaysLoad(e.currentTarget.checked)} />
          <span>
            <span class="block text-[15px]">Always load</span>
            <span class="block text-xs text-ink-3">A brief: agents read it in full at the start of every session (dfly sync puts it in AGENTS.md)</span>
          </span>
        </label>
      </div>
      <TagField id="sk-tags" value={tags()} onInput={setTags} />
      <Field label="Instructions (Markdown)" id="sk-body">
        <TextArea id="sk-body" value={body()} onInput={(e) => setBody(e.currentTarget.value)} class="min-h-72 font-mono text-[14px]" placeholder={'# Release checklist\n\n1. ...'} />
      </Field>
      <Show when={props.skill}>
        <Field label="Why" id="sk-reason" hint="What changed and why, kept with the revision">
          <Input id="sk-reason" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} maxLength={1000} autocomplete="off" />
        </Field>
      </Show>
      <div class="flex justify-end gap-2">
        <Button onClick={() => props.onCancel()}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy()} disabled={!description().trim() || !!audienceError() || (!props.skill && (!name() || !!nameError() || !scopes.length))}>
          {props.skill ? 'Save' : 'Create skill'}
        </Button>
      </div>
    </form>
  );
}

export function SkillNew() {
  const [sp] = useSearchParams<{ project?: string }>();
  const navigate = useNavigate();
  const direct = directProjects();
  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A href={sp.project ? `/projects/${enc(sp.project)}?tab=agents` : '/skills'} class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> {sp.project ? sp.project : 'Skills'}
          </A>
        }
        title="New skill"
      />
      <div class="mt-5 max-w-3xl">
        <Show when={store.me() && store.projects() && (direct() || direct.error)} fallback={<Skeleton rows={3} />}>
          <Show when={writableScopes(direct()).length} fallback={<ErrorBox error={new Error('Only administrators and project managers can add skills, and developers where the project takes direct edits.')} />}>
            <SkillForm project={sp.project} direct={direct()} onSaved={(s) => navigate(`/skills/${s.id}`, { replace: true })} onCancel={() => history.back()} />
          </Show>
        </Show>
      </div>
    </div>
  );
}

export function SkillView() {
  const params = useParams<{ id: string }>();
  // track: false, so looking at a skill here doesn't count as an agent loading it.
  const [res, { mutate, refetch }] = createResource(() => params.id, (id) => api.get<Skill>(`/skills/${enc(id)}`, { track: false }));
  const skill = safe(res);
  const [editing, setEditing] = createSignal(false);
  const [showHistory, setShowHistory] = createSignal(false);
  const [revRes] = createResource(
    () => (showHistory() && skill() ? `${skill()!.id}:${skill()!.revision}` : null),
    () => api.get<{ revisions: SkillRevision[] }>(`/skills/${skill()!.id}/revisions`),
  );
  const revisions = safe(revRes);
  const [busy, setBusy] = createSignal(false);
  const setArchived = async (archived: boolean) => {
    const s = skill()!;
    setBusy(true);
    try {
      mutate(await api.patch<Skill>(`/skills/${s.id}`, { archived, expected_revision: s.revision }));
      toast(archived ? `Archived ${s.name}: agents stop getting it at their next sync` : `Restored ${s.name}`);
    } catch (e) {
      toast(errText(e), 'error');
      void refetch();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A href={skill()?.project ? `/projects/${skill()!.project}?tab=agents` : '/skills'} class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> {skill()?.project ?? 'Skills'}
          </A>
        }
        title={<span class="font-mono">{skill()?.name ?? 'Skill'}</span>}
        subtitle={
          skill() ? (
            <>
              {skill()!.scope === 'global' ? 'Global skill' : `${skill()!.project} skill`} · revision {skill()!.revision} · updated by {skill()!.updated_by} {ago(skill()!.updated_at, now())}
              {skill()!.archived ? ' · archived' : ''}
            </>
          ) : (
            ' '
          )
        }
        actions={
          <>
          <Show when={skill()?.can_edit && !editing()}>
            <Button size="sm" icon={<Pencil class="size-4" aria-hidden="true" />} onClick={() => setEditing(true)}>
              Edit
            </Button>
          </Show>
          <Show when={skill()?.can_archive && !editing()}>
            <Show
              when={skill()!.archived}
              fallback={
                <Button size="sm" variant="danger" busy={busy()} icon={<Archive class="size-4" aria-hidden="true" />} onClick={() => setArchived(true)}>
                  Archive
                </Button>
              }
            >
              <Button size="sm" busy={busy()} icon={<ArchiveRestore class="size-4" aria-hidden="true" />} onClick={() => setArchived(false)}>
                Restore
              </Button>
            </Show>
          </Show>
          </>
        }
      />
      <div class="mt-5 flex max-w-3xl flex-col gap-6">
        <Show when={skill.error}>
          <ErrorBox error={skill.error} />
        </Show>
        <Show when={skill()} fallback={<Show when={!skill.error}><Skeleton rows={4} /></Show>}>
          {(s) => (
            <Show
              when={!editing()}
              fallback={
                <SkillForm
                  skill={s()}
                  onSaved={(n) => {
                    mutate(n);
                    setEditing(false);
                  }}
                  onCancel={() => setEditing(false)}
                />
              }
            >
              <Show when={s().archived}>
                <p class="rounded-2xl bg-fill px-4 py-3 text-[15px] text-ink-2">Archived: agents no longer get this skill. Nothing is deleted; it can be restored.</p>
              </Show>
              <ProposedChanges skill={s().id} />
              <Group title="Description">
                <p class="px-4 py-3 text-[15px]">{s().description}</p>
              </Group>
              <Group title="Who gets it">
                <div class="flex flex-wrap items-center gap-3 px-4 py-3 text-[15px]">
                  <SkillAudience audience={s().audience ?? []} alwaysLoad={!!s().always_load} class="justify-start" />
                  <span class="text-ink-2">
                    {s().audience?.length ? `Members with one of these functions${s().scope === 'global' ? ' on a project' : ` on ${s().project}`}.` : 'Every agent and member.'}
                    {s().always_load ? ' Read in full at the start of every session.' : ' Loaded when its description matches the task.'}
                  </span>
                </div>
                <Show when={s().tags?.length}>
                  <p class="flex flex-wrap gap-1 px-4 pb-3" aria-label="Tags">
                    <For each={s().tags}>{(t) => <A href={`/skills?tag=${enc(t)}`} class="rounded-full bg-fill px-2 py-0.5 text-xs text-ink-2 hover:bg-fill-strong">#{t}</A>}</For>
                  </p>
                </Show>
                <Show when={s().usage}>
                  {(u) => (
                    <p class="px-4 pb-3 text-sm text-ink-3">
                      Loaded {plural(u().loads_7d, 'time')} in the last 7 days, {plural(u().loads_30d, 'time')} in 30 days
                      {u().last_loaded_at ? `; last by ${u().last_loaded_by} ${ago(u().last_loaded_at!, now())}` : ''}. Synced {plural(u().syncs_30d, 'time')} in 30 days.
                    </p>
                  )}
                </Show>
              </Group>
              <Group title="Instructions">
                <Show when={s().body?.trim()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No instructions yet</p>}>
                  <Markdown text={s().body!} class="px-4 py-4" />
                </Show>
              </Group>
              <Show when={s().files?.length}>
                <Group title="Files">
                  <For each={s().files}>{(f) => <SkillFileRow skill={s()} path={f.path} size={f.size} />}</For>
                </Group>
              </Show>
              <RevisionHistory
                kind="skill"
                id={s().id}
                title={s().name}
                current={s().revision}
                revisions={revisions()?.revisions.map((r) => ({
                  ...r,
                  extra: (
                    <>
                      {r.always_load ? ' · always load' : ''}
                      {r.audience?.length ? ` · for ${r.audience.join(', ')}` : ''}
                      {r.files?.length ? ` · ${plural(r.files.length, 'file')}` : ''}
                      <Show when={r.proposal}>
                        {' · '}
                        <A href={`/skills/proposals/${r.proposal!.id}`} class="text-accent-text hover:underline">
                          from proposal #{r.proposal!.id}
                          {r.proposal!.proposed_by ? ` by ${r.proposal!.proposed_by}` : ''}
                        </A>
                      </Show>
                    </>
                  ),
                }))}
                open={showHistory()}
                onToggle={() => setShowHistory(!showHistory())}
                created={`Created by ${s().created_by} on ${dateTime(s().created_at)}. Every revision is kept.`}
                canRevert={s().can_edit}
                onReverted={() => void refetch()}
              />
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}

/** One of a skill's files: opens to show its text. */
function SkillFileRow(props: { skill: Skill; path: string; size: number }) {
  const [open, setOpen] = createSignal(false);
  const [res] = createResource(
    () => (open() ? `${props.skill.id}:${props.skill.revision}:${props.path}` : null),
    () => api.get<{ content: string }>(`/skills/${props.skill.id}`, { file: props.path }),
  );
  const file = safe(res);
  return (
    <details class="px-4 py-2.5" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary class="flex cursor-pointer items-center gap-2 text-[15px]">
        <FileText class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate font-mono">{props.path}</span>
        <span class="text-xs text-ink-3">{props.size < 1024 ? `${props.size} B` : `${Math.round(props.size / 1024)} KB`}</span>
      </summary>
      <Show when={file()} fallback={<p class="mt-2 text-sm text-ink-3">{file.error ? errText(file.error) : 'Loading…'}</p>}>
        <pre class="mt-2 max-h-96 overflow-auto rounded-xl bg-fill p-3 text-[13px] whitespace-pre-wrap">{file()!.content}</pre>
      </Show>
    </details>
  );
}
