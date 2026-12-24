import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onCleanup, type JSX } from 'solid-js';
import { A, useLocation, useParams } from '@solidjs/router';
import {
  Bell, BellOff, Bot, Check, ChevronLeft, CircleDashed, GitBranch, History, Link2, ListChecks, Lock, MessagesSquare, Paperclip, Pencil, Plus, Repeat,
  ScanEye, ShieldCheck, TriangleAlert, X, CircleHelp,
} from 'lucide-solid';
import { createUploads, filesFrom, type Attachment } from '../lib/attachments';
import { AttachButtons, AttachmentList, UploadTray, createDropTarget } from '../components/Attachments';
import {
  api, enc, ApiError, LINK_TYPES, NOTE_KINDS, PRE_WORK_STATUSES, PRIORITIES, REPRODUCIBILITY, RESOLUTIONS, ROLE_LEVEL, SEVERITIES, TICKET_TYPES,
  type DoneRule, type IssueDetail, type Note, type Project, type Status, type Timeline as TimelineT, type TimelineItem,
} from '../lib/api';
import { waiting } from '../lib/waiting';
import { messageLink, type Message as ChatMessage } from '../lib/chat';
import { chat } from '../lib/chatStore';
import { ago, dateTime, label, timeLeft } from '../lib/format';
import { can, canWrite, isAgent, now, store, toast } from '../lib/store';
import {
  Avatar, Button, ErrorBox, Field, Group, Input, PageHeader, PriorityBadge, Row, Segmented, Select, SeverityBadge, Sheet, Skeleton,
  StatusPill, TextArea, TypeBadge, TypeIcon, cx, opts, statusDot,
} from '../components/ui';
import { Markdown } from '../components/Markdown';
import { InlineLine, InlineMarkdown, InlineSelectRow, isRevisionConflict, type EditCtx } from '../components/InlineEdit';
import { applyTagOp, normalizeTag } from '../lib/inlineEdit';
import { Occurrences } from '../components/IssueRow';
import { IssueTests, testEventText } from '../components/IssueTests';
import { IssueDocs } from '../components/IssueDocs';
import { IssueCode } from '../components/git/IssueCode';
import { IssueRuns } from '../components/runs/IssueRuns';
import { runEventText } from '../lib/runs';
import { DiscussInChat, MentionedInChat } from '../components/IssueChat';
import { safe } from '../lib/resource';
import { ASK_KIND_LABEL, AskControls, AskQuestion } from '../components/AskCard';
import { MentionMarkdown, MentionTextArea } from '../components/MentionText';
import { asks as askApi, type Ask } from '../lib/api';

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

  const [sheet, setSheet] = createSignal<null | 'status' | 'link' | 'request-review' | 'review' | 'signoff-request' | 'signoff-approve' | 'signoff-decline'>(null);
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
      toast(on ? 'Watching this ticket' : 'Stopped watching');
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
    for (const w of d.warnings ?? [])
      toast(['NO_TEST_RUN', 'TESTS_FAILING', 'TESTS_NOT_VERIFIED'].includes(w.code) ? `${w.message}. Record the test that proves the fix.` : `${w.message}.`, 'info');
  };
  /** Sign-off: people who manage the project decide it; developers (agents mostly) ask for it. */
  const canAskSignoff = () =>
    !!i() && canWrite() && can(i()!.project, 'developer') && i()!.status !== 'closed' && ['needed', 'declined'].includes(i()!.signoff.state);

  /** Fields edit in place for people whose role on the project allows updates (and whose token can write). */
  const canEdit = () => !!i() && can(i()!.project, 'updater');
  const edit: EditCtx = {
    issue: () => i()!,
    onSaved: (d) => {
      mutate(d);
      showWarnings(d);
    },
    onFresh: (d) => mutate(d),
  };

  // Opening a ticket clears the signed-in person's @mentions in its notes (once per ticket shown), and their count.
  let readFor = '';
  createEffect(() => {
    const key = i()?.key;
    if (!key || key === readFor || !store.me()) return;
    readFor = key;
    askApi
      .readMentions(key)
      .then((r) => {
        if (r.marked) void waiting.refresh();
      })
      .catch(() => {});
  });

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
        <PageHeader title="Ticket" back={<BackLink />} />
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
                <InlineLine ctx={edit} field="summary" name="summary" canEdit={canEdit()} minLength={3} maxLength={255} viewClass="mt-1">
                  <h2 class="min-w-0 text-[22px] leading-snug font-bold tracking-tight text-balance sm:text-[26px]">{it().summary}</h2>
                </InlineLine>
                <div class="mt-3 flex flex-wrap items-center gap-2">
                  <StatusPill status={it().status} />
                  <Show when={it().resolution !== 'open'}>
                    <span class="text-xs text-ink-3">{label(it().resolution)}</span>
                  </Show>
                  <TypeBadge type={it().type} />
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
                      <span class="font-medium">This matched an existing ticket,</span> so your report was added as an occurrence instead of a new ticket.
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

                <Show when={it().ask}>
                  {(a) => (
                    <AskBanner
                      ask={a()}
                      onDone={() => {
                        void refetch();
                        void waiting.refresh();
                      }}
                    />
                  )}
                </Show>

                <SignoffBanner
                  issue={it()}
                  canAsk={canAskSignoff()}
                  canDecide={canWrite() && it().can_sign_off}
                  onAsk={() => setSheet('signoff-request')}
                  onApprove={() => setSheet('signoff-approve')}
                  onDecline={() => setSheet('signoff-decline')}
                />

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
                    <Body issue={it()} ctx={edit} canEdit={canEdit()} />
                    <IssueAttachments issue={it()} onChange={refetch} />
                    <IssueTests issue={it()} />
                    <Show when={it().code}>
                      <IssueCode issue={it()} />
                    </Show>
                    <IssueRuns issue={it()} />
                    <IssueDocs issue={it()} />
                    <Show when={it().asks?.length}>
                      <PastAsks asks={it().asks!} />
                    </Show>
                    <Timeline issue={it()} onAdded={refetch} />
                    <MentionedInChat issueKey={it().key} />
                  </div>
                  <aside class="flex min-w-0 flex-col gap-6" aria-label="Details">
                    <Readiness issue={it()} />
                    <DoneChecklist issue={it()} />
                    <Details
                      issue={it()}
                      project={project()}
                      ctx={edit}
                      canEdit={canEdit()}
                      onStatus={
                        canWrite() && it().allowed_transitions.length
                          ? () => {
                              setNextStatus(null);
                              setSheet('status');
                            }
                          : undefined
                      }
                    />
                    <Show when={it().environment && Object.keys(it().environment!).length}>
                      <Group title="Environment">
                        <For each={Object.entries(it().environment!)}>
                          {([k, v]) => <Row label={envLabel(k)}>{typeof v === 'string' ? v : JSON.stringify(v)}</Row>}
                        </For>
                      </Group>
                    </Show>
                    <Tags issue={it()} ctx={edit} canEdit={canEdit()} />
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
                  void waiting.refresh();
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
                  void waiting.refresh();
                }}
                onReload={refetch}
              />
              <SignoffSheet
                open={sheet() === 'signoff-request' || sheet() === 'signoff-approve' || sheet() === 'signoff-decline'}
                mode={sheet() === 'signoff-approve' ? 'approve' : sheet() === 'signoff-decline' ? 'decline' : 'request'}
                issue={it()}
                onClose={() => setSheet(null)}
                onDone={(d, what) => {
                  mutate(d);
                  setSheet(null);
                  toast(what);
                  void waiting.refresh();
                }}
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
      Tickets
    </A>
  );
}

const BODY_FIELDS = [
  { field: 'description', title: 'Description' },
  {
    field: 'acceptance_criteria',
    title: 'Acceptance criteria',
    hint: 'A checklist of what must be true for this to be done, e.g. “- [ ] Calls survive 30 s idle”. Needed for the ticket to be Ready.',
  },
  { field: 'steps', title: 'Steps to reproduce' },
  { field: 'expected', title: 'Expected' },
  { field: 'actual', title: 'Actual' },
] as const;

/** The issue's Markdown fields. Empty ones are hidden, and offered as "Add …" buttons to people who can edit. */
function Body(props: { issue: IssueDetail; ctx: EditCtx; canEdit: boolean }) {
  const [editing, setEditing] = createSignal<string[]>([]);
  const value = (f: string) => ((props.issue as unknown as Record<string, string | null>)[f] ?? '').trim();
  const isEditing = (f: string) => editing().includes(f);
  const setFieldEditing = (f: string) => (on: boolean) => setEditing((e) => (on ? (e.includes(f) ? e : [...e, f]) : e.filter((x) => x !== f)));
  const shown = (f: string) => !!value(f) || isEditing(f);
  const missing = () => BODY_FIELDS.filter((f) => !shown(f.field));
  return (
    <Show
      when={BODY_FIELDS.some((f) => shown(f.field)) || props.canEdit}
      fallback={<p class="rounded-2xl bg-surface px-4 py-4 text-[15px] text-ink-3 ring-1 ring-line">No description yet.</p>}
    >
      <div class="rounded-2xl bg-surface px-4 py-1 shadow-card ring-1 ring-line sm:px-5">
        <For each={BODY_FIELDS}>
          {(f) => (
            <Show when={shown(f.field)}>
              <InlineMarkdown
                ctx={props.ctx}
                field={f.field}
                title={f.title}
                hint={'hint' in f ? f.hint : undefined}
                canEdit={props.canEdit}
                editing={isEditing(f.field)}
                setEditing={setFieldEditing(f.field)}
              />
            </Show>
          )}
        </For>
        <Show when={props.canEdit && missing().length}>
          <div class="flex flex-wrap items-center gap-1.5 border-t border-line py-3 first:border-0">
            <Show when={!BODY_FIELDS.some((f) => shown(f.field))}>
              <span class="mr-1 text-[15px] text-ink-3">No description yet.</span>
            </Show>
            <For each={missing()}>
              {(f) => (
                <button
                  type="button"
                  id={`add-${f.field}`}
                  aria-label={`Add ${f.title.toLowerCase()}`}
                  onClick={() => setFieldEditing(f.field)(true)}
                  class="inline-flex h-8 items-center gap-1 rounded-full bg-fill px-3 text-[13px] font-medium text-ink-2 hover:bg-fill-strong hover:text-ink"
                >
                  <Plus class="size-3.5" aria-hidden="true" />
                  {f.title}
                </button>
              )}
            </For>
          </div>
        </Show>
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
            <p class="mt-1 text-xs text-ink-3">{props.issue.project} hands agents only Ready tickets.</p>
          </Show>
        </div>
      </section>
    </Show>
  );
}

function Details(props: { issue: IssueDetail; project: Project | undefined; ctx: EditCtx; canEdit: boolean; onStatus?: () => void }) {
  const i = () => props.issue;
  const mono = (v: string) => <span class="font-mono text-[13px] break-all">{v}</span>;
  const none = (text = 'None') => <span class="text-ink-3">{text}</span>;
  /** Commit and branch: one line each, shown to editors even when empty so they can be set. */
  const line = (field: 'commit_sha' | 'branch', name: string, view: () => JSX.Element) => (
    <Show when={props.canEdit || i()[field]}>
      <div class="px-4 py-2.5">
        <InlineLine
          ctx={props.ctx}
          field={field}
          name={name.toLowerCase()}
          canEdit={props.canEdit}
          mono
          compact
          maxLength={field === 'branch' ? 200 : 64}
          viewClass="min-h-6 items-center!"
        >
          <span class="shrink-0 text-[15px] text-ink-2">{name}</span>
          <span class="ml-auto min-w-0 text-right text-[15px] break-words text-ink">{i()[field] ? view() : none()}</span>
        </InlineLine>
      </div>
    </Show>
  );
  return (
    <Group title="Details">
      <Row label="Status">
        <Show when={props.onStatus} fallback={<StatusPill status={i().status} />}>
          <button
            type="button"
            onClick={() => props.onStatus!()}
            aria-label={`Edit status (${label(i().status)})`}
            title="Change status"
            class="-my-1 -mr-1.5 inline-flex h-9 items-center gap-1.5 rounded-lg pr-2 pl-1 hover:bg-fill"
          >
            <StatusPill status={i().status} />
            <Pencil class="size-3.5 text-accent-text" aria-hidden="true" />
          </button>
        </Show>
      </Row>
      <Row label="Resolution">{label(i().resolution)}</Row>
      <InlineSelectRow ctx={props.ctx} canEdit={props.canEdit} field="type" label="Type" options={opts(TICKET_TYPES)}>
        <span class="inline-flex items-center gap-1.5">
          <TypeIcon type={i().type} />
          {label(i().type)}
        </span>
      </InlineSelectRow>
      <InlineSelectRow ctx={props.ctx} canEdit={props.canEdit} field="severity" label="Severity" options={opts(SEVERITIES)}>
        {label(i().severity)}
      </InlineSelectRow>
      <InlineSelectRow ctx={props.ctx} canEdit={props.canEdit} field="priority" label="Priority" options={opts(PRIORITIES)}>
        {label(i().priority)}
      </InlineSelectRow>
      <InlineSelectRow ctx={props.ctx} canEdit={props.canEdit} field="reproducibility" label="Reproducible" options={opts(REPRODUCIBILITY)}>
        {label(i().reproducibility)}
      </InlineSelectRow>
      <InlineSelectRow ctx={props.ctx} canEdit={props.canEdit} field="category" label="Category" options={opts(props.project?.categories ?? [], 'None')}>
        {i().category ?? none()}
      </InlineSelectRow>
      <InlineSelectRow
        ctx={props.ctx}
        canEdit={props.canEdit}
        field="target_version"
        label="Target version"
        options={opts((props.project?.versions ?? []).filter((x) => !x.released).map((x) => x.name), 'None')}
      >
        {i().target_version ?? none()}
      </InlineSelectRow>
      <Show when={i().fixed_version}>
        <Row label="Fixed in">{i().fixed_version}</Row>
      </Show>
      <InlineSelectRow
        ctx={props.ctx}
        canEdit={props.canEdit}
        field="handler"
        label="Handler"
        options={[{ value: '', label: 'Unassigned' }, ...developers(props.project).map((u) => ({ value: u.username, label: u.username }))]}
      >
        <Show when={i().handler} fallback={none('Unassigned')}>
          <span class="inline-flex items-center gap-2">
            <Avatar name={i().handler} agent={isAgent(i().handler)} class="size-6! text-[10px]!" />
            {i().handler}
          </span>
        </Show>
      </InlineSelectRow>
      <Row label="Reporter">{i().reporter}</Row>
      {line('commit_sha', 'Commit', () => mono(i().commit_sha!.slice(0, 12)))}
      {line('branch', 'Branch', () => (
        <span class="inline-flex items-center gap-1">
          <GitBranch class="size-3.5 text-ink-3" aria-hidden="true" />
          {mono(i().branch!)}
        </span>
      ))}
      <Show when={i().fingerprint}>
        <Row label="Fingerprint">
          <span title={i().fingerprint!}>{mono(i().fingerprint!.length > 22 ? i().fingerprint!.slice(0, 20) + '…' : i().fingerprint!)}</span>
        </Row>
      </Show>
      <Row label="Occurrences">{i().occurrences}</Row>
      <Show when={i().failure}>
        {(f) => (
          <Row label="Failure reports">
            <span title={`First ${dateTime(f().first_at)}, latest ${dateTime(f().last_at)}`}>
              {f().reports}
              <Show when={f().versions.some((v) => v.app_version)}>
                <span class="text-ink-3">
                  {' · '}
                  {f()
                    .versions.filter((v) => v.app_version)
                    .slice(0, 4)
                    .map((v) => `${v.app_version}${v.reports > 1 ? ` ×${v.reports}` : ''}`)
                    .join(', ')}
                </span>
              </Show>
            </span>
          </Row>
        )}
      </Show>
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
  lesson: 'bg-sky-50 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300',
};

/** Who may remove a file: whoever attached it, a project manager, an administrator. */
const canHideOn = (project: string) => (a: Attachment) =>
  canWrite() && (a.uploader === store.me()?.username || !!store.me()?.is_admin || can(project, 'manager'));

function NoteItem(props: { note: Note; project: string; onChange: () => void }) {
  const n = () => props.note;
  return (
    <li class="flex scroll-mt-24 gap-3" id={`note-${n().id}`}>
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
          <Show when={n().superseded_by}>
            <p class="mb-1.5 text-sm text-ink-3">
              Replaced by <a href={`#note-${n().superseded_by}`} class="text-accent-text hover:underline">another lesson</a>; agents are no longer given it.
            </p>
          </Show>
          <MentionMarkdown text={n().body} />
          <Show when={n().read_when}>
            <p class="mt-1.5 text-sm text-ink-3">Read when: {n().read_when}</p>
          </Show>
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
  // A link to one note (/issues/KEY#note-12, from a mention) scrolls to it once the timeline has loaded.
  let scrolled = false;
  createEffect(() => {
    if (scrolled || !items().length || !/^#note-\d+$/.test(location.hash)) return;
    scrolled = true;
    queueMicrotask(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'center' }));
  });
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
        fallback={<p class="px-1 text-[15px] text-ink-3">{first.loading ? 'Loading…' : 'Nothing yet. Notes, changes, test runs and chat about this ticket show up here.'}</p>}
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
      <Match when={/^(review_|signoff_|done_overridden)/.test(x().event?.type ?? '') && x().event}>
        {(e) => (
          <li class="flex gap-3 px-1 text-sm" data-timeline={e().type.startsWith('review_') ? 'review' : 'signoff'}>
            <span class="flex w-9 shrink-0 justify-center pt-0.5" aria-hidden="true">
              <Show when={e().type.startsWith('review_')} fallback={<ShieldCheck class="size-4 text-violet-600 dark:text-violet-300" />}>
                <ScanEye class="size-4 text-orange-600 dark:text-orange-300" />
              </Show>
            </span>
            <div class="min-w-0 flex-1 text-ink-2">
              <p>
                <span class="font-medium text-ink">{e().actor}</span> {describeEvent(e())}
              </p>
              <Show when={e().data?.note || e().data?.reason}>
                <div class="mt-1 rounded-xl bg-fill px-3 py-2 text-[15px] text-ink">
                  <Markdown text={String(e().data!.note || e().data!.reason)} />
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
                <MentionTextArea
                  id="note-body"
                  placeholder="Add a note… (@name mentions someone)"
                  value={body()}
                  onValue={setBody}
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
                <MentionMarkdown text={body()} />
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
      return 'reported this ticket';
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
    case 'signoff_requested':
      return `asked for a person's sign-off${e.data?.action === 'close' ? ' to close it' : ''}`;
    case 'signoff_decided':
      return e.new === 'approved' ? (e.data?.implicit ? 'signed off by acting on it' : 'signed off') : 'declined the sign-off';
    case 'ask_created':
      return `asked ${e.data?.to ?? 'a person'} for ${e.data?.kind === 'hands' ? 'a hands-on test' : e.data?.kind === 'account' ? 'an account or purchase' : e.data?.kind === 'info' ? 'information' : 'a decision'}`;
    case 'ask_answered':
      return `answered the question${e.data?.choice ? `: ${e.data.choice}` : ''}`;
    case 'ask_withdrawn':
      return 'withdrew the question';
    case 'ask_snoozed':
      return e.data?.until ? `put the question off until ${dateTime(String(e.data.until))}` : 'brought the question back';
    case 'ask_declined':
      return 'sent the question back (not theirs)';
    case 'lesson_replaced':
      return 'replaced an earlier lesson with a new one';
    case 'lesson_restored':
      return 'brought back a lesson that another had replaced';
    case 'no_lesson':
      return `said it holds no lesson: ${e.new}`;
    case 'done_overridden':
      return `resolved it although Definition of Done rules failed (${e.new})`;
    case 'project_updated':
      return `changed the project's ${label(e.field).toLowerCase()}`;
    case 'branch_created':
      return `made the branch ${e.data?.branch ?? ''}`.trim();
    case 'branch_archived':
      return `archived the branch ${e.data?.branch ?? ''}`.trim();
    case 'change_opened':
      return `opened change #${e.data?.number ?? ''}`;
    case 'change_updated':
      return `pushed to change #${e.data?.number ?? ''}`;
    case 'change_closed':
      return `closed change #${e.data?.number ?? ''} without merging`;
    case 'change_merged':
      return `merged change #${e.data?.number ?? ''}`;
    case 'change_linked':
      return `linked change #${e.data?.number ?? ''}`;
    case 'change_commented':
      return 'commented on the change';
    case 'merge_queued':
      return 'queued the change to merge';
    case 'merge_failed':
      return 'tried to merge the change, which failed';
    case 'merge_gate_overridden':
      return `merged past the gate (${e.data?.reason ?? 'no reason'})`;
    case 'merged_outside':
      return 'saw the change merged on GitHub, outside the queue';
    case 'check_failed':
      return `saw a failing check${e.data?.check ? ` (${e.data.check})` : ''}`;
    default:
      return testEventText(e) ?? runEventText(e) ?? label(e.type).toLowerCase();
  }
}


/** Tags as chips: people who can edit add one or remove one; each change applies to the server's current set. */
function Tags(props: { issue: IssueDetail; ctx: EditCtx; canEdit: boolean }) {
  const [draft, setDraft] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [said, setSaid] = createSignal('');
  let input: HTMLInputElement | undefined;
  /** Add or remove one tag. A revision conflict re-reads the issue and applies the same change to its tags. */
  const change = async (op: { add?: string; remove?: string }) => {
    setBusy(true);
    try {
      let issue = props.issue;
      for (let tries = 0; ; tries++) {
        const next = applyTagOp(issue.tags, op);
        if (!next) return true;
        try {
          props.ctx.onSaved(await api.patch<IssueDetail>(`/issues/${enc(issue.key)}`, { tags: next, expected_revision: issue.revision }));
          return true;
        } catch (err) {
          if (!isRevisionConflict(err) || tries >= 3) throw err;
          issue = await api.get<IssueDetail>(`/issues/${enc(issue.key)}`);
          props.ctx.onFresh(issue);
        }
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async (e: SubmitEvent) => {
    e.preventDefault();
    const t = normalizeTag(draft());
    if (!t) return setDraft('');
    if (await change({ add: t })) {
      setDraft('');
      setSaid(`Tag ${t} added`);
    }
  };
  const remove = async (t: string) => {
    if (await change({ remove: t })) {
      setSaid(`Tag ${t} removed`);
      input?.focus();
    }
  };
  return (
    <Group title="Tags">
      <div class="flex flex-wrap items-center gap-1.5 px-4 py-3" aria-label="Tags" role="list">
        <For each={props.issue.tags} fallback={<span class="text-[15px] text-ink-3">No tags</span>}>
          {(t) => (
            <span role="listitem" class="inline-flex items-center rounded-full bg-fill">
              <A href={`/?tag=${enc(t)}&status=all`} class="inline-flex h-7 items-center rounded-full px-2.5 text-xs text-ink-2 hover:bg-fill-strong">
                #{t}
              </A>
              <Show when={props.canEdit}>
                <button
                  type="button"
                  aria-label={`Remove tag ${t}`}
                  title={`Remove tag ${t}`}
                  disabled={busy()}
                  onClick={() => void remove(t)}
                  class="-ml-1 inline-flex size-7 items-center justify-center rounded-full text-ink-3 hover:bg-fill-strong hover:text-ink disabled:opacity-50"
                >
                  <X class="size-3.5" aria-hidden="true" />
                </button>
              </Show>
            </span>
          )}
        </For>
      </div>
      <span class="sr-only" role="status">
        {said()}
      </span>
      <Show when={props.canEdit}>
        <form onSubmit={(e) => void add(e)} class="flex items-center gap-2 px-4 py-2">
          <label class="flex-1">
            <span class="sr-only">Add a tag</span>
            <input
              ref={input}
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              placeholder="Add a tag"
              class="h-8 w-full bg-transparent text-[16px] text-ink outline-none placeholder:text-ink-3 sm:text-[15px]"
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
      <Show when={props.issue.links.length} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No linked tickets</p>}>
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

function Conflict(props: { error: unknown; onReload: () => void }) {
  return (
    <Switch>
      <Match when={props.error instanceof ApiError && (props.error as ApiError).code === 'REVISION_CONFLICT'}>
        <div role="alert" class="flex gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-[15px] dark:bg-amber-400/10">
          <TriangleAlert class="mt-0.5 size-5 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden="true" />
          <div>
            <p class="font-medium">This ticket changed while you were editing</p>
            <p class="mt-0.5 text-sm text-ink-2">Someone (or an agent) saved a newer version. Reload to see it, then make your change again.</p>
            <Button size="sm" class="mt-2" onClick={props.onReload}>
              Reload ticket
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
  const [lesson, setLesson] = createSignal('');
  const [lessonWhen, setLessonWhen] = createSignal('');
  const [override, setOverride] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const asksLesson = () => lessonMissing(props.issue) && (target() === 'review' || (done() && resolution() === 'fixed'));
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
    setLesson('');
    setLessonWhen('');
    setOverride('');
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
      if (asksLesson() && lesson().trim()) body.lesson = lessonBody(lesson(), lessonWhen());
      if (done() && override().trim()) body.override_reason = override().trim();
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
            <Field label="Duplicate of" id="t-dup" hint="The key of the ticket this one duplicates, e.g. YT-12">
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
        <Show when={asksLesson()}>
          <LessonField id="t-lesson" value={lesson()} onInput={setLesson} when={lessonWhen()} onWhen={setLessonWhen} />
        </Show>
        <Show when={done() && (overrideOffered(error(), props.issue) || override())}>
          <OverrideField value={override()} onInput={setOverride} />
        </Show>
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

/** Whether the project still asks this ticket for a lesson (a bug with none recorded since it was last reopened). */
const lessonMissing = (i: IssueDetail) => i.done.rules.some((r) => r.rule === 'lesson_recorded' && !r.ok);

/** A lesson as the API takes it, or nothing when none was written. */
const lessonBody = (text: string, when: string) => (text.trim() ? (when.trim() ? { text: text.trim(), read_when: when.trim() } : text.trim()) : undefined);

/** What the work taught, asked for where it is finished; "none: why" is an answer too. */
function LessonField(props: { id: string; value: string; onInput: (v: string) => void; when: string; onWhen: (v: string) => void }) {
  return (
    <>
    <Field label="Lesson" id={props.id} hint='What someone working on something similar should know. Agents get it back on related tickets. Nothing to pass on? Write "none: why".'>
      <TextArea id={props.id} value={props.value} onInput={(e) => props.onInput(e.currentTarget.value)} placeholder="Check the socket before writing: it closes on a route change" />
    </Field>
    <Field label="Read the lesson when" id={`${props.id}-when`} hint="The symptom someone would report, in their words. Later tickets are matched on it.">
      <Input id={`${props.id}-when`} value={props.when} onInput={(e) => props.onWhen(e.currentTarget.value)} maxLength={300} placeholder="a call goes silent when headphones are plugged in" autocomplete="off" />
    </Field>
    </>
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
  const [lesson, setLesson] = createSignal('');
  const [lessonWhen, setLessonWhen] = createSignal('');
  const [fixedVersion, setFixedVersion] = createSignal('');
  const [commit, setCommit] = createSignal('');
  const [override, setOverride] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const reset = () => {
    setVerdict('approve');
    setOverride('');
    setNote('');
    setLesson('');
    setLessonWhen('');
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
        d = await api.post<IssueDetail>(`/issues/${key}/review`, { note: note().trim(), lesson: asksLesson() ? lessonBody(lesson(), lessonWhen()) : undefined, expected_revision: props.issue.revision });
        what = `${props.issue.key} is waiting for review`;
      } else {
        const body: Record<string, unknown> = { verdict: verdict(), note: note().trim(), expected_revision: props.issue.revision };
        if (verdict() === 'approve') {
          if (fixedVersion()) body.fixed_version = fixedVersion();
          if (commit().trim()) body.commit_sha = commit().trim();
          if (override().trim()) body.override_reason = override().trim();
          if (asksLesson() && lesson().trim()) body.lesson = lessonBody(lesson(), lessonWhen());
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
  const asksLesson = () => lessonMissing(props.issue) && (props.mode === 'request' || approving());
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
            The ticket moves to review and any claim is released. Someone else on the project approves it or asks for changes; you can't approve your own work.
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
                : 'Required. The ticket goes back to its handler with this note.'
          }
        >
          <TextArea id="r-note" value={note()} onInput={(e) => setNote(e.currentTarget.value)} />
        </Field>
        <Show when={asksLesson()}>
          <LessonField id="r-lesson" value={lesson()} onInput={setLesson} when={lessonWhen()} onWhen={setLessonWhen} />
        </Show>
        <Show when={approving() && (overrideOffered(error(), props.issue) || override())}>
          <OverrideField value={override()} onInput={setOverride} />
        </Show>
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
        <Field label="Other ticket" id="l-target">
          <Input id="l-target" value={target()} onInput={(e) => setTarget(e.currentTarget.value)} placeholder="YT-12" required autocapitalize="characters" />
        </Field>
        <Show when={error()}>
          <ErrorBox error={error()} />
        </Show>
      </form>
    </Sheet>
  );
}

const RULE_LABELS: Record<DoneRule, string> = {
  tests_verified: 'Tests verified',
  commit_recorded: 'Commit recorded',
  reviewed: 'Reviewed by someone else',
  docs_linked: 'Docs linked',
  change_merged: 'Change merged',
  checks_passing: 'Checks passing',
  lesson_recorded: 'Lesson recorded',
};

/** The project's Definition of Done, checked by the server against this issue: one line per rule that applies. */
function DoneChecklist(props: { issue: IssueDetail }) {
  const d = () => props.issue.done;
  return (
    <Show when={d() && d().mode !== 'off' && d().rules.length}>
      <section aria-label="Definition of Done" data-done={d().ok ? 'ok' : 'failing'} class="rounded-2xl bg-surface px-4 py-3 shadow-card ring-1 ring-line">
        <div class="flex items-baseline justify-between gap-2">
          <p class="text-[15px] font-semibold">Definition of Done</p>
          <span class="text-xs text-ink-3">{d().mode === 'enforce' ? 'Enforced' : 'Warns'}</span>
        </div>
        <ul class="mt-2 flex flex-col gap-1.5">
          <For each={d().rules}>
            {(r) => (
              <li class="flex gap-2 text-sm" data-rule={r.rule} data-ok={r.ok ? 'yes' : 'no'}>
                <Show when={r.ok} fallback={<X class="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-300" aria-label="Not met" />}>
                  <Check class="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-300" aria-label="Met" />
                </Show>
                <span class="min-w-0">
                  <span class="font-medium text-ink">{RULE_LABELS[r.rule]}</span>
                  <span class="block text-ink-3">{r.detail}</span>
                </span>
              </li>
            )}
          </For>
        </ul>
        <Show when={!d().ok && !['resolved', 'closed'].includes(props.issue.status)}>
          <p class="mt-2 text-xs text-ink-3">
            {d().mode === 'enforce' ? 'Resolving as fixed is refused until every rule passes.' : 'Resolving as fixed still works, with a warning.'}
          </p>
        </Show>
      </section>
    </Show>
  );
}

/** Whether a person needs to sign off, and where it stands; approve and decline for people who manage the project. */
function SignoffBanner(props: {
  issue: IssueDetail;
  canAsk: boolean;
  canDecide: boolean;
  onAsk: () => void;
  onApprove: () => void;
  onDecline: () => void;
}) {
  const s = () => props.issue.signoff;
  const latest = () => s().latest;
  const open = () => !['resolved', 'closed'].includes(props.issue.status);
  return (
    <Show when={s() && (s().required || latest()) && (open() || latest())}>
      <section
        aria-label="Sign-off"
        data-signoff={s().state}
        class={cx(
          'flex gap-3 rounded-2xl px-4 py-3 ring-1',
          s().state === 'approved'
            ? 'bg-emerald-50 ring-emerald-200 dark:bg-emerald-400/10 dark:ring-emerald-400/30'
            : 'bg-violet-50 ring-violet-200 dark:bg-violet-400/10 dark:ring-violet-400/30',
        )}
      >
        <ShieldCheck class="mt-0.5 size-5 shrink-0 text-violet-700 dark:text-violet-300" aria-hidden="true" />
        <div class="min-w-0 flex-1 text-[15px]">
          <Switch>
            <Match when={s().state === 'needed'}>
              <p>
                <span class="font-semibold">Needs a person's sign-off</span> ({s().reason}). Agents can't resolve or close it until someone who manages{' '}
                {props.issue.project} approves.
              </p>
            </Match>
            <Match when={s().state === 'pending' && latest()}>
              {(l) => (
                <p>
                  <span class="font-semibold">Sign-off requested.</span> {l().requested_by} asked{' '}
                  <span title={dateTime(l().requested_at)}>{ago(l().requested_at, now())}</span> to {l().action} it ({s().reason}).
                </p>
              )}
            </Match>
            <Match when={s().state === 'approved' && latest()}>
              {(l) => (
                <p>
                  <span class="font-semibold">Signed off</span> by {l().decided_by}
                  {l().implicit ? ` when ${l().action === 'close' ? 'closing' : 'resolving'} it` : ''}{' '}
                  <span title={dateTime(l().decided_at!)}>{ago(l().decided_at!, now())}</span>.
                </p>
              )}
            </Match>
            <Match when={s().state === 'declined' && latest()}>
              {(l) => (
                <p>
                  <span class="font-semibold">Sign-off declined</span> by {l().decided_by}{' '}
                  <span title={dateTime(l().decided_at!)}>{ago(l().decided_at!, now())}</span>.
                </p>
              )}
            </Match>
          </Switch>
          <Show when={latest()?.note && s().state === 'pending'}>
            <div class="mt-1.5">
              <Markdown text={latest()!.note} />
            </div>
          </Show>
          <Show when={latest()?.decision_note && s().state !== 'pending' && !latest()!.implicit}>
            <div class="mt-1.5">
              <Markdown text={latest()!.decision_note} />
            </div>
          </Show>
          <Show when={open() && ((props.canDecide && s().state !== 'approved') || props.canAsk)}>
            <div class="mt-2 flex flex-wrap gap-2">
              <Show when={props.canDecide && s().required && s().state !== 'approved'}>
                <Button size="sm" variant="primary" onClick={props.onApprove}>
                  Approve
                </Button>
              </Show>
              <Show when={props.canDecide && s().state === 'pending'}>
                <Button size="sm" onClick={props.onDecline}>
                  Decline
                </Button>
              </Show>
              <Show when={props.canAsk && !props.canDecide}>
                <Button size="sm" onClick={props.onAsk}>
                  Request sign-off
                </Button>
              </Show>
            </div>
          </Show>
        </div>
      </section>
    </Show>
  );
}

/** Ask for sign-off, or (people who manage the project) approve or decline it. */
function SignoffSheet(props: { open: boolean; mode: 'request' | 'approve' | 'decline'; issue: IssueDetail; onClose: () => void; onDone: (d: IssueDetail, what: string) => void }) {
  const [note, setNote] = createSignal('');
  const [close, setClose] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const reset = () => {
    setNote('');
    setClose(false);
    setError(null);
  };
  const dismiss = () => {
    reset();
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const key = enc(props.issue.key);
      const d =
        props.mode === 'request'
          ? await api.post<IssueDetail>(`/issues/${key}/signoff`, { note: note().trim(), action: close() ? 'close' : 'resolve' })
          : await api.post<IssueDetail>(`/issues/${key}/signoff/decide`, { verdict: props.mode, note: note().trim() });
      reset();
      props.onDone(
        d,
        props.mode === 'request' ? 'Sign-off requested' : props.mode === 'approve' ? `Signed off ${props.issue.key}` : `Sign-off on ${props.issue.key} declined`,
      );
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const title = () => (props.mode === 'request' ? `Request sign-off on ${props.issue.key}` : props.mode === 'approve' ? `Sign off ${props.issue.key}` : `Decline sign-off on ${props.issue.key}`);
  return (
    <Sheet
      open={props.open}
      onClose={dismiss}
      title={title()}
      footer={
        <>
          <Button onClick={dismiss}>Cancel</Button>
          <Button type="submit" form="signoff-form" variant={props.mode === 'decline' ? 'danger' : 'primary'} busy={busy()} disabled={props.mode === 'decline' && !note().trim()}>
            {props.mode === 'request' ? 'Request sign-off' : props.mode === 'approve' ? 'Approve' : 'Decline'}
          </Button>
        </>
      }
    >
      <form id="signoff-form" onSubmit={submit} class="flex flex-col gap-4">
        <p class="text-[15px] text-ink-2">
          {props.mode === 'request'
            ? `The people who manage ${props.issue.project} are told in the ticket's chat thread. Until one approves, agents can't resolve or close it.`
            : props.mode === 'approve'
              ? 'Agents can then resolve or close it. The sign-off holds until the ticket is reopened.'
              : 'Agents still can’t resolve or close it. Say what must change; they can ask again after.'}
        </p>
        <Show when={props.mode !== 'request' && props.issue.signoff.latest?.note}>
          <div class="rounded-xl bg-fill px-3 py-2 text-[15px]">
            <p class="text-sm text-ink-2">
              <span class="font-medium text-ink">{props.issue.signoff.latest!.requested_by}</span> asked
            </p>
            <Markdown text={props.issue.signoff.latest!.note} />
          </div>
        </Show>
        <Show when={props.mode === 'request'}>
          <Segmented
            label="What needs approving"
            value={close() ? 'close' : 'resolve'}
            onChange={(v) => setClose(v === 'close')}
            options={[
              { value: 'resolve', label: 'Resolving it' },
              { value: 'close', label: 'Closing it' },
            ]}
          />
        </Show>
        <Field
          label={props.mode === 'request' ? 'What to check' : props.mode === 'approve' ? 'Note' : 'Why'}
          id="s-note"
          hint={props.mode === 'decline' ? 'Required. Markdown supported.' : 'Optional. Markdown supported.'}
        >
          <TextArea id="s-note" value={note()} onInput={(e) => setNote(e.currentTarget.value)} />
        </Field>
        <Show when={error()}>
          <ErrorBox error={error()} />
        </Show>
      </form>
    </Sheet>
  );
}

/** After a Definition of Done refusal: people who manage the project may resolve anyway, with a reason that is recorded. */
function overrideOffered(error: unknown, issue: IssueDetail) {
  return error instanceof ApiError && error.code === 'DONE_RULES_FAILING' && issue.can_sign_off;
}

function OverrideField(props: { value: string; onInput: (v: string) => void }) {
  return (
    <Field label="Override reason" id="override-reason" hint="As a project manager you can resolve anyway. The reason is recorded in the ticket's history.">
      <TextArea id="override-reason" value={props.value} onInput={(e) => props.onInput(e.currentTarget.value)} placeholder="Why it's done although rules fail" />
    </Field>
  );
}

/** The open question to a person, at the top of the ticket, with the answer controls for whoever may use them. */
function AskBanner(props: { ask: Ask; onDone: () => void }) {
  const a = () => props.ask;
  const snoozed = () => !!a().snoozed_until && Date.parse(a().snoozed_until!) > now();
  return (
    <section aria-label="Question" data-ask={a().id} class="flex gap-3 rounded-2xl bg-violet-50 px-4 py-3 ring-1 ring-violet-200 dark:bg-violet-400/10 dark:ring-violet-400/30">
      <CircleHelp class="mt-0.5 size-5 shrink-0 text-violet-700 dark:text-violet-300" aria-hidden="true" />
      <div class="min-w-0 flex-1 text-[15px]">
        <p>
          <span class="font-semibold">Waiting on {a().to === store.me()?.username ? 'you' : a().to}</span>
          <span class="text-ink-3">
            {' '}
            · {ASK_KIND_LABEL[a().kind]} · {a().asked_by} asked <span title={dateTime(a().asked_at)}>{ago(a().asked_at, now())}</span>
            <Show when={snoozed()}> · not now, until {dateTime(a().snoozed_until)}</Show>
          </span>
        </p>
        <div class="mt-1.5">
          <AskQuestion text={a().question} />
        </div>
        <Show when={!a().can_answer && a().options.length}>
          <p class="mt-1.5 text-sm text-ink-3">
            Options: {a().options.map((o) => (o === a().recommended ? `${o} (recommended)` : o)).join(' · ')}
          </p>
        </Show>
        <Show when={a().can_answer || a().can_snooze || a().can_withdraw}>
          <AskControls
            id={a().id}
            idPrefix="t-ask"
            options={a().options}
            recommended={a().recommended}
            canAnswer={a().can_answer}
            canSnooze={a().can_snooze}
            canWithdraw={a().can_withdraw}
            onDone={props.onDone}
          />
        </Show>
      </div>
    </section>
  );
}

const ASK_STATE_TEXT: Record<Ask['state'], string> = { open: 'Open', answered: 'Answered', withdrawn: 'Withdrawn', declined: 'Not theirs' };

/** Earlier questions on the ticket, with their answers. */
function PastAsks(props: { asks: Ask[] }) {
  return (
    <section aria-labelledby="asks-h" class="flex flex-col gap-3">
      <h2 id="asks-h" class="flex items-center gap-2 px-1 text-[17px] font-semibold">
        <CircleHelp class="size-4.5 text-ink-3" aria-hidden="true" />
        Questions <span class="text-ink-3 tabular-nums">{props.asks.length}</span>
      </h2>
      <ol class="flex flex-col gap-3">
        <For each={[...props.asks].reverse()}>
          {(a) => (
            <li class="rounded-2xl bg-surface px-4 py-3 shadow-card ring-1 ring-line" data-past-ask={a.id}>
              <p class="text-sm text-ink-3">
                <span class="font-medium text-ink">{a.asked_by}</span> asked {a.to} ({ASK_KIND_LABEL[a.kind].toLowerCase()}) ·{' '}
                <span title={dateTime(a.asked_at)}>{ago(a.asked_at, now())}</span>
              </p>
              <div class="mt-1 text-[15px]">
                <AskQuestion text={a.question} />
              </div>
              <div class="mt-2 rounded-xl bg-fill px-3 py-2 text-[15px]">
                <p class="text-sm text-ink-3">
                  <span class="font-medium text-ink-2">{ASK_STATE_TEXT[a.state]}</span>
                  {a.state === 'withdrawn' ? ` by ${a.withdrawn_by}` : a.answered_by ? ` by ${a.answered_by}` : ''}
                  <Show when={a.answered_at || a.withdrawn_at}>
                    {' · '}
                    <span title={dateTime(a.answered_at ?? a.withdrawn_at)}>{ago(a.answered_at ?? a.withdrawn_at, now())}</span>
                  </Show>
                </p>
                <Show when={a.choice}>
                  <p class="mt-1 font-semibold">{a.choice}</p>
                </Show>
                <Show when={a.entry_id}>
                  <A href={`/brain/entries/${a.entry_id}`} class="text-sm text-accent-text hover:underline">
                    Kept as a decision in the Brain
                  </A>
                </Show>
                <Show when={a.state === 'answered' ? a.answer : a.reason}>
                  {(t) => (
                    <div class="mt-1">
                      <Markdown text={t()} />
                    </div>
                  )}
                </Show>
              </div>
            </li>
          )}
        </For>
      </ol>
    </section>
  );
}
