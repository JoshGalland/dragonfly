// Skills: instructions agents load when a task matches the description. Global skills (administrators) and project
// skills (that project's managers); `dfly sync` writes them into each agent's skill folder.
import { For, Show, createMemo, createResource, createSignal } from 'solid-js';
import { A, useNavigate, useParams, useSearchParams } from '@solidjs/router';
import { Archive, ArchiveRestore, ChevronLeft, ChevronRight, History, Pencil, Plus, Sparkles } from 'lucide-solid';
import { ApiError, SKILL_NAME, api, enc, type Skill, type SkillRevision } from '../lib/api';
import { ago, dateTime, plural } from '../lib/format';
import { can, now, store, toast } from '../lib/store';
import { safe } from '../lib/resource';
import { Markdown } from '../components/Markdown';
import { Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Segmented, Select, Skeleton, TextArea, cx } from '../components/ui';

/** Where I may create skills: "" for global (administrators), or project keys I manage. */
function writableScopes(): { value: string; label: string }[] {
  const me = store.me();
  const out: { value: string; label: string }[] = [];
  if (me?.is_admin && me.scopes.includes('admin') && me.scopes.includes('write')) out.push({ value: '', label: 'Global (every project)' });
  for (const p of store.projects() ?? []) if (can(p.key, 'manager')) out.push({ value: p.key, label: `${p.key} · ${p.name}` });
  return out;
}

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));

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
        <span class="block truncate text-sm text-ink-3">{props.skill.description}</span>
      </span>
      <span class="hidden shrink-0 text-xs text-ink-3 sm:block">
        r{props.skill.revision} · {ago(props.skill.updated_at, now())}
      </span>
      <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

export function Skills() {
  const [showArchived, setShowArchived] = createSignal<'active' | 'archived'>('active');
  const [res] = createResource(showArchived, (a) => api.get<{ skills: Skill[]; can_write_global: boolean }>('/skills', { archived: a === 'archived' ? true : undefined }));
  const data = safe(res);
  const skills = () => (data()?.skills ?? []).filter((s) => (showArchived() === 'archived' ? s.archived : true));
  const groups = createMemo(() => {
    const out = new Map<string, Skill[]>();
    for (const s of skills()) {
      const k = s.project ?? '';
      if (!out.has(k)) out.set(k, []);
      out.get(k)!.push(s);
    }
    return [...out.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  });
  return (
    <div class="animate-page">
      <PageHeader
        title="Skills"
        subtitle={data() ? plural(skills().length, showArchived() === 'archived' ? 'archived skill' : 'skill') : ' '}
        actions={
          <Show when={writableScopes().length}>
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
          Agents load a skill when its description matches the task. Global skills apply to every project; a project skill with the same name replaces
          the global one there. Agents get them over MCP, and <code class="font-mono text-[13px]">dfly sync</code> writes them into each agent's skill folder.
        </p>
        <Show when={data.error}>
          <ErrorBox error={data.error} />
        </Show>
        <Show when={data()} fallback={<Show when={!data.error}><Skeleton rows={3} /></Show>}>
          <Show
            when={skills().length}
            fallback={
              <Group>
                <EmptyState
                  icon={<Sparkles class="size-7" aria-hidden="true" />}
                  title={showArchived() === 'archived' ? 'No archived skills' : 'No skills yet'}
                  body={writableScopes().length ? 'Write down how your agents should do a recurring task, once, for every agent.' : 'Administrators and project managers can add skills.'}
                />
              </Group>
            }
          >
            <For each={groups()}>
              {([key, list]) => (
                <Group title={key ? `${key} skills` : 'Global skills'}>
                  <For each={list}>{(s) => <SkillRow skill={s} />}</For>
                </Group>
              )}
            </For>
          </Show>
        </Show>
      </div>
    </div>
  );
}

/** Create or edit form. */
function SkillForm(props: { skill?: Skill; project?: string; onSaved: (s: Skill) => void; onCancel: () => void }) {
  const scopes = writableScopes();
  const [name, setName] = createSignal(props.skill?.name ?? '');
  const [scope, setScope] = createSignal(props.skill ? (props.skill.project ?? '') : scopes.some((s) => s.value === props.project) ? props.project! : (scopes[0]?.value ?? ''));
  const [description, setDescription] = createSignal(props.skill?.description ?? '');
  const [body, setBody] = createSignal(props.skill?.body ?? '');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const nameError = () => (name() && !SKILL_NAME.test(name()) ? 'Lowercase letters, digits and single hyphens, e.g. release-checklist' : undefined);
  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = props.skill
        ? await api.patch<Skill>(`/skills/${props.skill.id}`, { description: description().trim(), body: body(), expected_revision: props.skill.revision })
        : await api.post<Skill>('/skills', { name: name().trim(), description: description().trim(), body: body(), project: scope() || undefined });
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
      <Field label="Instructions (Markdown)" id="sk-body">
        <TextArea id="sk-body" value={body()} onInput={(e) => setBody(e.currentTarget.value)} class="min-h-72 font-mono text-[14px]" placeholder={'# Release checklist\n\n1. ...'} />
      </Field>
      <div class="flex justify-end gap-2">
        <Button onClick={() => props.onCancel()}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy()} disabled={!description().trim() || (!props.skill && (!name() || !!nameError() || !scopes.length))}>
          {props.skill ? 'Save' : 'Create skill'}
        </Button>
      </div>
    </form>
  );
}

export function SkillNew() {
  const [sp] = useSearchParams<{ project?: string }>();
  const navigate = useNavigate();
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
        <Show when={store.me() && store.projects()} fallback={<Skeleton rows={3} />}>
          <Show when={writableScopes().length} fallback={<ErrorBox error={new Error('Only administrators and project managers can add skills.')} />}>
            <SkillForm project={sp.project} onSaved={(s) => navigate(`/skills/${s.id}`, { replace: true })} onCancel={() => history.back()} />
          </Show>
        </Show>
      </div>
    </div>
  );
}

export function SkillView() {
  const params = useParams<{ id: string }>();
  const [res, { mutate, refetch }] = createResource(() => params.id, (id) => api.get<Skill>(`/skills/${enc(id)}`));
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
          <Show when={skill()?.can_edit && !editing()}>
            <Button size="sm" icon={<Pencil class="size-4" aria-hidden="true" />} onClick={() => setEditing(true)}>
              Edit
            </Button>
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
              <Group title="Description">
                <p class="px-4 py-3 text-[15px]">{s().description}</p>
              </Group>
              <Group title="Instructions">
                <Show when={s().body?.trim()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No instructions yet</p>}>
                  <Markdown text={s().body!} class="px-4 py-4" />
                </Show>
              </Group>
              <Group
                title="History"
                action={
                  <Button size="sm" variant="plain" icon={<History class="size-4" aria-hidden="true" />} onClick={() => setShowHistory(!showHistory())}>
                    {showHistory() ? 'Hide' : `Show ${plural(s().revision, 'revision')}`}
                  </Button>
                }
              >
                <Show when={showHistory()} fallback={<p class="px-4 py-3 text-sm text-ink-3">Created by {s().created_by} on {dateTime(s().created_at)}. Every revision is kept.</p>}>
                  <Show when={revisions()} fallback={<p class="px-4 py-3 text-sm text-ink-3">Loading…</p>}>
                    <For each={revisions()!.revisions}>
                      {(r) => (
                        <details class="px-4 py-2.5">
                          <summary class={cx('cursor-pointer text-[15px]', r.archived && 'text-ink-3')}>
                            Revision {r.revision} · {r.edited_by} · {dateTime(r.edited_at)}
                            {r.archived ? ' · archived' : ''}
                          </summary>
                          <p class="mt-2 text-sm text-ink-2">{r.description}</p>
                          <pre class="mt-2 max-h-80 overflow-auto rounded-xl bg-fill p-3 text-[13px] whitespace-pre-wrap">{r.body}</pre>
                        </details>
                      )}
                    </For>
                  </Show>
                </Show>
              </Group>
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
