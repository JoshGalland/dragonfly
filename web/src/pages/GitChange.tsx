import { For, Match, Show, Switch, createMemo, createResource, createSignal, type JSX } from 'solid-js';
import { A, useParams, useSearchParams } from '@solidjs/router';
import { ChevronLeft, CircleCheck, CircleDashed, CircleX, GitMerge, MessageSquare, RefreshCw } from 'lucide-solid';
import { ApiError, api, git, type ChangeComment, type ChangeDetail, type Gate, type MergeMethod, type Repo } from '../lib/api';
import { ago, dateTime, label, plural } from '../lib/format';
import { safe } from '../lib/resource';
import { can, canWrite, now, store, toast } from '../lib/store';
import { Avatar, Button, EmptyState, ErrorBox, Field, Group, PageHeader, Row, Segmented, Select, Sheet, Skeleton, StatusPill, TextArea, cx } from '../components/ui';
import { Markdown } from '../components/Markdown';
import { ChangeStateBadge, DiffFile, GateList, OkIcon, OutLink, PlusMinus, Sha, errText } from '../components/git/GitBits';

type Tab = 'overview' | 'files' | 'commits' | 'comments';

const GATE_TONE: Record<Gate['conclusion'], string> = {
  success: 'bg-emerald-50 ring-emerald-200 dark:bg-emerald-400/10 dark:ring-emerald-400/30',
  failure: 'bg-rose-50 ring-rose-200 dark:bg-rose-400/10 dark:ring-rose-400/30',
  action_required: 'bg-violet-50 ring-violet-200 dark:bg-violet-400/10 dark:ring-violet-400/30',
  pending: 'bg-amber-50 ring-amber-200 dark:bg-amber-400/10 dark:ring-amber-400/30',
};

const JOB_TEXT: Record<string, string> = {
  waiting: 'Waiting in the queue',
  updating: 'Bringing it up to date',
  checking: 'Waiting for checks',
  merging: 'Merging',
  merged: 'Merged',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** A change (pull request): what it waits for, its checks, reviews and history, its diff, commits and comments. */
export function GitChange() {
  const params = useParams<{ id: string }>();
  const [sp, setSp] = useSearchParams<{ tab?: string }>();
  const tab = (): Tab => (['files', 'commits', 'comments'].includes(sp.tab ?? '') ? (sp.tab as Tab) : 'overview');
  const [res, { mutate, refetch }] = createResource(() => Number(params.id), (id) => git.change(id));
  const detail = safe(res);
  const [repoRes] = createResource(() => detail.latest?.change.repo.id, (id) => api.get<{ repo: Repo }>(`/repos/${id}`).then((r) => r.repo));
  const repo = safe(repoRes);
  const [commentsRes, { mutate: setComments, refetch: refetchComments }] = createResource(() => Number(params.id), (id) => git.comments(id).then((r) => r.comments));
  const comments = safe(commentsRes);
  const d = () => detail.latest;
  const c = () => d()?.change;

  const tabs = () => [
    { value: 'overview' as Tab, label: 'Overview' },
    { value: 'files' as Tab, label: 'Files', count: c()?.files_changed },
    { value: 'commits' as Tab, label: 'Commits' },
    { value: 'comments' as Tab, label: 'Comments', count: comments()?.length ?? d()?.comments },
  ];

  const postComment = async (body: { body: string; path?: string; line?: number; side?: 'old' | 'new'; parent_id?: number }) => {
    try {
      const r = await git.comment(Number(params.id), body);
      setComments(r.comments);
      toast('Comment added');
      return true;
    } catch (e) {
      toast(errText(e), 'error');
      return false;
    }
  };

  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A
            href={c() ? `/git?project=${encodeURIComponent(c()!.repo.project)}${c()!.repo.id ? `&repo=${c()!.repo.id}` : ''}` : '/git'}
            class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline"
          >
            <ChevronLeft class="size-5" aria-hidden="true" /> Git
          </A>
        }
        title={c()?.title ?? 'Change'}
        subtitle={
          <Show when={c()} fallback=" ">
            {(x) => (
              <>
                <OutLink href={x().url} class="font-mono">
                  #{x().number}
                </OutLink>{' '}
                · <span class="font-mono">{x().branch}</span> → <span class="font-mono">{x().target}</span> · {x().repo.full_name}
              </>
            )}
          </Show>
        }
      >
        <Show when={c()}>
          <Segmented class="mt-3 w-full sm:w-auto" label="Section" options={tabs()} value={tab()} onChange={(v) => setSp({ tab: v === 'overview' ? undefined : v }, { replace: true })} />
        </Show>
      </PageHeader>

      <div class="mt-5">
        <Show when={detail.error}>
          <ErrorBox error={detail.error} />
        </Show>
        <Show when={d()} fallback={<Show when={!detail.error}><Skeleton rows={5} /></Show>}>
          {(x) => (
            <Switch>
              <Match when={tab() === 'overview'}>
                <Overview detail={x()} repo={repo()} onChange={(n) => mutate(n)} onReload={() => void refetch()} />
              </Match>
              <Match when={tab() === 'files'}>
                <ChangeFiles detail={x()} comments={comments() ?? []} canComment={x().can.comment} onComment={postComment} />
              </Match>
              <Match when={tab() === 'commits'}>
                <ChangeCommits id={x().change.id} />
              </Match>
              <Match when={tab() === 'comments'}>
                <Comments
                  detail={x()}
                  comments={comments()}
                  error={comments.error}
                  onPost={postComment}
                  onResolve={async (cid, resolved) => {
                    try {
                      setComments((await git.resolveComment(x().change.id, cid, resolved)).comments);
                    } catch (e) {
                      toast(errText(e), 'error');
                    }
                  }}
                  onReload={() => void refetchComments()}
                />
              </Match>
            </Switch>
          )}
        </Show>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ overview

function Overview(props: { detail: ChangeDetail; repo: Repo | undefined; onChange: (d: ChangeDetail) => void; onReload: () => void }) {
  const c = () => props.detail.change;
  const [sheet, setSheet] = createSignal<null | 'merge' | 'close'>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const active = () => ['draft', 'open', 'queued'].includes(c().state);
  const act = async (what: string, fn: () => Promise<ChangeDetail>, done: string) => {
    setBusy(what);
    try {
      props.onChange(await fn());
      toast(done);
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  const tone = () => (c().gate ? GATE_TONE[c().gate!.conclusion] : c().state === 'merged' ? GATE_TONE.success : 'bg-surface ring-line');
  const StateIcon = () => (
    <Switch fallback={<GitMerge class="size-5" aria-hidden="true" />}>
      <Match when={c().gate?.conclusion === 'success' || c().state === 'merged'}>
        <CircleCheck class="size-5 text-emerald-700 dark:text-emerald-300" aria-hidden="true" />
      </Match>
      <Match when={c().gate?.conclusion === 'failure'}>
        <CircleX class="size-5 text-rose-700 dark:text-rose-300" aria-hidden="true" />
      </Match>
      <Match when={c().gate}>
        <CircleDashed class="size-5 text-amber-700 dark:text-amber-300" aria-hidden="true" />
      </Match>
    </Switch>
  );

  const Actions = () => (
    <Show when={active() || c().url}>
      <Group title="Actions">
        <div class="flex flex-col gap-2 px-4 py-3">
          <Show when={props.detail.can.merge && c().state !== 'queued'}>
            <Button variant="primary" onClick={() => setSheet('merge')} icon={<GitMerge class="size-4" aria-hidden="true" />}>
              Merge…
            </Button>
          </Show>
          <div class="flex flex-wrap gap-2">
            <Show when={active()}>
              <Button
                size="sm"
                busy={busy() === 'recheck'}
                onClick={() => void act('recheck', () => git.recheck(c().id), 'Checked again')}
                icon={<RefreshCw class="size-3.5" aria-hidden="true" />}
              >
                Re-check
              </Button>
            </Show>
            <Show when={props.detail.can.edit && c().state === 'draft'}>
              <Button size="sm" busy={busy() === 'ready'} onClick={() => void act('ready', () => git.updateChange(c().id, { draft: false }), 'Marked ready for review')}>
                Mark ready
              </Button>
            </Show>
            <Show when={props.detail.can.edit && c().state === 'open'}>
              <Button size="sm" busy={busy() === 'draft'} onClick={() => void act('draft', () => git.updateChange(c().id, { draft: true }), 'Marked as draft')}>
                Mark as draft
              </Button>
            </Show>
            <Show when={props.detail.can.close}>
              <Button size="sm" variant="danger" onClick={() => setSheet('close')}>
                Close
              </Button>
            </Show>
          </div>
          <OutLink href={c().url} class="text-sm">
            Open on GitHub
          </OutLink>
        </div>
      </Group>
    </Show>
  );

  return (
    <div class="flex flex-col gap-6">
      <section aria-label="Status" class={cx('flex gap-3 rounded-2xl px-4 py-3 ring-1', tone())} data-gate={c().gate?.conclusion ?? c().state}>
        <span class="mt-0.5 shrink-0">
          <StateIcon />
        </span>
        <div class="min-w-0 flex-1">
          <p class="flex flex-wrap items-center gap-2">
            <ChangeStateBadge state={c().state} />
            <Show when={c().status_line.toLowerCase() !== c().state}>
              <span class="text-[17px] font-semibold break-words">{c().status_line}</span>
            </Show>
          </p>
          <p class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-2">
            <span class="inline-flex items-center gap-1.5">
              <Avatar name={c().author?.username ?? c().author_external} agent={c().author?.kind === 'agent'} class="size-5! text-[9px]!" />
              {c().author?.username ?? c().author_external ?? 'unknown'}
            </span>
            <span>
              opened <span title={dateTime(c().created_at)}>{ago(c().created_at, now())}</span>
            </span>
            <PlusMinus additions={c().additions} deletions={c().deletions} />
            <span>{plural(c().files_changed, 'file')}</span>
            <Show when={c().merged_at}>
              <span>
                · merged {c().merged_by ? `by ${c().merged_by} ` : ''}
                <span title={dateTime(c().merged_at)}>{ago(c().merged_at, now())}</span>
              </span>
            </Show>
          </p>
        </div>
      </section>

      <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div class="flex min-w-0 flex-col gap-6">
          {/* Phones: actions first, not under the history. */}
          <div class="lg:hidden">
            <Actions />
          </div>
          <Show when={c().issue}>
            {(i) => (
              <Group title="Ticket">
                <A href={`/issues/${i().key}`} class="flex items-center gap-3 px-4 py-3 hover:bg-fill/60">
                  <span class="font-mono text-sm text-ink-2">{i().key}</span>
                  <span class="min-w-0 flex-1 truncate text-[15px]">{i().summary}</span>
                  <StatusPill status={i().status} />
                </A>
              </Group>
            )}
          </Show>
          <Show when={c().gate}>
            {(g) => (
              <Group title="What the merge waits for" footer="The same list GitHub shows as the Dragonfly check.">
                <GateList items={g().items} />
              </Group>
            )}
          </Show>
          <Group title="Checks" footer={props.detail.checks.length ? 'On the latest commit.' : undefined}>
            <For each={props.detail.checks} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No checks reported on the latest commit</p>}>
              {(k) => (
                <div class="flex items-center gap-3 px-4 py-2.5" data-check={k.name}>
                  <OkIcon ok={k.status !== 'completed' ? null : ['success', 'neutral', 'skipped'].includes(k.conclusion ?? '')} />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-[15px]">{k.name}</span>
                    <span class="block text-xs text-ink-3">
                      {k.status === 'completed' ? label(k.conclusion ?? 'done') : label(k.status)}
                      {k.source ? ` · ${k.source}` : ''}
                      <Show when={k.completed_at}> · {ago(k.completed_at, now())}</Show>
                    </span>
                  </span>
                  <Show when={k.url}>
                    <OutLink href={k.url} class="text-[13px]">
                      Details
                    </OutLink>
                  </Show>
                </div>
              )}
            </For>
          </Group>
          <Group title="Reviews" footer={c().issue ? 'Reviews happen on the ticket; an approval counts for the commit it was given on.' : 'Link the change to a ticket to review it.'}>
            <For each={props.detail.reviews} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No reviews yet</p>}>
              {(r) => (
                <div class="flex gap-3 px-4 py-3" data-review={r.id} data-outdated={r.outdated ? 'yes' : 'no'}>
                  <OkIcon ok={r.outcome === 'approved' ? !r.outdated : r.outcome === 'changes_requested' ? false : r.outcome === 'withdrawn' ? false : null} class="mt-0.5" />
                  <div class="min-w-0 flex-1">
                    <p class="flex flex-wrap items-center gap-x-2 text-[15px]">
                      <span class="font-medium">
                        {r.outcome === 'approved'
                          ? `Approved by ${r.reviewer}`
                          : r.outcome === 'changes_requested'
                            ? `Changes requested by ${r.reviewer}`
                            : r.outcome === 'withdrawn'
                              ? 'Request withdrawn'
                              : `${r.requested_by ?? 'Someone'} asked for a review`}
                      </span>
                      <Show when={r.outdated}>
                        <span class="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-400/15 dark:text-amber-300" title="Given before the latest commits">
                          Outdated
                        </span>
                      </Show>
                    </p>
                    <p class="text-[13px] text-ink-3">
                      <span title={dateTime(r.decided_at ?? r.requested_at)}>{ago(r.decided_at ?? r.requested_at, now())}</span>
                      <Show when={r.head_sha}>
                        {' '}
                        · on <Sha sha={r.head_sha} class="text-[12px]!" />
                      </Show>
                    </p>
                    <Show when={r.note || r.request_note}>
                      <p class="mt-1 text-sm break-words whitespace-pre-wrap text-ink-2">{r.note || r.request_note}</p>
                    </Show>
                  </div>
                </div>
              )}
            </For>
          </Group>
          <Show when={c().body}>
            <Group title="Description">
              <Markdown text={c().body!} class="px-4 py-3" />
            </Group>
          </Show>
        </div>

        <aside class="flex min-w-0 flex-col gap-6" aria-label="Actions and history">
          <div class="hidden lg:block">
            <Actions />
          </div>

          <Show when={props.detail.merge_jobs.length}>
            <Group title="Merge queue">
              <For each={props.detail.merge_jobs}>
                {(j) => (
                  <div class="px-4 py-2.5" data-job={j.state}>
                    <p class="flex items-center justify-between gap-2 text-[15px]">
                      <span class="font-medium">
                        {JOB_TEXT[j.state] ?? label(j.state)}
                        <Show when={j.state === 'waiting' && c().merge_job?.id === j.id && c().merge_job?.position}>, {c().merge_job!.position}</Show>
                      </span>
                      <span class="text-xs text-ink-3">{label(j.method)}</span>
                    </p>
                    <p class="text-[13px] text-ink-3">
                      {j.queued_by} · <span title={dateTime(j.queued_at)}>{ago(j.queued_at, now())}</span>
                    </p>
                    <Show when={j.detail}>
                      <p class="mt-0.5 text-sm break-words text-ink-2">{j.detail}</p>
                    </Show>
                  </div>
                )}
              </For>
            </Group>
          </Show>

          <Group title="Pushes" footer="Each time the branch moved. Reviews and checks count for the latest.">
            <For each={[...props.detail.heads].reverse()}>
              {(h, i) => (
                <div class="flex items-center gap-3 px-4 py-2.5">
                  <span class="w-6 text-right text-xs text-ink-3 tabular-nums">{h.number}</span>
                  <Sha sha={h.head_sha} />
                  <Show when={i() === 0}>
                    <span class="rounded-full bg-fill px-2 py-0.5 text-[11px] font-medium text-ink-2">Latest</span>
                  </Show>
                  <span class="ml-auto text-xs text-ink-3" title={dateTime(h.seen_at)}>
                    {ago(h.seen_at, now())}
                  </span>
                </div>
              )}
            </For>
          </Group>
          <Group>
            <Row label="Head">
              <Sha sha={c().head_sha} />
            </Row>
            <Show when={active()}>
              <Row label="Mergeable">{c().mergeable === 'clean' ? 'Yes' : c().mergeable === 'conflict' ? `Conflicts with ${c().target}` : label(c().mergeable)}</Row>
            </Show>
            <Show when={c().merged_sha}>
              <Row label="Merge commit">
                <Sha sha={c().merged_sha} />
              </Row>
            </Show>
          </Group>
        </aside>
      </div>

      <MergeSheet open={sheet() === 'merge'} detail={props.detail} repo={props.repo} onClose={() => setSheet(null)} onDone={(n) => (props.onChange(n), setSheet(null))} />
      <CloseSheet open={sheet() === 'close'} detail={props.detail} onClose={() => setSheet(null)} onDone={(n) => (props.onChange(n), setSheet(null))} />
    </div>
  );
}

function MergeSheet(props: { open: boolean; detail: ChangeDetail; repo: Repo | undefined; onClose: () => void; onDone: (d: ChangeDetail) => void }) {
  const c = () => props.detail.change;
  const methods = (): MergeMethod[] => props.repo?.capabilities.merge_methods ?? ['squash', 'merge', 'rebase'];
  const [method, setMethod] = createSignal<MergeMethod | null>(null);
  const [reason, setReason] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const chosen = () => method() ?? props.repo?.settings.merge_method ?? 'squash';
  /** A person who manages the project can merge past a failing gate, with a reason. */
  const mayOverride = () => store.me()?.kind === 'human' && can(c().repo.project, 'manager');
  const blocked = createMemo(() => {
    const e = error();
    const g: Gate | undefined = e instanceof ApiError && e.code === 'MERGE_BLOCKED' ? e.details?.gate : c().gate;
    return (g?.items ?? []).filter((i) => i.ok === false || (i.ok === null && !i.rule.startsWith('check:')));
  });
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await git.merge(c().id, { method: chosen(), override_reason: reason().trim() || undefined });
      toast(reason().trim() ? 'Queued to merge, with your reason recorded' : 'Queued to merge');
      setReason('');
      props.onDone(r);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title={`Merge #${c().number}`}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form="merge-form" variant="primary" busy={busy()} disabled={blocked().length > 0 && !reason().trim()}>
            {blocked().length && reason().trim() ? 'Merge anyway' : 'Merge'}
          </Button>
        </>
      }
    >
      <form id="merge-form" class="flex flex-col gap-4" onSubmit={submit}>
        <p class="text-[15px] text-ink-2">
          The change joins the merge queue: Dragonfly checks it again, brings it up to date if needed, and merges <span class="font-mono">{c().branch}</span> into{' '}
          <span class="font-mono">{c().target}</span>.
        </p>
        <Field label="Merge method" id="merge-method">
          <Select id="merge-method" value={chosen()} onChange={(e) => setMethod(e.currentTarget.value as MergeMethod)} options={methods().map((m) => ({ value: m, label: METHOD_TEXT[m] }))} />
        </Field>
        <Show when={blocked().length}>
          <div class="overflow-hidden rounded-xl ring-1 ring-line">
            <p class="bg-danger-soft px-4 py-2 text-sm font-medium">Not ready to merge yet</p>
            <GateList items={blocked()} />
          </div>
          <Show
            when={mayOverride()}
            fallback={<p class="text-sm text-ink-3">Merging waits until these pass. A person who manages the project can merge anyway with a reason.</p>}
          >
            <Field label="Reason to merge anyway" id="merge-reason" hint="Recorded on the ticket. Only people who manage the project can do this.">
              <TextArea id="merge-reason" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} placeholder="Why this can't wait" />
            </Field>
          </Show>
        </Show>
        <Show when={error() && !(error() instanceof ApiError && (error() as ApiError).code === 'MERGE_BLOCKED')}>
          <ErrorBox error={error()} />
        </Show>
      </form>
    </Sheet>
  );
}

const METHOD_TEXT: Record<MergeMethod, string> = { squash: 'Squash into one commit', merge: 'Merge commit', rebase: 'Rebase onto the target' };

function CloseSheet(props: { open: boolean; detail: ChangeDetail; onClose: () => void; onDone: (d: ChangeDetail) => void }) {
  const [note, setNote] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await git.close(props.detail.change.id, note().trim());
      toast(`Closed #${props.detail.change.number}`);
      setNote('');
      props.onDone(r);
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
      title={`Close #${props.detail.change.number} without merging`}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form="close-form" variant="danger" busy={busy()}>
            Close change
          </Button>
        </>
      }
    >
      <form id="close-form" class="flex flex-col gap-4" onSubmit={submit}>
        <p class="text-[15px] text-ink-2">The branch stays; the ticket keeps its status.</p>
        <Field label="Note (optional)" id="close-note" hint="Posted in the ticket’s chat thread.">
          <TextArea id="close-note" value={note()} onInput={(e) => setNote(e.currentTarget.value)} />
        </Field>
      </form>
    </Sheet>
  );
}

// ------------------------------------------------------------------ files

function ChangeFiles(props: {
  detail: ChangeDetail;
  comments: ChangeComment[];
  canComment: boolean;
  onComment: (b: { body: string; path?: string; line?: number; side?: 'old' | 'new' }) => Promise<boolean>;
}) {
  const [res] = createResource(() => props.detail.change.id, (id) => git.changeFiles(id));
  const files = safe(res);
  const [filter, setFilter] = createSignal('');
  const shown = () => (files()?.files ?? []).filter((f) => !filter() || f.path.toLowerCase().includes(filter().toLowerCase()));
  return (
    <div class="flex flex-col gap-3">
      <Show when={files.error}>
        <ErrorBox error={files.error} />
      </Show>
      <Show when={files()} fallback={<Show when={!files.error}><Skeleton rows={4} /></Show>}>
        {(f) => (
          <>
            <div class="flex flex-wrap items-center gap-2">
              <p class="text-sm text-ink-3">
                {plural(f().files.length, 'file')} · <PlusMinus additions={props.detail.change.additions} deletions={props.detail.change.deletions} />
                <Show when={props.canComment}> · select a line number to comment on it</Show>
              </p>
              <Show when={f().files.length > 4}>
                <label class="ml-auto w-full sm:w-56">
                  <span class="sr-only">Filter files</span>
                  <input
                    type="search"
                    placeholder="Filter files"
                    class="h-9 w-full rounded-xl bg-fill px-3 text-[15px] outline-none focus:bg-surface focus:ring-2 focus:ring-accent"
                    value={filter()}
                    onInput={(e) => setFilter(e.currentTarget.value)}
                  />
                </label>
              </Show>
            </div>
            <For each={shown()} fallback={<Group><EmptyState icon={<MessageSquare class="size-7" aria-hidden="true" />} title="No files" /></Group>}>
              {(file) => (
                <DiffFile
                  file={file}
                  comments={props.comments}
                  htmlUrl={`${props.detail.change.url}/files`}
                  onComment={props.canComment ? (line, side, body) => props.onComment({ body, path: file.path, line, side }) : undefined}
                />
              )}
            </For>
            <Show when={f().next_cursor}>
              <p class="text-center text-sm text-ink-3">
                More files than shown. <OutLink href={`${props.detail.change.url}/files`}>See them all on GitHub</OutLink>
              </p>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

// ------------------------------------------------------------------ commits

function ChangeCommits(props: { id: number }) {
  const [res] = createResource(() => props.id, (id) => git.changeCommits(id));
  const commits = safe(res);
  return (
    <>
      <Show when={commits.error}>
        <ErrorBox error={commits.error} />
      </Show>
      <Show when={commits()} fallback={<Show when={!commits.error}><Skeleton rows={4} /></Show>}>
        {(x) => (
          <Group>
            <For each={x().commits} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No commits</p>}>
              {(cm) => (
                <div class="px-4 py-3" data-commit={cm.sha}>
                  <p class="text-[15px] break-words">{cm.message.split('\n')[0]}</p>
                  <p class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-3">
                    <OutLink href={cm.url} class="font-mono text-[12.5px]">
                      {cm.sha.slice(0, 7)}
                    </OutLink>
                    <span>{cm.author.login ?? cm.author.name}</span>
                    <span title={dateTime(cm.author.date)}>{ago(cm.author.date, now())}</span>
                    <For each={Object.entries(cm.trailers ?? {})}>
                      {([k, v]) => (
                        <span class="rounded-full bg-fill px-2 py-0.5 text-[11.5px] text-ink-2">
                          {k.replace(/^Dragonfly-/, '')}: {v}
                        </span>
                      )}
                    </For>
                  </p>
                </div>
              )}
            </For>
          </Group>
        )}
      </Show>
    </>
  );
}

// ------------------------------------------------------------------ comments

function Comments(props: {
  detail: ChangeDetail;
  comments: ChangeComment[] | undefined;
  error: unknown;
  onPost: (b: { body: string; parent_id?: number }) => Promise<boolean>;
  onResolve: (cid: number, resolved: boolean) => Promise<void>;
  onReload: () => void;
}) {
  const [text, setText] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [reply, setReply] = createSignal<number | null>(null);
  const [replyText, setReplyText] = createSignal('');
  const roots = () => (props.comments ?? []).filter((c) => !c.parent_id);
  const replies = (id: number) => (props.comments ?? []).filter((c) => c.parent_id === id);
  const may = () => props.detail.can.comment && canWrite();
  const send = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!text().trim()) return;
    setBusy(true);
    if (await props.onPost({ body: text().trim() })) setText('');
    setBusy(false);
  };
  const Item = (p: { c: ChangeComment; child?: boolean }): JSX.Element => (
    <div class={cx('flex gap-3', p.child ? 'mt-3' : '')}>
      <Avatar name={p.c.author ?? undefined} class="mt-0.5" />
      <div class="min-w-0 flex-1">
        <p class="text-[13px] text-ink-3">
          <span class="font-medium text-ink">{p.c.author ?? 'Someone'}</span> · <span title={dateTime(p.c.created_at)}>{ago(p.c.created_at, now())}</span>
        </p>
        <Markdown text={p.c.body} class="mt-0.5 text-[15px]" />
      </div>
    </div>
  );
  return (
    <div class="flex flex-col gap-4">
      <Show when={props.error}>
        <ErrorBox error={props.error} action={<Button size="sm" onClick={props.onReload}>Try again</Button>} />
      </Show>
      <Show when={props.comments} fallback={<Show when={!props.error}><Skeleton rows={3} /></Show>}>
        <Group>
          <For each={roots()} fallback={<EmptyState icon={<MessageSquare class="size-7" aria-hidden="true" />} title="No comments yet" body="Comments here are also posted on GitHub." />}>
            {(c) => (
              <article class={cx('px-4 py-3', c.resolved && 'opacity-70')} data-comment={c.id}>
                <Show when={c.path}>
                  <p class="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
                    <span class="font-mono text-ink-2">
                      {c.path}
                      {c.line ? `:${c.line}` : ''}
                    </span>
                    <Show when={c.outdated}>
                      <span class="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-400/15 dark:text-amber-300">Outdated</span>
                    </Show>
                  </p>
                </Show>
                <Item c={c} />
                <div class="ml-10">
                  <For each={replies(c.id)}>{(r) => <Item c={r} child />}</For>
                  <Show when={c.resolved}>
                    <p class="mt-2 text-[13px] text-ink-3">Resolved{c.resolved_by ? ` by ${c.resolved_by}` : ''}</p>
                  </Show>
                  <Show when={may()}>
                    <Show
                      when={reply() === c.id}
                      fallback={
                        <div class="mt-2 flex gap-1">
                          <Button size="sm" variant="plain" onClick={() => (setReply(c.id), setReplyText(''))}>
                            Reply
                          </Button>
                          <Button size="sm" variant="plain" onClick={() => void props.onResolve(c.id, !c.resolved)}>
                            {c.resolved ? 'Reopen' : 'Resolve'}
                          </Button>
                        </div>
                      }
                    >
                      <form
                        class="mt-2 flex flex-col gap-2"
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!replyText().trim()) return;
                          if (await props.onPost({ body: replyText().trim(), parent_id: c.id })) setReply(null);
                        }}
                      >
                        <label for={`reply-${c.id}`} class="sr-only">
                          Reply
                        </label>
                        <TextArea id={`reply-${c.id}`} class="min-h-16" value={replyText()} onInput={(e) => setReplyText(e.currentTarget.value)} placeholder="Reply" />
                        <div class="flex justify-end gap-2">
                          <Button size="sm" onClick={() => setReply(null)}>
                            Cancel
                          </Button>
                          <Button size="sm" type="submit" variant="primary" disabled={!replyText().trim()}>
                            Reply
                          </Button>
                        </div>
                      </form>
                    </Show>
                  </Show>
                </div>
              </article>
            )}
          </For>
        </Group>
        <Show when={may()}>
          <form class="flex flex-col gap-2" onSubmit={send} aria-label="Add a comment">
            <Field label="Add a comment" id="change-comment" hint="Posted on GitHub too, with your name.">
              <TextArea id="change-comment" value={text()} onInput={(e) => setText(e.currentTarget.value)} />
            </Field>
            <div class="flex justify-end">
              <Button type="submit" variant="primary" size="sm" busy={busy()} disabled={!text().trim()}>
                Comment
              </Button>
            </div>
          </form>
        </Show>
      </Show>
    </div>
  );
}
