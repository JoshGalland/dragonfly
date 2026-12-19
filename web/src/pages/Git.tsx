import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { Archive, ChevronRight, Download, File, FileCode, Folder, GitBranch, GitCommitHorizontal, GitPullRequest, Search, Settings, X } from 'lucide-solid';
import { api, git, type GitBranch as Branch, type GitCommit, type Repo, type TreeEntry } from '../lib/api';
import { currentToken } from '../lib/auth';
import { ago, dateTime, plural } from '../lib/format';
import { safe } from '../lib/resource';
import { can, now, store, toast } from '../lib/store';
import { Button, EmptyState, ErrorBox, Group, Input, PageHeader, Segmented, SelectChip, Skeleton, StatusPill, Spinner, cx } from '../components/ui';
import { Markdown } from '../components/Markdown';
import { ChangeRow, ChangeStateBadge, DiffFile, OutLink, Sha, errText } from '../components/git/GitBits';

type Tab = 'changes' | 'branches' | 'commits' | 'files';
const TABS: { value: Tab; label: string }[] = [
  { value: 'changes', label: 'Changes' },
  { value: 'branches', label: 'Branches' },
  { value: 'commits', label: 'Commits' },
  { value: 'files', label: 'Files' },
];
type Filter = 'mine' | 'active' | 'merged' | 'closed';
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'mine', label: 'Waiting on me' },
  { value: 'active', label: 'Active' },
  { value: 'merged', label: 'Merged' },
  { value: 'closed', label: 'Closed' },
];

type Params = { project?: string; repo?: string; tab?: string; state?: string; q?: string; ref?: string; path?: string; file?: string };

/**
 * The Git tab: one project's repo as changes (pull requests), branches, commits and files.
 * ?project=KEY&repo=ID&tab=changes|branches|commits|files, plus state/q (changes), ref, path (folder) and file.
 */
export function Git() {
  const [params, setParams] = useSearchParams<Params>();
  const projects = () => (store.projects() ?? []).filter((p) => !p.archived);
  const projectKey = () => params.project || projects()[0]?.key || '';
  const tab = (): Tab => (TABS.some((t) => t.value === params.tab) ? (params.tab as Tab) : 'changes');
  const [reposRes] = createResource(() => projectKey() || undefined, (k) => git.repos(k));
  const repos = safe(reposRes);
  const repo = (): Repo | undefined => {
    const list = repos()?.repos ?? [];
    return list.find((r) => String(r.id) === params.repo) ?? list[0];
  };

  return (
    <div class="animate-page">
      <PageHeader
        title="Git"
        subtitle={repo() ? <span class="font-mono">{repo()!.full_name}</span> : 'Changes, branches, commits and files'}
        actions={
          <Show when={store.me()?.is_admin}>
            <A href="/git/admin" class="inline-flex h-8 items-center gap-1.5 rounded-full bg-fill px-3 text-[13px] font-medium text-ink hover:bg-fill-strong">
              <Settings class="size-3.5" aria-hidden="true" />
              <span class="hidden sm:inline">Git admin</span>
              <span class="sr-only sm:hidden">Git admin</span>
            </A>
          </Show>
        }
      >
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <SelectChip
            label="Project"
            value={projectKey()}
            options={projects().map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))}
            onChange={(v) => setParams({ project: v, repo: undefined, ref: undefined, path: undefined, file: undefined })}
          />
          <Show when={(repos()?.repos.length ?? 0) > 1}>
            <SelectChip
              label="Repo"
              value={String(repo()?.id ?? '')}
              options={(repos()?.repos ?? []).map((r) => ({ value: String(r.id), label: r.name }))}
              onChange={(v) => setParams({ repo: v, ref: undefined, path: undefined, file: undefined })}
            />
          </Show>
        </div>
        <Show when={repo()}>
          <Segmented
            class="mt-3 w-full sm:w-auto"
            label="Section"
            options={TABS}
            value={tab()}
            onChange={(v) => setParams({ tab: v === 'changes' ? undefined : v, path: undefined, file: undefined }, { replace: true })}
          />
        </Show>
      </PageHeader>

      <div class="mt-5">
        <Show when={repos.error}>
          <ErrorBox error={repos.error} />
        </Show>
        <Show when={!projectKey() && store.projects()}>
          <Group>
            <EmptyState icon={<GitBranch class="size-7" aria-hidden="true" />} title="No projects yet" body="Git shows a project's repository once you are a member of one." />
          </Group>
        </Show>
        <Show when={repos()} fallback={<Show when={!repos.error && projectKey()}><Skeleton rows={5} /></Show>}>
          {(list) => (
            <Show when={repo()} fallback={<NoRepo project={projectKey()} connected={list().connected} />}>
              {(r) => (
                <Switch>
                  <Match when={tab() === 'changes'}>
                    <Changes project={projectKey()} repo={r()} multi={list().repos.length > 1} />
                  </Match>
                  <Match when={tab() === 'branches'}>
                    <Branches repo={r()} />
                  </Match>
                  <Match when={tab() === 'commits'}>
                    <Commits repo={r()} />
                  </Match>
                  <Match when={tab() === 'files'}>
                    <Files repo={r()} />
                  </Match>
                </Switch>
              )}
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}

function NoRepo(props: { project: string; connected: boolean }) {
  const manager = () => can(props.project, 'manager');
  return (
    <Group>
      <EmptyState
        icon={<GitBranch class="size-7" aria-hidden="true" />}
        title={`${props.project} has no repo linked`}
        body={
          !props.connected
            ? store.me()?.is_admin
              ? 'Connect GitHub first, then link a repository from the project’s setup.'
              : 'No git host is connected yet. An administrator connects GitHub, then a project manager links a repository.'
            : manager()
              ? 'Link a GitHub repository in the project’s setup to see its changes, branches and files here.'
              : 'A project manager links a repository in the project’s setup.'
        }
        action={
          <Show
            when={!props.connected && store.me()?.is_admin}
            fallback={
              <Show when={manager()}>
                <A href={`/projects/${encodeURIComponent(props.project)}?tab=team`} class="inline-flex h-10 items-center rounded-full bg-accent px-4 text-[15px] font-medium text-on-accent hover:bg-accent-hover">
                  Open project setup
                </A>
              </Show>
            }
          >
            <A href="/git/admin" class="inline-flex h-10 items-center rounded-full bg-accent px-4 text-[15px] font-medium text-on-accent hover:bg-accent-hover">
              Connect GitHub
            </A>
          </Show>
        }
      />
    </Group>
  );
}

// ------------------------------------------------------------------ changes

function Changes(props: { project: string; repo: Repo; multi: boolean }) {
  const [params, setParams] = useSearchParams<Params>();
  const filter = (): Filter => (FILTERS.some((f) => f.value === params.state) ? (params.state as Filter) : 'active');
  const [q, setQ] = createSignal(params.q ?? '');
  const [res] = createResource(
    () => ({ project: props.project, repo: props.multi ? props.repo.id : undefined, f: filter(), q: params.q ?? '' }),
    (k) => git.changes({ project: k.project, repo: k.repo, state: k.f === 'mine' ? 'active' : k.f, waiting_on: k.f === 'mine' ? 'me' : undefined, q: k.q || undefined }),
  );
  const changes = safe(res);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const search = (v: string) => {
    setQ(v);
    clearTimeout(timer);
    timer = setTimeout(() => setParams({ q: v.trim() || undefined }, { replace: true }), 300);
  };
  const emptyText = () =>
    filter() === 'mine'
      ? { title: 'Nothing waiting on you', body: 'Changes you are reviewing, and your own changes with failing checks or conflicts, show up here.' }
      : filter() === 'active'
        ? { title: 'No open changes', body: 'A change opens when someone asks to merge a ticket’s branch (dfly git open, or open_change).' }
        : { title: `No ${filter()} changes`, body: undefined };
  return (
    <div class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center gap-2">
        <Segmented label="Show" size="sm" options={FILTERS} value={filter()} onChange={(v) => setParams({ state: v === 'active' ? undefined : v })} />
        <label class="relative ml-auto w-full sm:w-64">
          <span class="sr-only">Search changes</span>
          <Search class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          <Input type="search" class="h-9! pl-9" placeholder="Title or branch" value={q()} onInput={(e) => search(e.currentTarget.value)} />
        </label>
      </div>
      <Show when={changes.error}>
        <ErrorBox error={changes.error} />
      </Show>
      <Show when={changes.latest} fallback={<Show when={!changes.error}><Skeleton rows={4} /></Show>}>
        {(d) => (
          <Group>
            <For
              each={d().changes}
              fallback={<EmptyState icon={<GitPullRequest class="size-7" aria-hidden="true" />} title={emptyText().title} body={emptyText().body} />}
            >
              {(c) => <ChangeRow change={c} showRepo={props.multi} />}
            </For>
          </Group>
        )}
      </Show>
    </div>
  );
}

// ------------------------------------------------------------------ branches

function useBranches(repo: () => Repo) {
  const [res, { refetch }] = createResource(() => repo().id, (id) => git.branches(id));
  return { branches: safe(res), refetch };
}

function Branches(props: { repo: Repo }) {
  const { branches, refetch } = useBranches(() => props.repo);
  const [busy, setBusy] = createSignal<string | null>(null);
  const developer = () => can(props.repo.project, 'developer');
  const issueBranches = () => (branches()?.branches ?? []).filter((b) => b.issue || b.default);
  const other = () => (branches()?.branches ?? []).filter((b) => !b.issue && !b.default);
  const archive = async (b: Branch) => {
    setBusy(b.name);
    try {
      await api.post(`/repos/${props.repo.id}/branches/archive`, { branch: b.name });
      toast(`Archived ${b.name}`);
      void refetch();
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const Row = (p: { b: Branch }) => (
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3" data-branch={p.b.name}>
      <GitBranch class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
      <span class="min-w-0 flex-1">
        <span class="flex flex-wrap items-center gap-2">
          <A href={`/git?project=${encodeURIComponent(props.repo.project)}&repo=${props.repo.id}&tab=commits&ref=${encodeURIComponent(p.b.name)}`} class="truncate font-mono text-[13.5px] font-medium hover:underline">
            {p.b.name}
          </A>
          <Show when={p.b.default}>
            <span class="rounded-full bg-fill px-2 py-0.5 text-[11px] font-medium text-ink-2">Default</span>
          </Show>
          <Show when={p.b.flags.includes('issue_done')}>
            <span class="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-400/15 dark:text-amber-300">Ticket done</span>
          </Show>
          <Show when={p.b.flags.includes('unclaimed') && p.b.issue?.status !== 'review'}>
            <span class="rounded-full bg-fill px-2 py-0.5 text-[11px] font-medium text-ink-2">Nobody working on it</span>
          </Show>
        </span>
        <Show when={p.b.issue}>
          {(i) => (
            <span class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-3">
              <A href={`/issues/${i().key}`} class="font-mono text-ink-2 hover:underline">
                {i().key}
              </A>
              <span class="max-w-[28ch] truncate sm:max-w-[48ch]">{i().summary}</span>
              <StatusPill status={i().status} class="h-5! px-2! text-[11px]!" />
              <Show when={i().claim_holder}>
                <span>· {i().claim_holder} is on it</span>
              </Show>
            </span>
          )}
        </Show>
      </span>
      <Sha sha={p.b.sha} class="hidden sm:inline" />
      <Show when={p.b.change}>
        {(c) => (
          <A href={`/git/changes/${c().id}`} class="inline-flex items-center gap-1.5 text-[13px] text-accent-text hover:underline">
            #{c().number} <ChangeStateBadge state={c().state} class="h-5! text-[11px]!" />
          </A>
        )}
      </Show>
      <Show when={developer() && p.b.flags.includes('issue_done') && !p.b.default}>
        <Button size="sm" variant="secondary" busy={busy() === p.b.name} onClick={() => void archive(p.b)} icon={<Archive class="size-3.5" aria-hidden="true" />}>
          Archive
        </Button>
      </Show>
    </div>
  );
  return (
    <div class="flex flex-col gap-6">
      <Show when={branches.error}>
        <ErrorBox error={branches.error} />
      </Show>
      <Show when={branches()} fallback={<Show when={!branches.error}><Skeleton rows={4} /></Show>}>
        <Group title="Branches" footer="Archiving keeps the branch’s last commit under an archive ref and removes the branch.">
          <For each={issueBranches()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No ticket branches yet</p>}>
            {(b) => <Row b={b} />}
          </For>
        </Group>
        <Show when={other().length}>
          <Group title={`Other branches · ${other().length}`}>
            <For each={other()}>{(b) => <Row b={b} />}</For>
          </Group>
        </Show>
      </Show>
    </div>
  );
}

/** A branch picker for Commits and Files (default branch first). */
function RefPicker(props: { repo: Repo; value: string; onChange: (v: string) => void }) {
  const { branches } = useBranches(() => props.repo);
  const options = () => {
    const names = (branches()?.branches ?? []).map((b) => b.name);
    if (!names.includes(props.value)) names.unshift(props.value);
    return names.map((n) => ({ value: n, label: n }));
  };
  return <SelectChip label="Branch" icon={<GitBranch class="size-3.5" aria-hidden="true" />} value={props.value} options={options()} onChange={props.onChange} />;
}

// ------------------------------------------------------------------ commits

function Commits(props: { repo: Repo }) {
  const [params, setParams] = useSearchParams<Params>();
  const ref = () => params.ref || props.repo.default_branch;
  const [pages, setPages] = createSignal<GitCommit[]>([]);
  const [cursor, setCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [open, setOpen] = createSignal<string | null>(null);
  const load = async (more = false) => {
    setLoading(true);
    try {
      const r = await git.commits(props.repo.id, { ref: ref(), path: params.path || undefined, cursor: more ? (cursor() ?? undefined) : undefined });
      setPages(more ? [...pages(), ...r.commits] : r.commits);
      setCursor(r.next_cursor);
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  };
  createEffect(
    on([() => props.repo.id, ref, () => params.path], () => {
      setPages([]);
      setOpen(null);
      void load();
    }),
  );
  return (
    <div class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center gap-2">
        <RefPicker repo={props.repo} value={ref()} onChange={(v) => setParams({ ref: v === props.repo.default_branch ? undefined : v })} />
        <Show when={params.path}>
          <span class="inline-flex h-8 items-center gap-1 rounded-full bg-accent-soft pr-1 pl-3 text-[13px] font-medium text-accent-text">
            <span class="max-w-[40ch] truncate font-mono">{params.path}</span>
            <button type="button" class="rounded-full p-1 hover:bg-accent/10" aria-label="Show commits for every file" onClick={() => setParams({ path: undefined })}>
              <X class="size-3.5" aria-hidden="true" />
            </button>
          </span>
        </Show>
      </div>
      <Show when={error()}>
        <ErrorBox error={error()} />
      </Show>
      <Show when={pages().length || !loading()} fallback={<Skeleton rows={6} />}>
        <Group>
          <For each={pages()} fallback={<EmptyState icon={<GitCommitHorizontal class="size-7" aria-hidden="true" />} title="No commits" />}>
            {(c) => <CommitRow repo={props.repo} commit={c} open={open() === c.sha} onToggle={() => setOpen(open() === c.sha ? null : c.sha)} />}
          </For>
        </Group>
        <Show when={cursor()}>
          <div class="flex justify-center">
            <Button size="sm" busy={loading()} onClick={() => void load(true)}>
              Show more
            </Button>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function CommitRow(props: { repo: Repo; commit: GitCommit; open: boolean; onToggle: () => void }) {
  const c = () => props.commit;
  const first = () => c().message.split('\n')[0] ?? '';
  const [detail] = createResource(
    () => (props.open ? c().sha : undefined),
    (sha) => git.commit(props.repo.id, sha),
  );
  const d = safe(detail);
  return (
    <div data-commit={c().sha}>
      <div class="flex items-start gap-3 px-4 py-3">
        <button
          type="button"
          class="mt-0.5 rounded-md p-0.5 text-ink-3 hover:bg-fill hover:text-ink"
          aria-expanded={props.open}
          aria-label={props.open ? `Hide the changes in ${c().sha.slice(0, 7)}` : `Show the changes in ${c().sha.slice(0, 7)}`}
          onClick={props.onToggle}
        >
          <ChevronRight class={cx('size-4.5 transition-transform', props.open && 'rotate-90')} aria-hidden="true" />
        </button>
        <span class="min-w-0 flex-1">
          <button type="button" class="block text-left text-[15px] break-words hover:underline" onClick={props.onToggle} tabIndex={-1}>
            {first()}
          </button>
          <span class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-3">
            <OutLink href={c().url} class="font-mono text-[12.5px]">
              {c().sha.slice(0, 7)}
            </OutLink>
            <span>{c().author.login ?? c().author.name}</span>
            <span title={dateTime(c().author.date)}>{ago(c().author.date, now())}</span>
            <For each={c().issues ?? []}>
              {(i) => (
                <A href={`/issues/${i.key}`} class="rounded-full bg-fill px-2 py-0.5 font-mono text-[11.5px] text-ink-2 hover:bg-fill-strong" title={i.summary}>
                  {i.key}
                </A>
              )}
            </For>
          </span>
        </span>
      </div>
      <Show when={props.open}>
        <div class="flex flex-col gap-3 border-t border-line bg-canvas px-3 py-3 sm:px-4">
          <Show when={d.error}>
            <ErrorBox error={d.error} />
          </Show>
          <Show when={d()} fallback={<Show when={!d.error}><p class="flex items-center gap-2 text-sm text-ink-3"><Spinner class="size-4" /> Loading the diff…</p></Show>}>
            {(x) => (
              <>
                <Show when={c().message.includes('\n')}>
                  <pre class="font-mono text-[12.5px] break-words whitespace-pre-wrap text-ink-2">{c().message.split('\n').slice(1).join('\n').trim()}</pre>
                </Show>
                <p class="text-[13px] text-ink-3">
                  {plural(x().commit.files.length, 'file')} changed · <span class="text-emerald-700 dark:text-emerald-300">+{x().commit.stats.additions}</span>{' '}
                  <span class="text-rose-700 dark:text-rose-300">−{x().commit.stats.deletions}</span>
                  <Show when={x().checks.length}> · {plural(x().checks.filter((k) => k.conclusion === 'success').length, 'check')} passed of {x().checks.length}</Show>
                </p>
                <For each={x().commit.files}>{(f) => <DiffFile file={f} htmlUrl={c().url} />}</For>
              </>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

// ------------------------------------------------------------------ files

function Files(props: { repo: Repo }) {
  const [params, setParams] = useSearchParams<Params>();
  const ref = () => params.ref || props.repo.default_branch;
  const path = () => (params.path ?? '').replace(/^\/+|\/+$/g, '');
  const go = (p: { path?: string; file?: string }) => setParams({ path: p.path || undefined, file: p.file || undefined });
  const crumbs = createMemo(() => {
    const parts = (params.file || path()).split('/').filter(Boolean);
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/'), last: i === parts.length - 1 }));
  });
  return (
    <div class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center gap-2">
        <RefPicker repo={props.repo} value={ref()} onChange={(v) => setParams({ ref: v === props.repo.default_branch ? undefined : v, file: undefined })} />
        <nav aria-label="Path" class="min-w-0 flex-1">
          <ol class="flex flex-wrap items-center gap-1 font-mono text-[13.5px]">
            <li>
              <button type="button" class="rounded px-1 text-accent-text hover:underline" onClick={() => go({})} aria-current={!crumbs().length ? 'page' : undefined}>
                {props.repo.name}
              </button>
            </li>
            <For each={crumbs()}>
              {(c) => (
                <li class="flex items-center gap-1">
                  <span class="text-ink-3" aria-hidden="true">
                    /
                  </span>
                  <Show
                    when={!c.last}
                    fallback={
                      <span class="px-1 font-medium" aria-current="page">
                        {c.name}
                      </span>
                    }
                  >
                    <button type="button" class="rounded px-1 text-accent-text hover:underline" onClick={() => go({ path: c.path })}>
                      {c.name}
                    </button>
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </nav>
      </div>
      <Show when={params.file} fallback={<Folder_ repo={props.repo} gitRef={ref()} path={path()} onOpen={(e) => (e.type === 'dir' ? go({ path: e.path }) : go({ path: path(), file: e.path }))} />}>
        {(f) => <FileView repo={props.repo} gitRef={ref()} path={f()} />}
      </Show>
    </div>
  );
}

function Folder_(props: { repo: Repo; gitRef: string; path: string; onOpen: (e: TreeEntry) => void }) {
  const [res] = createResource(
    () => ({ id: props.repo.id, ref: props.gitRef, path: props.path }),
    (k) => git.tree(k.id, { ref: k.ref, path: k.path }),
  );
  const tree = safe(res);
  return (
    <>
      <Show when={tree.error}>
        <ErrorBox error={tree.error} />
      </Show>
      <Show when={tree.latest} fallback={<Show when={!tree.error}><Skeleton rows={5} /></Show>}>
        {(t) => (
          <div class="flex flex-col gap-6">
            <Group>
              <For each={t().entries} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">This folder is empty</p>}>
                {(e) => (
                  <button type="button" class="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-fill/60" onClick={() => props.onOpen(e)} data-entry={e.path}>
                    <Show when={e.type === 'dir'} fallback={<File class="size-4.5 shrink-0 text-ink-3" aria-hidden="true" />}>
                      <Folder class="size-4.5 shrink-0 text-accent-text" aria-hidden="true" />
                    </Show>
                    <span class="min-w-0 flex-1 truncate font-mono text-[13.5px]">{e.name}</span>
                    <span class="sr-only">{e.type === 'dir' ? 'folder' : 'file'}</span>
                    <Show when={e.type === 'file' && e.size !== null}>
                      <span class="text-xs text-ink-3 tabular-nums">{size(e.size!)}</span>
                    </Show>
                  </button>
                )}
              </For>
            </Group>
            <Show when={t().readme}>
              {(r) => (
                <section class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line" aria-label="README">
                  <h2 class="flex items-center gap-2 border-b border-line px-4 py-2.5 font-mono text-[13px] font-medium">
                    <FileCode class="size-4 text-ink-3" aria-hidden="true" />
                    {r().path.split('/').pop()}
                  </h2>
                  <Show when={/\.(md|markdown)$/i.test(r().path)} fallback={<pre class="overflow-x-auto px-4 py-3 font-mono text-[12.5px] whitespace-pre-wrap">{r().text}</pre>}>
                    <Markdown text={r().text} class="px-4 py-3" />
                  </Show>
                </section>
              )}
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** A repo file's bytes, fetched with the session token (the raw route needs it). */
async function rawBlob(repo: number, ref: string, path: string, download: boolean) {
  const token = await currentToken();
  const res = await fetch(`/api/v1/repos/${repo}/raw?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`Couldn't download ${path} (${res.status})`);
  return res.blob();
}

/** An image as a data: URL (the app's content security policy allows data: images, not blob: ones). */
const dataUrl = (b: Blob) =>
  new Promise<string>((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result));
    r.onerror = () => fail(r.error);
    r.readAsDataURL(b);
  });

function FileView(props: { repo: Repo; gitRef: string; path: string }) {
  const [res] = createResource(
    () => ({ id: props.repo.id, ref: props.gitRef, path: props.path }),
    (k) => git.blob(k.id, { ref: k.ref, path: k.path }),
  );
  const blob = safe(res);
  const [wrap, setWrap] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [img] = createResource(
    () => (blob()?.file.binary && IMAGE.test(props.path) ? props.path : undefined),
    async (p) => dataUrl(await rawBlob(props.repo.id, props.gitRef, p, false)),
  );
  const download = async () => {
    setBusy(true);
    try {
      const url = URL.createObjectURL(await rawBlob(props.repo.id, props.gitRef, props.path, true));
      const a = document.createElement('a');
      a.href = url;
      a.download = props.path.split('/').pop() ?? 'file';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const lines = () => (blob()?.file.text ?? '').replace(/\n$/, '').split('\n');
  const history = () => `/git?project=${encodeURIComponent(props.repo.project)}&repo=${props.repo.id}&tab=commits${props.gitRef !== props.repo.default_branch ? `&ref=${encodeURIComponent(props.gitRef)}` : ''}&path=${encodeURIComponent(props.path)}`;
  return (
    <>
      <Show when={blob.error}>
        <ErrorBox error={blob.error} />
      </Show>
      <Show when={blob()} fallback={<Show when={!blob.error}><Skeleton rows={8} /></Show>}>
        {(b) => (
          <section class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line" aria-label={props.path}>
            <div class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
              <span class="min-w-0 flex-1 truncate text-[13px] text-ink-3">
                {size(b().file.size)}
                <Show when={b().file.text !== null}> · {plural(lines().length, 'line')}</Show>
                <Show when={b().file.truncated}> · showing the first 1 MB</Show>
              </span>
              <Show when={b().file.text !== null}>
                <Button size="sm" variant="plain" aria-pressed={wrap()} onClick={() => setWrap(!wrap())}>
                  {wrap() ? 'No wrap' : 'Wrap'}
                </Button>
              </Show>
              <A href={history()} class="inline-flex h-8 items-center rounded-full px-3 text-[13px] font-medium text-accent-text hover:bg-accent-soft">
                History
              </A>
              <Button size="sm" busy={busy()} onClick={() => void download()} icon={<Download class="size-3.5" aria-hidden="true" />}>
                Download
              </Button>
            </div>
            <Show
              when={b().file.text !== null}
              fallback={
                <Show when={img()} fallback={<p class="px-4 py-6 text-center text-[15px] text-ink-3">A binary file. Download it to open it.</p>}>
                  {(u) => <img src={u()} alt={props.path.split('/').pop()} class="mx-auto max-h-[70dvh] max-w-full p-4" />}
                </Show>
              }
            >
              <div class="overflow-x-auto">
                <table class="w-full border-collapse font-mono text-[12.5px] leading-5">
                  <tbody>
                    <For each={lines()}>
                      {(l, i) => (
                        <tr>
                          <td class="w-0 border-r border-line px-3 text-right align-top text-[11.5px] text-ink-3 tabular-nums select-none">{i() + 1}</td>
                          <td class={cx('px-3 [tab-size:4]', wrap() ? 'break-all whitespace-pre-wrap' : 'whitespace-pre')}>{l || ' '}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </section>
        )}
      </Show>
    </>
  );
}

