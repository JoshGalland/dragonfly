import { For, Show, createSignal } from 'solid-js';
import { A, useNavigate } from '@solidjs/router';
import { ChevronRight, FolderKanban, Plus, Sparkles } from 'lucide-solid';
import { api, type Project } from '../lib/api';
import { label, plural } from '../lib/format';
import { store, toast } from '../lib/store';
import { errText } from '../components/git/GitBits';
import { Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Sheet, Skeleton, TextArea } from '../components/ui';

/** A key from a name: its words' first letters, or its first letters, in capitals (e.g. "Yall Talk" → YT). */
function suggestKey(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const k = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '');
  return k.replace(/^[0-9]+/, '').slice(0, words.length > 1 ? 10 : 3);
}

/** Admins create a project here: a key, a name and an optional description. Everything else is on its Setup tab. */
function NewProjectSheet(props: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const [name, setName] = createSignal('');
  const [key, setKey] = createSignal<string | null>(null);
  const [description, setDescription] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const keyValue = () => key() ?? suggestKey(name());
  const valid = () => !!name().trim() && /^[A-Z][A-Z0-9]{1,9}$/.test(keyValue());
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!valid()) return;
    setBusy(true);
    try {
      const p = await api.post<Project>('/projects', { key: keyValue(), name: name().trim(), description: description().trim() });
      toast(`Created ${p.key} · ${p.name}`);
      store.refetchProjects();
      setName('');
      setKey(null);
      setDescription('');
      props.onClose();
      navigate(`/projects/${p.key}`);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="New project"
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form="new-project" variant="primary" busy={busy()} disabled={!valid()}>
            Create
          </Button>
        </>
      }
    >
      <form id="new-project" class="flex flex-col gap-4" onSubmit={submit}>
        <Field label="Name" id="np-name">
          <Input id="np-name" required maxLength={200} autocomplete="off" value={name()} onInput={(e) => setName(e.currentTarget.value)} />
        </Field>
        <Field label="Key" id="np-key" hint="2–10 capitals or digits, starting with a letter. Ticket numbers start with it (e.g. YT-12), and it can't be changed later.">
          <Input
            id="np-key"
            required
            autocomplete="off"
            spellcheck={false}
            maxLength={10}
            class="font-mono uppercase"
            value={keyValue()}
            onInput={(e) => setKey(e.currentTarget.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
          />
        </Field>
        <Field label="Description (optional)" id="np-desc">
          <TextArea id="np-desc" maxLength={5000} value={description()} onInput={(e) => setDescription(e.currentTarget.value)} />
        </Field>
        <p class="text-sm text-ink-3">You can link its repository, add people and set its workflow on the project's Setup tab afterwards.</p>
      </form>
    </Sheet>
  );
}

export function Projects() {
  const [creating, setCreating] = createSignal(false);
  return (
    <div class="animate-page">
      <PageHeader
        title="Projects"
        subtitle={store.projects() ? plural(store.projects()!.length, 'project') : ' '}
        actions={
          <div class="flex items-center gap-2">
            <Show when={store.me()?.is_admin}>
              <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
                <Plus class="size-4" aria-hidden="true" /> New project
              </Button>
            </Show>
            <A href="/skills" class="inline-flex h-9 items-center gap-1.5 rounded-full bg-fill px-3.5 text-[15px] font-medium hover:bg-fill-strong">
              <Sparkles class="size-4" aria-hidden="true" /> Skills
            </A>
          </div>
        }
      />
      <NewProjectSheet open={creating()} onClose={() => setCreating(false)} />
      <div class="mt-5">
        <Show when={store.projects.error}>
          <ErrorBox error={store.projects.error} />
        </Show>
        <Show when={store.projects()} fallback={<Skeleton rows={3} />}>
          <Show
            when={store.projects()!.length}
            fallback={
              <Group>
                <EmptyState
                  icon={<FolderKanban class="size-7" aria-hidden="true" />}
                  title="You're not on any projects yet"
                  body="An admin can add you with: dragonfly set-role <you> <PROJECT> developer"
                />
              </Group>
            }
          >
            <Group>
              <For each={store.projects()}>
                {(p) => (
                  <A href={`/projects/${p.key}`} class="flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-fill/60">
                    <span class="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft font-mono text-[13px] font-semibold text-accent-text">
                      {p.key}
                    </span>
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-[15px] font-medium">
                        {p.name}
                        <Show when={p.archived}>
                          <span class="ml-2 rounded-full bg-fill px-2 py-0.5 text-xs font-normal text-ink-3">Archived</span>
                        </Show>
                      </span>
                      <span class="block truncate text-sm text-ink-3">
                        {p.parent ? `Part of ${p.parent} · ` : ''}
                        {label(p.your_role)}
                        {p.description ? ` · ${p.description}` : ''}
                      </span>
                    </span>
                    <span class="text-right">
                      <span class="block text-[17px] font-semibold tabular-nums">{p.open_issues}</span>
                      <span class="block text-xs text-ink-3">open</span>
                    </span>
                    <ChevronRight class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                  </A>
                )}
              </For>
            </Group>
          </Show>
        </Show>
      </div>
    </div>
  );
}
