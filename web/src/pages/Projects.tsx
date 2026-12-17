import { For, Show } from 'solid-js';
import { A } from '@solidjs/router';
import { ChevronRight, FolderKanban, Sparkles } from 'lucide-solid';
import { label, plural } from '../lib/format';
import { store } from '../lib/store';
import { EmptyState, ErrorBox, Group, PageHeader, Skeleton } from '../components/ui';

export function Projects() {
  return (
    <div class="animate-page">
      <PageHeader
        title="Projects"
        subtitle={store.projects() ? plural(store.projects()!.length, 'project') : ' '}
        actions={
          <A href="/skills" class="inline-flex h-9 items-center gap-1.5 rounded-full bg-fill px-3.5 text-[15px] font-medium hover:bg-fill-strong">
            <Sparkles class="size-4" aria-hidden="true" /> Skills
          </A>
        }
      />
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
