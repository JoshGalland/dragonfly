import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { A, useLocation, useParams } from '@solidjs/router';
import {
  Bell, BellOff, Bot, ChevronLeft, CircleDashed, GitBranch, History, Link2, ListChecks, Lock, MessagesSquare, Paperclip, Pencil, Plus, Repeat,
  ScanEye, TriangleAlert,
} from 'lucide-solid';
import { createUploads, filesFrom, type Attachment } from '../lib/attachments';
import { AttachButtons, AttachmentList, UploadTray, createDropTarget } from '../components/Attachments';
import {
  api, enc, ApiError, LINK_TYPES, NOTE_KINDS, PRE_WORK_STATUSES, PRIORITIES, REPRODUCIBILITY, RESOLUTIONS, ROLE_LEVEL, SEVERITIES,
  type IssueDetail, type Note, type Project, type Status, type Timeline as TimelineT, type TimelineItem,
} from '../lib/api';
import { messageLink, type Message as ChatMessage } from '../lib/chat';
import { chat } from '../lib/chatStore';
import { ago, dateTime, label, timeLeft } from '../lib/format';
import { can, canWrite, isAgent, now, store, toast } from '../lib/store';
import {
  Avatar, Button, ErrorBox, Field, Group, Input, PageHeader, PriorityBadge, Row, Segmented, Select, SeverityBadge, Sheet, Skeleton,
  StatusPill, Tag, TextArea, cx, opts, statusDot,
} from '../components/ui';
import { Markdown } from '../components/Markdown';
import { Occurrences } from '../components/IssueRow';
import { IssueTests, testEventText } from '../components/IssueTests';
import { IssueDocs } from '../components/IssueDocs';
import { DiscussInChat, MentionedInChat } from '../components/IssueChat';
import { safe } from '../lib/resource';

export function IssueView() {
  const params = useParams<{ key: string }>();
  const loc = useLocation<{ deduplicated?: boolean; regression?: boolean } | undefined>();
  const [issueRes, { mutate, refetch }] = createResource(
    () => params.key,
    (key) => api.get<IssueDetail>(`/issues/${enc(key)}`),
  );
  const issue = safe(issueRes);
  const [projectRes] = createResource(
    () => issue.latest?.project,
    (key) => api.get<Project>(`/projects/${enc(key)}`),
  );
  const project = safe(projectRes);

  const [sheet, setSheet] = createSignal<null | 'status' | 'edit' | 'link' | 'request-review' | 'review'>(null);
  const [nextStatus, setNextStatus] = createSignal<Status | null>(null);

  const i = () => issue.latest;
  const watching = () => !!i() && !!store.me() && i()!.watchers.includes(store.me()!.username);
  const canRelease = () => {
    const c = i()?.claim;
    return !!c && canWrite() && (c.holder === store.me()?.username || can(i()!.project, 'manager'));
  };

  const watch = async () => {
    try {
      const on = !watching();
      await api.put(`/issues/${enc(i()!.key)}/watch`, { watching: on });
      await refetch();
      toast(on ? 'Watching this issue' : 'Stopped watching');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };
  const me = () => store.me()?.username;
  /** Whoever asked for the review, or handled the issue then, did the work and can't review it. */
  const isAuthor = () => !!i() && (i()!.review?.requested_by === me() || i()!.handler === me());
  const canRequestReview = () => !!i() && canWrite() && i()!.status === 'assigned' && can(i()!.project, 'developer');
  const canReview = () => !!i() && canWrite() && i()!.status === 'review' && can(i()!.project, 'developer') && !isAuthor();
  /** Warnings on a successful change: say what to do next. */
  const showWarnings = (d: IssueDetail) => {
    for (const w of d.warnings ?? []) toast(w.code.startsWith('WIP') ? `${w.message}.` : `${w.message}. Record the test that proves the fix.`, 'info');
  };

  const release = async () => {
    try {
      mutate(await api.post<IssueDetail>(`/issues/${enc(i()!.key)}/release`, {}));
      toast('Claim released');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  return (
    <div class="animate-page">
      <Show when={issue.error && !i()}>
        <PageHeader title="Issue" back={<BackLink />} />
        <ErrorBox error={issue.error} class="mt-5" />
      </Show>
      <Show when={!issue.error || i()}>
        <Show
          when={i()}
          fallback={
            <>
              <PageHeader title={params.key} back={<BackLink />} />
              <div class="mt-5">
                <Skeleton rows={4} />
              </div>
            </>
          }
        >
          {(it) => (
            <>
              <PageHeader
                back={<BackLink />}
                title={<span class="font-mono text-[22px] text-ink-3 sm:text-2xl">{it().key}</span>}
              >
                <h2 class="mt-1 text-[22px] leading-snug font-bold tracking-tight text-balance sm:text-[26px]">{it().summary}</h2>
                <div class="mt-3 flex flex-wrap items-center gap-2">
                  <StatusPill status={it().status} />
                  <Show when={it().resolution !== 'open'}>
                    <span class="text-xs text-ink-3">{label(it().resolution)}</span>
                  </Show>
                  <SeverityBadge severity={it().severity} />
                  <PriorityBadge priority={it().priority} />
                  <Occurrences n={it().occurrences} />
                </div>
                <div class="mt-3 -mx-4 flex gap-2 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] sm:mx-0 sm:px-0">
                  <Show when={canWrite() && it().allowed_transitions.length}>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        setNextStatus(null);
                        setSheet('status');
                      }}
                    >
                      Change status
                    </Button>
                  </Show>
                  <Show when={canRequestReview()}>
                    <Button size="sm" icon={<ScanEye class="size-3.5" aria-hidden="true" />} onClick={() => setSheet('request-review')}>
                      Request review
                    </Button>
                  </Show>
                  <Show when={canReview()}>
                    <Button variant="primary" size="sm" icon={<ScanEye class="size-3.5" aria-hidden="true" />} onClick={() => setSheet('review')}>
                      Review
                    </Button>
                  </Show>
                  {/* Second on purpose: on phones this row scrolls sideways, and discussing an issue is a common next step. */}
                  <Show when={canWrite()}>
                    <DiscussInChat issueKey={it().key} project={it().project} />
                  </Show>
                  <Show when={can(it().project, 'updater')}>
                    <Button size="sm" icon={<Pencil class="size-3.5" aria-hidden="true" />} onClick={() => setSheet('edit')}>
                      Edit
                    </Button>
                    <Button size="sm" icon={<Link2 class="size-3.5" aria-hidden="true" />} onClick={() => setSheet('link')}>
                      Link
                    </Button>
                  </Show>
                  <Show when={canWrite()}>
                    <Button
                      size="sm"
                      aria-pressed={watching()}
                      icon={watching() ? <BellOff class="size-3.5" aria-hidden="true" /> : <Bell class="size-3.5" aria-hidden="true" />}
                      onClick={watch}
                    >
                      {watching() ? 'Unwatch' : 'Watch'}
                    </Button>
                  </Show>
                </div>
              </PageHeader>

              <div class="mt-5 flex flex-col gap-6">
                <Show when={loc.state?.deduplicated}>
                  <div role="status" class="flex gap-3 rounded-2xl bg-accent-soft px-4 py-3 text-[15px]">
                    <Repeat class="mt-0.5 size-5 shrink-0 text-accent-text" aria-hidden="true" />
                    <p>
                      <span class="font-medium">This matched an existing issue,</span> so your report was added as an occurrence instead of a new ticket.
                      <Show when={loc.state?.regression}>
                        <span class="font-medium"> It had been fixed, so it was reopened as a regression.</span>
                      </Show>
                    </p>
                  </div>
                </Show>

                <Show when={it().review}>
                  {(r) => (
                    <section aria-label="Review" class="flex gap-3 rounded-2xl bg-orange-50 px-4 py-3 ring-1 ring-orange-200 dark:bg-orange-400/10 dark:ring-orange-400/30">
                      <ScanEye class="mt-0.5 size-5 shrink-0 text-orange-700 dark:text-orange-300" aria-hidden="true" />
                      <div class="min-w-0 flex-1 text-[15px]">
                        <p>
                          <span class="font-semibold">Waiting for review.</span> {r().requested_by} asked{' '}
                          <span title={dateTime(r().requested_at)}>{ago(r().requested_at, now())}</span>.
                          <Show when={isAuthor()}>
                            <span class="text-ink-3"> Someone else has to review it.</span>
                          </Show>
                        </p>
                        <Show when={r().note}>
                          <div class="mt-1.5">
                            <Markdown text={r().note} />
                          </div>
                        </Show>
                      </div>
                    </section>
                  )}
                </Show>

                <Show when={it().claim}>
                  {(c) => (
                    <div class="flex items-center gap-3 rounded-2xl bg-surface px-4 py-3 shadow-card ring-1 ring-line">
                      <span class="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-text">
                        <Bot class="size-5" aria-hidden="true" />
                      </span>
                      <div class="min-w-0 flex-1 text-[15px]">
                        <p>
                          <span class="font-semibold">{c().holder}</span> is working on this
                        </p>
                        <p class="text-sm text-ink-3">Claim lapses {timeLeft(c().expires_at, now()).replace(' left', '')} from now</p>
                      </div>
                      <Show when={canRelease()}>
                        <Button size="sm" onClick={release}>
                          Release
                        </Button>
                      </Show>
                    </div>
                  )}
                </Show>

                <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
                  <div class="flex min-w-0 flex-col gap-6">
                    <Body issue={it()} />
                    <IssueAttachments issue={it()} onChange={refetch} />
                    <IssueTests issue={it()} />
                    <IssueDocs issue={it()} />
                    <Timeline issue={it()} onAdded={refetch} />
                    <MentionedInChat issueKey={it().key} />
                  </div>
                  <aside class="flex min-w-0 flex-col gap-6" aria-label="Details">
                    <Readiness issue={it()} />
                    <Details issue={it()} />
                    <Show when={it().environment && Object.keys(it().environment!).length}>
                      <Group title="Environment">
                        <For each={Object.entries(it().environment!)}>
                          {([k, v]) => <Row label={envLabel(k)}>{typeof v === 'string' ? v : JSON.stringify(v)}</Row>}
                        </For>
                      </Group>
                    </Show>
                    <Tags issue={it()} onChange={mutate} />
                    <Links issue={it()} onAdd={() => setSheet('link')} />
                    <Group title="Watchers">
                      <Show when={it().watchers.length} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">Nobody yet</p>}>
                        <div class="flex flex-wrap gap-2 px-4 py-3">
                          <For each={it().watchers}>
                            {(w) => (
                              <span class="inline-flex items-center gap-1.5 rounded-full bg-fill py-0.5 pr-2.5 pl-0.5 text-sm">
                                <Avatar name={w} agent={isAgent(w)} class="size-6! text-[10px]!" />
                                {w}
                              </span>
                            )}
                          </For>
                        </div>
                      </Show>
                    </Group>
                  </aside>
                </div>
              </div>

              <TransitionSheet
                open={sheet() === 'status'}
                issue={it()}
                project={project()}
                initial={nextStatus()}
                onClose={() => setSheet(null)}
                onDone={(d) => {
                  mutate(d);
                  setSheet(null);
                  toast(`${d.key} is now ${label(d.status).toLowerCase()}`);
                  // e.g. resolved as fixed with no passing test: the change stands, but say so.
                  showWarnings(d);
                }}
                onReload={refetch}
              />
              <ReviewSheet
                open={sheet() === 'request-review' || sheet() === 'review'}
                mode={sheet() === 'review' ? 'review' : 'request'}
                issue={it()}
                project={project()}
                onClose={() => setSheet(null)}
                onDone={(d, what) => {
                  mutate(d);
                  setSheet(null);
                  toast(what);
                  showWarnings(d);
                }}
                onReload={refetch}
              />
              <EditSheet
                open={sheet() === 'edit'}
                issue={it()}
                project={project()}
                onClose={() => setSheet(null)}
                onDone={(d) => {
                  mutate(d);
                  setSheet(null);
                  toast('Changes saved');
                }}
                onReload={refetch}
              />
              <LinkSheet
                open={sheet() === 'link'}
                issue={it()}
                onClose={() => setSheet(null)}
                onDone={() => {
                  setSheet(null);
                  void refetch();
                  toast('Linked');
                }}
              />
            </>
          )}
        </Show>
      </Show>
    </div>
  );
}

const ENV_LABELS: Record<string, string> = { os: 'OS', app_version: 'App version', platform: 'Platform', device: 'Device' };
const envLabel = (k: string) => ENV_LABELS[k] ?? label(k);

function BackLink() {
  return (
    <A href="/" class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline" onClick={(e) => {
      if (history.length > 1 && document.referrer.startsWith(location.origin)) {
        e.preventDefault();
        history.back();
      }
    }}>
      <ChevronLeft class="size-5" aria-hidden="true" />
      Issues
    </A>
  );
}

function Body(props: { issue: IssueDetail }) {
  const sections = () =>
    [
      ['Description', props.issue.description],
      ['Acceptance criteria', props.issue.acceptance_criteria],
      ['Steps to reproduce', props.issue.steps],
      ['Expected', props.issue.expected],
      ['Actual', props.issue.actual],
    ].filter(([, v]) => v && v.trim()) as [string, string][];
  return (
    <Show
      when={sections().length}
      fallback={<p class="rounded-2xl bg-surface px-4 py-4 text-[15px] text-ink-3 ring-1 ring-line">No description yet.</p>}
    >
      <div class="rounded-2xl bg-surface px-4 py-1 shadow-card ring-1 ring-line sm:px-5">
        <For each={sections()}>
          {([title, text]) => (
            <section class="border-b border-line py-4 last:border-0">
              <h3 class="mb-1.5 text-[13px] font-semibold tracking-wide text-ink-3 uppercase">{title}</h3>
              <Markdown text={text} />
            </section>
          )}
        </For>
      </div>
    </Show>
  );
}

/** Whether the issue is Ready to be worked on (before work starts), and if not, why. */
function Readiness(props: { issue: IssueDetail }) {
  const r = () => props.issue.ready;
  return (
    <Show when={PRE_WORK_STATUSES.includes(props.issue.status) && r()}>
      <section
        aria-label="Readiness"
        data-ready={r().ready ? 'yes' : 'no'}
        class={cx(
          'flex gap-3 rounded-2xl px-4 py-3 ring-1',
          r().ready ? 'bg-emerald-50 ring-emerald-200 dark:bg-emerald-400/10 dark:ring-emerald-400/30' : 'bg-surface shadow-card ring-line',
        )}
      >
        <Show when={r().ready} fallback={<CircleDashed class="mt-0.5 size-5 shrink-0 text-ink-3" aria-hidden="true" />}>
          <ListChecks class="mt-0.5 size-5 shrink-0 text-emerald-700 dark:text-emerald-300" aria-hidden="true" />
        </Show>
        <div class="min-w-0 flex-1 text-[15px]">
          <p class="font-semibold">{r().ready ? 'Ready' : 'Not ready'}</p>
          <Show
            when={!r().ready}
            fallback={<p class="text-sm text-ink-2">Acceptance criteria are set and nothing blocks it.</p>}
          >
            <ul class="mt-0.5 list-disc pl-4 text-sm text-ink-2">
              <For each={r().reasons}>{(x) => <li>{x.message}</li>}</For>
            </ul>
          </Show>
          <Show when={r().required}>
            <p class="mt-1 text-xs text-ink-3">{props.issue.project} hands agents only Ready issues.</p>
          </Show>
        </div>
      </section>
    </Show>
  );
}

function Details(props: { issue: IssueDetail }) {
  const i = () => props.issue;
  const mono = (v: string) => <span class="font-mono text-[13px] break-all">{v}</span>;
  return (
    <Group title="Details">
      <Row label="Status">
        <StatusPill status={i().status} />
      </Row>
      <Row label="Resolution">{label(i().resolution)}</Row>
      <Row label="Severity">{label(i().severity)}</Row>
      <Row label="Priority">{label(i().priority)}</Row>
      <Row label="Reproducible">{label(i().reproducibility)}</Row>
      <Row label="Category">{i().category ?? <span class="text-ink-3">None</span>}</Row>
      <Row label="Target version">{i().target_version ?? <span class="text-ink-3">None</span>}</Row>
      <Show when={i().fixed_version}>
        <Row label="Fixed in">{i().fixed_version}</Row>
      </Show>
      <Row label="Handler">
        <Show when={i().handler} fallback={<span class="text-ink-3">Unassigned</span>}>
          <span class="inline-flex items-center gap-2">
            <Avatar name={i().handler} agent={isAgent(i().handler)} class="size-6! text-[10px]!" />
            {i().handler}
          </span>
        </Show>
      </Row>
      <Row label="Reporter">{i().reporter}</Row>
      <Show when={i().commit_sha}>
        <Row label="Commit">{mono(i().commit_sha!.slice(0, 12))}</Row>
      </Show>
      <Show when={i().branch}>
        <Row label="Branch">
          <span class="inline-flex items-center gap-1">
            <GitBranch class="size-3.5 text-ink-3" aria-hidden="true" />
            {mono(i().branch!)}
          </span>
        </Row>
      </Show>
      <Show when={i().fingerprint}>
        <Row label="Fingerprint">
          <span title={i().fingerprint!}>{mono(i().fingerprint!.length > 22 ? i().fingerprint!.slice(0, 20) + '…' : i().fingerprint!)}</span>
        </Row>
      </Show>
      <Row label="Occurrences">{i().occurrences}</Row>
      <Row label="Last seen">
        <span title={dateTime(i().last_seen_at)}>{ago(i().last_seen_at, now())}</span>
      </Row>
      <Row label="Created">
        <span title={dateTime(i().created_at)}>{ago(i().created_at, now())}</span>
      </Row>
    </Group>
  );
}

const KIND_STYLE: Record<string, string> = {
  comment: 'bg-fill text-ink-2',
  analysis: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300',
  fix: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300',
  handoff: 'bg-violet-50 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300',
  occurrence: 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300',
};

/** Who may remove a file: whoever attached it, a project manager, an administrator. */
const canHideOn = (project: string) => (a: Attachment) =>
  canWrite() && (a.uploader === store.me()?.username || !!store.me()?.is_admin || can(project, 'manager'));

function NoteItem(props: { note: Note; project: string; onChange: () => void }) {
  const n = () => props.note;
  return (
    <li class="flex gap-3">
      <Avatar name={n().author} agent={n().author_kind === 'agent'} size="md" />
      <div
        class={cx(
          'min-w-0 flex-1 rounded-2xl px-4 py-3 ring-1',
          n().visibility === 'private' ? 'bg-fill/70 ring-line-strong ring-dashed' : 'bg-surface shadow-card ring-line',
        )}
      >
        <div class="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span class="font-semibold text-ink">{n().author}</span>
          <span class="text-xs text-ink-3">{n().author_kind === 'agent' ? 'Agent' : 'Human'}</span>
          <span class={cx('rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-wide uppercase', KIND_STYLE[n().kind] ?? KIND_STYLE.comment)}>
            {n().kind}
          </span>
          <Show when={n().visibility === 'private'}>
            <span class="inline-flex items-center gap-1 text-xs font-medium text-ink-2">
              <Lock class="size-3" aria-hidden="true" /> Private
            </span>
          </Show>
          <span class="ml-auto text-xs text-ink-3" title={dateTime(n().created_at)}>
            {ago(n().created_at, now())}
          </span>
        </div>
        <Show when={n().body.trim()}>
          <Markdown text={n().body} />
        </Show>
        <AttachmentList items={n().attachments} canHide={canHideOn(props.project)} onHidden={props.onChange} />
      </div>
    </li>
  );
}

/** Files on the issue itself: thumbnails and file cards, plus Add files (reporter or higher), drop and paste. */
function IssueAttachments(props: { issue: IssueDetail; onChange: () => void }) {
  const uploads = createUploads(() => 10);
  const canAdd = () => canWrite() && can(props.issue.project, 'reporter');
  const [busy, setBusy] = createSignal(false);
  const add = (files: File[]) => {
    if (!canAdd()) return;
    const problem = uploads.add(files);
    if (problem) toast(problem, 'error');
  };
  const drop = createDropTarget(add);
  // Once everything picked has uploaded (and nothing failed), attach it to the issue.
  createEffect(
    on(
      () => [uploads.items().length, uploads.busy(), uploads.failed()] as const,
      async ([n, uploading, failed]) => {
        if (!n || uploading || failed || busy()) return;
        const ids = uploads.ready().map((a) => a.id);
        if (!ids.length) return;
        setBusy(true);
        try {
          await api.post(`/issues/${enc(props.issue.key)}/attachments`, { attachment_ids: ids }, { 'Idempotency-Key': crypto.randomUUID() });
          uploads.clear();
          props.onChange();
          toast(ids.length === 1 ? 'File attached' : `${ids.length} files attached`);
        } catch (e) {
          toast(e instanceof Error ? e.message : String(e), 'error');
        } finally {
          setBusy(false);
        }
      },
    ),
  );
  const count = () => props.issue.attachments?.length ?? 0;
  return (
    <Show when={count() || canAdd()}>
      <section
        aria-labelledby="files-h"
        class={cx('relative rounded-2xl bg-surface px-4 py-3 shadow-card ring-1 ring-line sm:px-5', drop.over() && 'ring-2 ring-accent')}
        {...drop.handlers}
      >
        <div class="flex items-center gap-2">
          <h2 id="files-h" class="flex flex-1 items-center gap-2 text-[15px] font-semibold">
            <Paperclip class="size-4.5 text-ink-3" aria-hidden="true" />
            Attachments <span class="text-ink-3 tabular-nums">{count()}</span>
          </h2>
          <Show when={canAdd()}>
            <AttachButtons onFiles={add} disabled={busy()} />
          </Show>
        </div>
        <Show when={count()} fallback={<p class="mt-1 text-sm text-ink-3">Screenshots, logs and other files. Drop files here or use the paperclip.</p>}>
          <AttachmentList items={props.issue.attachments} canHide={canHideOn(props.issue.project)} onHidden={props.onChange} class="mt-2" />
        </Show>
        <UploadTray uploads={uploads} class="mt-2" />
        <Show when={drop.over()}>
          <div class="pointer-events-none absolute inset-1 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-accent-soft/80 text-[14px] font-medium text-accent-text">
            Drop files to attach to {props.issue.key}
          </div>
        </Show>
      </section>
    </Show>
  );
}

/**
 * The issue's timeline: notes, field changes, test runs, docs and its chat thread's messages in time order (newest
 * 100 first, earlier ones on request), with the note composer below.
 */
function Timeline(props: { issue: IssueDetail; onAdded: () => void }) {
  const [older, setOlder] = createSignal<TimelineItem[]>([]);
  const [olderCursor, setOlderCursor] = createSignal<string | null>(null);
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [bump, setBump] = createSignal(0);
  const [firstRes, { refetch: reload }] = createResource(
    () => ({ key: props.issue.key, updated: props.issue.updated_at, bump: bump() }),
    (k) => api.get<TimelineT>(`/issues/${enc(k.key)}/timeline`, { order: 'desc', limit: 100 }),
  );
  const first = safe(firstRes);
  createEffect(
    on(first, (r) => {
      setOlder([]);
      setOlderCursor(r?.next_cursor ?? null);
    }),
  );
  const items = createMemo(() => [...(first.latest?.items ?? []), ...older()].reverse());
  const loadOlder = async () => {
    const c = olderCursor();
    if (!c) return;
    setLoadingOlder(true);
    try {
      const r = await api.get<TimelineT>(`/issues/${enc(props.issue.key)}/timeline`, { order: 'desc', limit: 100, cursor: c });
      setOlder((o) => [...o, ...r.items]);
      setOlderCursor(r.next_cursor);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setLoadingOlder(false);
    }
  };
  // Live: a message in this issue's thread (or naming the issue) refreshes the timeline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = chat.onMessage((m) => {
    const roots = new Set(items().filter((x) => x.message && !x.message.parent_id).map((x) => x.message!.id));
    if ((m.parent_id && roots.has(m.parent_id)) || m.issue_refs.includes(props.issue.key)) {
      clearTimeout(timer);
      timer = setTimeout(() => setBump((n) => n + 1), 300);
    }
  });
  onCleanup(() => {
    off();
    clearTimeout(timer);
  });
  return (
    <section aria-labelledby="timeline-h" class="flex flex-col gap-3">
      <h2 id="timeline-h" class="flex items-center gap-2 px-1 text-[17px] font-semibold">
        <History class="size-4.5 text-ink-3" aria-hidden="true" />
        Timeline <span class="text-ink-3 tabular-nums">{first.latest?.total ?? ''}</span>
      </h2>
      <Show when={first.error}>
        <ErrorBox error={first.error} action={<Button size="sm" onClick={() => void reload()}>Try again</Button>} />
      </Show>
      <Show when={olderCursor()}>
        <div class="flex justify-center">
          <Button size="sm" busy={loadingOlder()} onClick={() => void loadOlder()}>
            Show earlier activity
          </Button>
        </div>
      </Show>
      <Show
        when={items().length}
        fallback={<p class="px-1 text-[15px] text-ink-3">{first.loading ? 'Loading…' : 'Nothing yet. Notes, changes, test runs and chat about this issue show up here.'}</p>}
      >
        <ol class="flex flex-col gap-3" aria-label="Timeline">
          <For each={items()}>{(x) => <TimelineEntry item={x} project={props.issue.project} onChange={props.onAdded} />}</For>
        </ol>
      </Show>
      <NoteComposer issue={props.issue} onAdded={props.onAdded} />
    </section>
  );
}

/** One timeline entry: a note or a chat message as a card, anything else as a compact line. */
function TimelineEntry(props: { item: TimelineItem; project: string; onChange: () => void }) {
  const x = () => props.item;
  const line = (who: string, text: JSX.Element) => (
    <li class="flex gap-3 px-1 text-sm" data-timeline={x().type}>
      <span class="flex w-9 shrink-0 justify-center pt-1.5" aria-hidden="true">
        <span class="size-1.5 rounded-full bg-line-strong" />
      </span>
      <p class="min-w-0 flex-1 text-ink-2">
        <span class="font-medium text-ink">{who}</span> {text}
      </p>
      <span class="shrink-0 text-xs text-ink-3" title={dateTime(x().at)}>
        {ago(x().at, now())}
      </span>
    </li>
  );
  return (
    <Switch>
      <Match when={x().note}>{(n) => <NoteItem note={n()} project={props.project} onChange={props.onChange} />}</Match>
      <Match when={x().event?.type.startsWith('review_') && x().event}>
        {(e) => (
          <li class="flex gap-3 px-1 text-sm" data-timeline="review">
            <span class="flex w-9 shrink-0 justify-center pt-0.5" aria-hidden="true">
              <ScanEye class="size-4 text-orange-600 dark:text-orange-300" />
            </span>
            <div class="min-w-0 flex-1 text-ink-2">
              <p>
                <span class="font-medium text-ink">{e().actor}</span> {describeEvent(e())}
              </p>
              <Show when={e().data?.note}>
                <div class="mt-1 rounded-xl bg-fill px-3 py-2 text-[15px] text-ink">
                  <Markdown text={String(e().data!.note)} />
                </div>
              </Show>
            </div>
            <span class="shrink-0 text-xs text-ink-3" title={dateTime(x().at)}>
              {ago(x().at, now())}
            </span>
          </li>
        )}
      </Match>
      <Match when={x().event}>{(e) => line(e().actor, describeEvent(e()))}</Match>
      <Match when={x().test_run}>
        {(r) =>
          line(
            r().run_by,
            <>
              recorded a {r().result === 'pass' ? 'passing' : r().result === 'fail' ? 'failing' : 'skipped'} run of “{r().test}”
              <Show when={r().commit_sha}>
                {' '}at <span class="font-mono text-xs">{r().commit_sha!.slice(0, 10)}</span>
              </Show>
            </>,
          )
        }
      </Match>
      <Match when={x().doc}>
        {(d) =>
          line(
            d().added_by,
            <>
              linked documentation{' '}
              <Show when={d().url} fallback={<span class="font-medium text-ink">“{d().title}”</span>}>
                <a href={d().url!} target="_blank" rel="noopener noreferrer" class="font-medium text-accent-text hover:underline">
                  {d().title}
                </a>
              </Show>
            </>,
          )
        }
      </Match>
      <Match when={x().message?.kind === 'system' && x().message}>
        {(m) => line(m().author.username, <>in chat: {m().body}</>)}
      </Match>
      <Match when={x().message}>{(m) => <ChatEntry m={m()} />}</Match>
    </Switch>
  );
}

function ChatEntry(props: { m: ChatMessage }) {
  const m = () => props.m;
  return (
    <li class="flex gap-3" data-timeline="message">
      <Avatar name={m().author.username} agent={m().author.kind === 'agent'} size="md" />
      <div class="min-w-0 flex-1 rounded-2xl bg-accent-soft/40 px-4 py-3 ring-1 ring-line">
        <div class="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span class="font-semibold text-ink">{m().author.display_name || m().author.username}</span>
          <A href={messageLink(m())} class="inline-flex items-center gap-1 text-xs font-medium text-accent-text hover:underline">
            <MessagesSquare class="size-3" aria-hidden="true" />
            {m().parent_id ? `Reply in #${m().channel}` : `Thread in #${m().channel}`}
          </A>
          <span class="ml-auto text-xs text-ink-3" title={dateTime(m().created_at)}>
            {ago(m().created_at, now())}
          </span>
        </div>
        <Show when={m().body.trim()}>
          <Markdown text={m().body} />
        </Show>
        <AttachmentList items={m().attachments} />
      </div>
    </li>
  );
}

function NoteComposer(props: { issue: IssueDetail; onAdded: () => void }) {
  const [body, setBody] = createSignal('');
  const [kind, setKind] = createSignal<string>('comment');
  const [priv, setPriv] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [mode, setMode] = createSignal<'write' | 'preview'>('write');
  const canNote = () => can(props.issue.project, 'reporter');
  const canPrivate = () => can(props.issue.project, 'developer');
  const uploads = createUploads(() => 10);
  const addFiles = (files: File[]) => {
    const problem = uploads.add(files);
    if (problem) toast(problem, 'error');
  };
  const drop = createDropTarget(addFiles);
  const ready = () => (!!body().trim() || uploads.ready().length > 0) && !uploads.busy() && !uploads.failed();
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!ready()) return;
    setBusy(true);
    setError(null);
    try {
      const ids = uploads.ready().map((a) => a.id);
      await api.post(
        `/issues/${enc(props.issue.key)}/notes`,
        { body: body(), kind: kind(), visibility: priv() ? 'private' : 'public', ...(ids.length ? { attachment_ids: ids } : {}) },
        { 'Idempotency-Key': crypto.randomUUID() },
      );
      uploads.clear();
      setBody('');
      setPriv(false);
      setKind('comment');
      setMode('write');
      props.onAdded();
      toast('Note added');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Show when={canNote()}>
        <form onSubmit={submit} class={cx('mt-1 rounded-2xl bg-surface p-3 shadow-card ring-1 ring-line', drop.over() && 'ring-2 ring-accent')} {...drop.handlers}>
          <div class="mb-2 flex items-center gap-2">
            <Segmented
              label="Note editor"
              size="sm"
              options={[
                { value: 'write', label: 'Write' },
                { value: 'preview', label: 'Preview' },
              ]}
              value={mode()}
              onChange={setMode}
            />
            <span class="ml-auto text-xs text-ink-3">Markdown supported</span>
          </div>
          <Show
            when={mode() === 'preview'}
            fallback={
              <>
                <label for="note-body" class="sr-only">
                  Add a note
                </label>
                <TextArea
                  id="note-body"
                  placeholder="Add a note…"
                  value={body()}
                  onInput={(e) => setBody(e.currentTarget.value)}
                  onPaste={(e) => {
                    const files = filesFrom(e.clipboardData);
                    if (!files.length) return;
                    e.preventDefault();
                    addFiles(files);
                  }}
                  class="min-h-20"
                />
              </>
            }
          >
            <div aria-label="Note preview" role="region" class="min-h-20 rounded-xl bg-fill/60 px-3 py-2.5 ring-1 ring-line">
              <Show when={body().trim()} fallback={<p class="text-[15px] text-ink-3">Nothing to preview.</p>}>
                <Markdown text={body()} />
              </Show>
            </div>
          </Show>
          <UploadTray uploads={uploads} class="mt-2" />
          <Show when={error()}>
            <ErrorBox error={error()} class="mt-2" />
          </Show>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <AttachButtons onFiles={addFiles} />
            <label class="relative">
              <span class="sr-only">Note kind</span>
              <select
                value={kind()}
                onChange={(e) => setKind(e.currentTarget.value)}
                class="h-8 appearance-none rounded-full bg-fill pr-3 pl-3 text-[13px] font-medium text-ink-2 outline-none focus:ring-2 focus:ring-accent"
              >
                <For each={NOTE_KINDS}>{(k) => <option value={k}>{label(k)}</option>}</For>
              </select>
            </label>
            <Show when={canPrivate()}>
              <label class="inline-flex h-8 cursor-pointer items-center gap-2 rounded-full px-2 text-[13px] font-medium text-ink-2 hover:bg-fill">
                <input type="checkbox" checked={priv()} onChange={(e) => setPriv(e.currentTarget.checked)} class="size-4 accent-[var(--df-accent)]" />
                <Lock class="size-3.5" aria-hidden="true" /> Private
              </label>
            </Show>
            <Button type="submit" variant="primary" size="sm" class="ml-auto" busy={busy()} disabled={!ready()}>
              Add note
            </Button>
          </div>
        </form>
      </Show>
    </>
  );
}

function describeEvent(e: IssueDetail['history'][number]): string {
  switch (e.type) {
    case 'created':
      return 'reported this issue';
    case 'status_changed':
      return `changed status from ${label(e.old)} to ${label(e.new)}${e.data?.reason === 'regression' ? ' (regression)' : ''}`;
    case 'updated':
      return e.new == null || e.new === '' ? `cleared ${label(e.field).toLowerCase()}` : `set ${label(e.field).toLowerCase()} to ${['description', 'steps', 'actual', 'expected', 'acceptance_criteria'].includes(e.field ?? '') ? 'new text' : e.new}`;
    case 'note_added':
      return `added ${e.data?.visibility === 'private' ? 'a private' : 'a'} ${e.data?.kind ?? 'comment'} note`;
    case 'occurrence':
      return `reported another occurrence (${e.new})`;
    case 'claimed':
      return 'claimed it';
    case 'claim_renewed':
      return 'renewed the claim';
    case 'claim_released':
      return 'released the claim';
    case 'tag_added':
      return `added tag #${e.new}`;
    case 'tag_removed':
      return `removed tag #${e.old}`;
    case 'linked':
      return `linked ${String(e.new).replace(/_/g, ' ')}`;
    case 'attachment_added':
      return `attached ${e.new}${e.data?.note_id ? ' to a note' : ''}`;
    case 'attachment_hidden':
      return `removed the file ${e.old}`;
    case 'attachment_restored':
      return `restored the file ${e.new}`;
    case 'review_requested':
      return 'asked for a review';
    case 'review_submitted':
      return e.new === 'approved' ? 'approved the work' : 'requested changes';
    case 'review_withdrawn':
      return 'withdrew the review request';
    default:
      return testEventText(e) ?? label(e.type).toLowerCase();
  }
}


function Tags(props: { issue: IssueDetail; onChange: (d: IssueDetail) => void }) {
  const [draft, setDraft] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const add = async (e: SubmitEvent) => {
    e.preventDefault();
    const t = draft().trim().replace(/^#/, '').toLowerCase();
    if (!t || props.issue.tags.includes(t)) return setDraft('');
    setBusy(true);
    try {
      props.onChange(await api.patch<IssueDetail>(`/issues/${enc(props.issue.key)}`, { tags: [...props.issue.tags, t], expected_revision: props.issue.revision }));
      setDraft('');
    } catch (err) {
      toast(conflictText(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group title="Tags">
      <div class="flex flex-wrap items-center gap-1.5 px-4 py-3">
        <For each={props.issue.tags} fallback={<span class="text-[15px] text-ink-3">No tags</span>}>
          {(t) => (
            <A href={`/?tag=${enc(t)}&status=all`} class="rounded-full">
              <Tag name={t} />
            </A>
          )}
        </For>
      </div>
      <Show when={can(props.issue.project, 'updater')}>
        <form onSubmit={add} class="flex items-center gap-2 px-4 py-2">
          <label class="flex-1">
            <span class="sr-only">Add a tag</span>
            <input
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              placeholder="Add a tag"
              class="h-8 w-full bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-3"
            />
          </label>
          <Button type="submit" size="sm" variant="plain" busy={busy()} disabled={!draft().trim()} icon={<Plus class="size-4" aria-hidden="true" />}>
            Add
          </Button>
        </form>
      </Show>
    </Group>
  );
}

function Links(props: { issue: IssueDetail; onAdd: () => void }) {
  return (
    <Group
      title="Links"
      action={
        <Show when={can(props.issue.project, 'updater')}>
          <button type="button" class="text-sm font-medium text-accent-text hover:underline" onClick={props.onAdd}>
            Add
          </button>
        </Show>
      }
    >
      <Show when={props.issue.links.length} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No linked issues</p>}>
        <For each={props.issue.links}>
          {(l) => (
            <A href={`/issues/${l.issue}`} class="flex items-center gap-3 px-4 py-2.5 hover:bg-fill/60">
              <span class={cx('size-2 shrink-0 rounded-full', statusDot(l.status))} title={label(l.status)} aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <span class="block text-xs text-ink-3">{label(l.type)}</span>
                <span class="block truncate text-[15px]">
                  <span class="font-mono text-[13px] text-ink-2">{l.issue}</span> {l.summary}
                </span>
              </span>
              <span class="sr-only">{label(l.status)}</span>
            </A>
          )}
        </For>
      </Show>
    </Group>
  );
}

// ------------------------------------------------------------------ sheets

function conflictText(e: unknown) {
  if (e instanceof ApiError && e.code === 'REVISION_CONFLICT') return 'Someone changed this issue while you were editing. Reload it to see their changes, then try again.';
  return e instanceof Error ? e.message : String(e);
}

function Conflict(props: { error: unknown; onReload: () => void }) {
  return (
    <Switch>
      <Match when={props.error instanceof ApiError && (props.error as ApiError).code === 'REVISION_CONFLICT'}>
        <div role="alert" class="flex gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-[15px] dark:bg-amber-400/10">
          <TriangleAlert class="mt-0.5 size-5 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden="true" />
          <div>
            <p class="font-medium">This issue changed while you were editing</p>
            <p class="mt-0.5 text-sm text-ink-2">Someone (or an agent) saved a newer version. Reload to see it, then make your change again.</p>
            <Button size="sm" class="mt-2" onClick={props.onReload}>
              Reload issue
            </Button>
          </div>
        </div>
      </Match>
      <Match when={props.error}>
        <ErrorBox error={props.error} />
      </Match>
    </Switch>
  );
}

function developers(project: Project | undefined) {
  const users = store.users() ?? [];
  const devs = new Set((project?.members ?? []).filter((m) => ROLE_LEVEL[m.role] >= ROLE_LEVEL.developer).map((m) => m.username));
  return users.filter((u) => u.is_admin || devs.has(u.username));
}

function TransitionSheet(props: {
  open: boolean;
  issue: IssueDetail;
  project: Project | undefined;
  initial: Status | null;
  onClose: () => void;
  onDone: (d: IssueDetail) => void;
  onReload: () => void;
}) {
  const [to, setTo] = createSignal<Status | null>(null);
  const [resolution, setResolution] = createSignal('fixed');
  const [handler, setHandler] = createSignal('');
  const [dup, setDup] = createSignal('');
  const [fixedVersion, setFixedVersion] = createSignal('');
  const [commit, setCommit] = createSignal('');
  const [note, setNote] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const target = () => to() ?? props.initial ?? props.issue.allowed_transitions[0] ?? null;
  const done = () => target() === 'resolved' || target() === 'closed';

  const reset = () => {
    setTo(null);
    setResolution('fixed');
    setHandler('');
    setDup('');
    setFixedVersion('');
    setCommit('');
    setNote('');
    setError(null);
  };
  const close = () => {
    reset();
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const t = target();
    if (!t) return;
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { status: t, expected_revision: props.issue.revision };
      if (done()) {
        body.resolution = resolution();
        if (resolution() === 'duplicate') body.duplicate_of = dup().trim();
        if (fixedVersion()) body.fixed_version = fixedVersion();
        if (commit().trim()) body.commit_sha = commit().trim();
      }
      if (t === 'assigned' && handler()) body.handler = handler();
      if (note().trim()) body.note = note().trim();
      const d = await api.post<IssueDetail>(`/issues/${enc(props.issue.key)}/transition`, body);
      reset();
      props.onDone(d);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      open={props.open}
      onClose={close}
      title={`Change status of ${props.issue.key}`}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="transition-form" variant="primary" busy={busy()} disabled={!target()}>
            {target() ? `Move to ${label(target()!)}` : 'Move'}
          </Button>
        </>
      }
    >
      <form id="transition-form" onSubmit={submit} class="flex flex-col gap-4">
        <fieldset>
          <legend class="mb-2 text-[13px] font-medium text-ink-2">
            From <StatusPill status={props.issue.status} class="mx-1" /> to
          </legend>
          <div class="flex flex-wrap gap-2" role="radiogroup">
            <For each={props.issue.allowed_transitions}>
              {(s) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={target() === s}
                  onClick={() => setTo(s)}
                  class={cx(
                    'inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-sm font-medium ring-1 transition-colors',
                    target() === s ? 'bg-accent-soft text-accent-text ring-accent' : 'bg-surface text-ink-2 ring-line hover:bg-fill',
                  )}
                >
                  <span class={cx('size-2 rounded-full', statusDot(s))} aria-hidden="true" />
                  {label(s)}
                </button>
              )}
            </For>
          </div>
        </fieldset>
        <Show when={done()}>
          <Field label="Resolution" id="t-res">
            <Select id="t-res" value={resolution()} onChange={(e) => setResolution(e.currentTarget.value)} options={opts(RESOLUTIONS)} />
          </Field>
          <Show when={resolution() === 'duplicate'}>
            <Field label="Duplicate of" id="t-dup" hint="The key of the issue this one duplicates, e.g. YT-12">
              <Input id="t-dup" value={dup()} onInput={(e) => setDup(e.currentTarget.value)} placeholder="YT-12" required autocapitalize="characters" />
            </Field>
          </Show>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Fixed in version" id="t-ver">
              <Select
                id="t-ver"
                value={fixedVersion()}
                onChange={(e) => setFixedVersion(e.currentTarget.value)}
                options={opts((props.project?.versions ?? []).map((v) => v.name), 'Not set')}
              />
            </Field>
            <Field label="Commit" id="t-commit">
              <Input id="t-commit" value={commit()} onInput={(e) => setCommit(e.currentTarget.value)} placeholder="abc1234" class="font-mono" spellcheck={false} />
            </Field>
          </div>
        </Show>
        <Show when={target() === 'assigned'}>
          <Field label="Handler" id="t-handler" hint="Defaults to the current handler, then you">
            <Select
              id="t-handler"
              value={handler()}
              onChange={(e) => setHandler(e.currentTarget.value)}
              options={[{ value: '', label: props.issue.handler ? `Keep ${props.issue.handler}` : 'Me' }, ...developers(props.project).map((u) => ({ value: u.username, label: u.username }))]}
            />
          </Field>
        </Show>
        <Field
          label="Note"
          id="t-note"
          hint={
            target() === 'review' || props.issue.status === 'review'
              ? 'Kept with the review. Markdown supported.'
              : target() === 'resolved'
                ? 'Posted as a fix note. Markdown supported.'
                : 'Optional. Markdown supported.'
          }
        >
          <TextArea id="t-note" value={note()} onInput={(e) => setNote(e.currentTarget.value)} placeholder="Why the change?" />
        </Field>
        <Show when={error()}>
          <Conflict
            error={error()}
            onReload={() => {
              setError(null);
              props.onReload();
            }}
          />
        </Show>
      </form>
    </Sheet>
  );
}

/** Ask for a review (mode request), or decide one (mode review): approve to resolve, or request changes. */
function ReviewSheet(props: {
  open: boolean;
  mode: 'request' | 'review';
  issue: IssueDetail;
  project: Project | undefined;
  onClose: () => void;
  onDone: (d: IssueDetail, what: string) => void;
  onReload: () => void;
}) {
  const [verdict, setVerdict] = createSignal<'approve' | 'request_changes'>('approve');
  const [note, setNote] = createSignal('');
  const [fixedVersion, setFixedVersion] = createSignal('');
  const [commit, setCommit] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const reset = () => {
    setVerdict('approve');
    setNote('');
    setFixedVersion('');
    setCommit('');
    setError(null);
  };
  const close = () => {
    reset();
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const key = enc(props.issue.key);
      let d: IssueDetail;
      let what: string;
      if (props.mode === 'request') {
        d = await api.post<IssueDetail>(`/issues/${key}/review`, { note: note().trim(), expected_revision: props.issue.revision });
        what = `${props.issue.key} is waiting for review`;
      } else {
        const body: Record<string, unknown> = { verdict: verdict(), note: note().trim(), expected_revision: props.issue.revision };
        if (verdict() === 'approve') {
          if (fixedVersion()) body.fixed_version = fixedVersion();
          if (commit().trim()) body.commit_sha = commit().trim();
        }
        d = await api.post<IssueDetail>(`/issues/${key}/review/submit`, body);
        what = verdict() === 'approve' ? `Approved: ${props.issue.key} is resolved` : `Changes requested: ${props.issue.key} is back with ${d.handler ?? 'its handler'}`;
      }
      reset();
      props.onDone(d, what);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const approving = () => props.mode === 'review' && verdict() === 'approve';
  return (
    <Sheet
      open={props.open}
      onClose={close}
      title={props.mode === 'request' ? `Request review of ${props.issue.key}` : `Review ${props.issue.key}`}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            type="submit"
            form="review-form"
            variant="primary"
            busy={busy()}
            disabled={props.mode === 'review' && verdict() === 'request_changes' && !note().trim()}
          >
            {props.mode === 'request' ? 'Request review' : approving() ? 'Approve and resolve' : 'Request changes'}
          </Button>
        </>
      }
    >
      <form id="review-form" onSubmit={submit} class="flex flex-col gap-4">
        <Show when={props.mode === 'request'}>
          <p class="text-[15px] text-ink-2">
            The issue moves to review and any claim is released. Someone else on the project approves it or asks for changes; you can't approve your own work.
          </p>
        </Show>
        <Show when={props.mode === 'review' && props.issue.review}>
          {(r) => (
            <div class="rounded-xl bg-fill px-3 py-2 text-[15px]">
              <p class="text-sm text-ink-2">
                <span class="font-medium text-ink">{r().requested_by}</span> asked for review
              </p>
              <Show when={r().note}>
                <Markdown text={r().note} />
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.mode === 'review'}>
          <Segmented
            label="Verdict"
            value={verdict()}
            onChange={(v) => setVerdict(v as 'approve' | 'request_changes')}
            options={[
              { value: 'approve', label: 'Approve' },
              { value: 'request_changes', label: 'Request changes' },
            ]}
          />
        </Show>
        <Show when={approving()}>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Fixed in version" id="r-ver">
              <Select
                id="r-ver"
                value={fixedVersion()}
                onChange={(e) => setFixedVersion(e.currentTarget.value)}
                options={opts((props.project?.versions ?? []).map((v) => v.name), 'Not set')}
              />
            </Field>
            <Field label="Commit reviewed" id="r-commit">
              <Input id="r-commit" value={commit()} onInput={(e) => setCommit(e.currentTarget.value)} placeholder="abc1234" class="font-mono" spellcheck={false} />
            </Field>
          </div>
        </Show>
        <Field
          label={props.mode === 'request' ? 'What to look at' : verdict() === 'approve' ? 'Note' : 'What must change'}
          id="r-note"
          hint={
            props.mode === 'request'
              ? 'What changed, where, and how it was tested. Markdown supported.'
              : verdict() === 'approve'
                ? 'Optional: what you checked. Markdown supported.'
                : 'Required. The issue goes back to its handler with this note.'
          }
        >
          <TextArea id="r-note" value={note()} onInput={(e) => setNote(e.currentTarget.value)} />
        </Field>
        <Show when={error()}>
          <Conflict
            error={error()}
            onReload={() => {
              setError(null);
              props.onReload();
            }}
          />
        </Show>
      </form>
    </Sheet>
  );
}

function EditSheet(props: {
  open: boolean;
  issue: IssueDetail;
  project: Project | undefined;
  onClose: () => void;
  onDone: (d: IssueDetail) => void;
  onReload: () => void;
}) {
  // The form starts from the issue as it was when the sheet opened; the revision travels with it.
  const snapshot = createMemo(() => (props.open ? { ...props.issue } : null));
  const [form, setForm] = createSignal<Record<string, string>>({});
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const v = (k: string) => form()[k] ?? initialValue(snapshot(), k);
  const set = (k: string) => (e: { currentTarget: { value: string } }) => setForm((f) => ({ ...f, [k]: e.currentTarget.value }));

  const close = () => {
    setForm({});
    setError(null);
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const s = snapshot();
    if (!s) return;
    const body: Record<string, unknown> = { expected_revision: s.revision };
    for (const [k, val] of Object.entries(form())) {
      if (val === initialValue(s, k)) continue;
      if (k === 'tags') body.tags = val.split(',').map((t) => t.trim()).filter(Boolean);
      else if (['category', 'target_version', 'handler', 'commit_sha', 'branch'].includes(k)) body[k] = val.trim() || null;
      else body[k] = val;
    }
    if (Object.keys(body).length === 1) return close();
    setBusy(true);
    setError(null);
    try {
      const d = await api.patch<IssueDetail>(`/issues/${enc(s.key)}`, body);
      setForm({});
      props.onDone(d);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      open={props.open}
      onClose={close}
      wide
      title={`Edit ${props.issue.key}`}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="edit-form" variant="primary" busy={busy()} disabled={!Object.keys(form()).length}>
            Save
          </Button>
        </>
      }
    >
      <form id="edit-form" onSubmit={submit} class="flex flex-col gap-4">
        <Field label="Summary" id="e-summary">
          <Input id="e-summary" value={v('summary')} onInput={set('summary')} required minLength={3} maxLength={255} />
        </Field>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Field label="Severity" id="e-sev">
            <Select id="e-sev" value={v('severity')} onChange={set('severity')} options={opts(SEVERITIES)} />
          </Field>
          <Field label="Priority" id="e-pri">
            <Select id="e-pri" value={v('priority')} onChange={set('priority')} options={opts(PRIORITIES)} />
          </Field>
          <Field label="Reproducible" id="e-rep" class="col-span-2 sm:col-span-1">
            <Select id="e-rep" value={v('reproducibility')} onChange={set('reproducibility')} options={opts(REPRODUCIBILITY)} />
          </Field>
          <Field label="Category" id="e-cat">
            <Select id="e-cat" value={v('category')} onChange={set('category')} options={opts(props.project?.categories ?? [], 'None')} />
          </Field>
          <Field label="Target version" id="e-ver">
            <Select
              id="e-ver"
              value={v('target_version')}
              onChange={set('target_version')}
              options={opts((props.project?.versions ?? []).filter((x) => !x.released).map((x) => x.name), 'None')}
            />
          </Field>
          <Field label="Handler" id="e-handler" class="col-span-2 sm:col-span-1">
            <Select
              id="e-handler"
              value={v('handler')}
              onChange={set('handler')}
              options={[{ value: '', label: 'Unassigned' }, ...developers(props.project).map((u) => ({ value: u.username, label: u.username }))]}
            />
          </Field>
        </div>
        <Field label="Description" id="e-desc" hint="Markdown supported">
          <TextArea id="e-desc" value={v('description')} onInput={set('description')} />
        </Field>
        <Field label="Acceptance criteria" id="e-acc" hint="A checklist of what must be true for this to be done, e.g. “- [ ] Calls survive 30 s idle”. Needed for the issue to be Ready.">
          <TextArea id="e-acc" value={v('acceptance_criteria')} onInput={set('acceptance_criteria')} />
        </Field>
        <Field label="Steps to reproduce" id="e-steps">
          <TextArea id="e-steps" value={v('steps')} onInput={set('steps')} />
        </Field>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Expected" id="e-exp">
            <TextArea id="e-exp" value={v('expected')} onInput={set('expected')} />
          </Field>
          <Field label="Actual" id="e-act">
            <TextArea id="e-act" value={v('actual')} onInput={set('actual')} />
          </Field>
        </div>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Commit" id="e-commit">
            <Input id="e-commit" value={v('commit_sha')} onInput={set('commit_sha')} class="font-mono" spellcheck={false} />
          </Field>
          <Field label="Branch" id="e-branch">
            <Input id="e-branch" value={v('branch')} onInput={set('branch')} class="font-mono" spellcheck={false} />
          </Field>
        </div>
        <Field label="Tags" id="e-tags" hint="Comma-separated; replaces the current set">
          <Input id="e-tags" value={v('tags')} onInput={set('tags')} placeholder="ble, android" />
        </Field>
        <Show when={error()}>
          <Conflict
            error={error()}
            onReload={() => {
              setForm({});
              setError(null);
              props.onReload();
            }}
          />
        </Show>
      </form>
    </Sheet>
  );
}

function initialValue(s: IssueDetail | null, k: string): string {
  if (!s) return '';
  if (k === 'tags') return s.tags.join(', ');
  const val = (s as unknown as Record<string, unknown>)[k];
  return val == null ? '' : String(val);
}

function LinkSheet(props: { open: boolean; issue: IssueDetail; onClose: () => void; onDone: () => void }) {
  const [type, setType] = createSignal('related_to');
  const [target, setTarget] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const close = () => {
    setTarget('');
    setError(null);
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post(`/issues/${enc(props.issue.key)}/links`, { type: type(), target: target().trim().toUpperCase() });
      setTarget('');
      props.onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={props.open}
      onClose={close}
      title={`Link ${props.issue.key}`}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="link-form" variant="primary" busy={busy()} disabled={!target().trim()}>
            Link
          </Button>
        </>
      }
    >
      <form id="link-form" onSubmit={submit} class="flex flex-col gap-4">
        <Field label={`${props.issue.key} is…`} id="l-type">
          <Select id="l-type" value={type()} onChange={(e) => setType(e.currentTarget.value)} options={opts(LINK_TYPES)} />
        </Field>
        <Field label="Other issue" id="l-target">
          <Input id="l-target" value={target()} onInput={(e) => setTarget(e.currentTarget.value)} placeholder="YT-12" required autocapitalize="characters" />
        </Field>
        <Show when={error()}>
          <ErrorBox error={error()} />
        </Show>
      </form>
    </Sheet>
  );
}
