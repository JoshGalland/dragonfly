import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { AtSign, Bot, ChevronDown, ChevronRight, CircleHelp, Flag, Hand, Inbox, KeyRound, ScanEye, ShieldCheck } from 'lucide-solid';
import type { AskKind, Waiting, WaitingAsk, WaitingMention, WaitingTop } from '../lib/api';
import { messageLink } from '../lib/chat';
import { ago, dateTime, plural } from '../lib/format';
import { runReasonText, runStateText } from '../lib/runs';
import { now, store } from '../lib/store';
import { waiting } from '../lib/waiting';
import { AskControls, AskQuestion } from '../components/AskCard';
import { ProposalRow } from '../components/proposals/ProposalBits';
import { EmptyState, ErrorBox, Group, PageHeader, SelectChip, Skeleton, cx } from '../components/ui';

/** Rows a group shows before "Show all": keeps a long list (80 rows on a phone) scannable. */
const SHOWN = 5;

/**
 * A group with its count in the title, collapsible, showing the first few rows until "Show all" is pressed. Groups
 * start collapsed when the whole page is long and they are big, so the headings fit on a phone screen.
 */
function Section<T>(props: { title: string; items: readonly T[]; footer?: JSX.Element; collapsed?: boolean; id?: string; children: (item: T) => JSX.Element }) {
  const [closed, setClosed] = createSignal(!!props.collapsed);
  const [all, setAll] = createSignal(false);
  const shown = () => (all() ? props.items : props.items.slice(0, SHOWN));
  const id = () => props.id ?? props.title.toLowerCase();
  const hid = () => `g-${id().replace(/[^a-z0-9]+/gi, '-')}-h`;
  return (
    <section class="flex flex-col gap-2" aria-labelledby={hid()} data-group={id()}>
      <div class="flex min-h-7 items-end justify-between gap-2 px-4">
        <h2 id={hid()} class="text-[13px] font-medium tracking-wide text-ink-3 uppercase">
          <button type="button" class="inline-flex items-center gap-1 uppercase hover:text-ink-2" aria-expanded={!closed()} onClick={() => setClosed(!closed())}>
            <ChevronDown class={cx('size-3.5 transition-transform', closed() && '-rotate-90')} aria-hidden="true" />
            {props.title} <span class="tabular-nums">· {props.items.length}</span>
          </button>
        </h2>
      </div>
      <Show when={!closed()}>
        <div class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line">
          <div class="divide-y divide-line">
            <For each={shown()}>{(x) => props.children(x)}</For>
            <Show when={props.items.length > SHOWN}>
              <button type="button" class="w-full px-4 py-2.5 text-left text-[14px] font-medium text-accent-text hover:bg-fill/60" onClick={() => setAll(!all())}>
                {all() ? 'Show fewer' : `Show all ${props.items.length}`}
              </button>
            </Show>
          </div>
        </div>
        <Show when={props.footer}>
          <p class="px-4 text-xs text-ink-3">{props.footer}</p>
        </Show>
      </Show>
    </section>
  );
}

/** Why a row is in "Most important": short labels such as "High priority" or "Unblocks 5 tickets". */
function Reasons(props: { list: readonly string[] }) {
  return (
    <span class="mt-1 flex flex-wrap gap-1.5" data-reasons>
      <For each={props.list}>{(r) => <span class="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent-text">{r}</span>}</For>
    </span>
  );
}

/**
 * One open ask to me: the ticket, the question, who asked, what it unblocks, and the answer controls. In "Most
 * important" (`top`) it also says why it ranks, and its controls get their own ids, as the ask is in its group too.
 */
function AskRow(props: { a: WaitingAsk; top?: readonly string[] }) {
  const a = () => props.a;
  const person = () => store.me()?.kind !== 'agent';
  return (
    <article class="px-4 py-3" {...(props.top ? { 'data-top-ask': a().ask_id } : { 'data-ask': a().ask_id })} aria-label={`${a().key}: ${a().summary}`}>
      <Show when={props.top}>{(r) => <Reasons list={r()} />}</Show>
      <A href={`/issues/${a().key}`} class="block text-[15px] font-medium hover:underline">
        {key(a().key)} {a().summary}
      </A>
      <p class="mt-0.5 text-[13px] text-ink-3">
        {a().asked_by} asked · <span title={dateTime(a().asked_at)}>{ago(a().asked_at, now())}</span>
        <Show when={a().unblocks.count > 0}>
          {' · '}
          <span class="font-medium text-accent-text" title={a().unblocks.keys.join(', ')}>
            Unblocks {plural(a().unblocks.count, 'ticket')}
          </span>
        </Show>
      </p>
      <div class="mt-1.5 text-[15px]">
        <AskQuestion text={a().question} />
      </div>
      <AskControls
        id={a().ask_id}
        idPrefix={props.top ? 'w-top' : 'w-ask'}
        options={a().options}
        recommended={a().recommended}
        canAnswer={person()}
        canSnooze={person()}
        onDone={() => {
          waiting.dropAsk(a().ask_id);
          void waiting.refresh();
        }}
      />
    </article>
  );
}

const ASK_GROUPS: { kind: AskKind; title: string; footer: string }[] = [
  { kind: 'decision', title: 'Decisions', footer: 'Questions only you can decide. Pick an option or write an answer; the ticket goes back to work.' },
  { kind: 'account', title: 'Accounts and purchases', footer: 'Sign-ups, payments and purchases an agent may not make for you.' },
  { kind: 'hands', title: 'Hands-on tests', footer: 'Something a person has to try for real, on a device or in the world.' },
  { kind: 'info', title: 'Information', footer: 'Something you know that an agent needs.' },
];

/** Device or lane tags (lane-ios, lane-android, …) a hands-on ask needs, as one label; empty when none. */
const lanes = (a: WaitingAsk) => a.tags.filter((t) => t.startsWith('lane-')).sort().join(' + ');

const mentionHref = (m: WaitingMention) => (m.source === 'note' && m.issue ? `/issues/${m.issue}#note-${m.note_id}` : messageLink({ id: m.id, channel: m.channel ?? '', parent_id: m.parent_id }));

/** One row: an icon, what it is, a line of context, and a link to the thing itself. */
function Item(props: { href: string; icon: JSX.Element; title: JSX.Element; meta: JSX.Element; note?: string; at: string; reasons?: readonly string[] }) {
  return (
    <A href={props.href} class="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-fill/60">
      <span class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-fill text-ink-2" aria-hidden="true">
        {props.icon}
      </span>
      <span class="min-w-0 flex-1">
        <span class="block text-[15px] font-medium">{props.title}</span>
        <span class="block text-[13px] text-ink-3">
          {props.meta} · <span title={dateTime(props.at)}>{ago(props.at, now())}</span>
        </span>
        <Show when={props.note}>
          <span class="mt-1 line-clamp-2 block text-sm text-ink-2">{props.note}</span>
        </Show>
        <Show when={props.reasons}>{(r) => <Reasons list={r()} />}</Show>
      </span>
      <ChevronRight class="mt-1.5 size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

const key = (k: string) => <span class="font-mono text-ink-3">{k}</span>;

/** One "Most important" entry, drawn as its own kind of row with the reasons it ranks. */
function TopRow(props: { t: WaitingTop }) {
  const t = () => props.t;
  const d = () => waiting.view();
  const title = (x: { key: string; summary: string }) => <>{key(x.key)} {x.summary}</>;
  return (
    <Switch>
      <Match when={t().section === 'asks' && (d()?.asks ?? []).find((x) => x.ask_id === t().id)}>{(a) => <AskRow a={a()} top={t().reasons} />}</Match>
      <Match when={t().section === 'signoffs' && d()?.signoffs.find((x) => x.signoff_id === t().id)}>
        {(s) => <Item href={`/issues/${s().key}`} icon={<ShieldCheck class="size-4.5" />} title={title(s())} meta={`Sign-off: ${s().requested_by} asks to ${s().action} it`} at={s().requested_at} reasons={t().reasons} />}
      </Match>
      <Match when={t().section === 'feedback' && d()?.feedback.find((x) => x.key === t().key)}>
        {(f) => <Item href={`/issues/${f().key}`} icon={<CircleHelp class="size-4.5" />} title={title(f())} meta="Waiting for you in feedback" at={f().since} reasons={t().reasons} />}
      </Match>
      <Match when={t().section === 'reviews' && d()?.reviews.find((x) => x.key === t().key)}>
        {(r) => <Item href={`/issues/${r().key}`} icon={<ScanEye class="size-4.5" />} title={title(r())} meta={`Review: ${r().requested_by} asked`} at={r().requested_at} reasons={t().reasons} />}
      </Match>
      <Match when={t().section === 'runs' && (d()?.runs ?? []).find((x) => x.run === t().id)}>
        {(r) => <Item href={`/runs/${r().run}`} icon={<Bot class="size-4.5" />} title={title(r())} meta={`Run ${r().run} ${runStateText(r().state).toLowerCase()}`} at={r().finished_at} reasons={t().reasons} />}
      </Match>
    </Switch>
  );
}

const NOTHING: Waiting = { signoffs: [], feedback: [], reviews: [], mentions: [], counts: { signoffs: 0, feedback: 0, reviews: 0, mentions: 0 }, total: 0 };

/** Everything waiting on the signed-in person, each row linking to the issue or message. */
export function WaitingPage() {
  // ?project=YT looks at one project. The choice lives in the address, so it survives a reload and can be bookmarked.
  const [params, setParams] = useSearchParams<{ project?: string }>();
  createEffect(() => waiting.setProject(params.project ?? ''));
  onCleanup(() => waiting.setProject(''));
  onMount(() => void waiting.refresh());
  const w = () => waiting.view();
  /**
   * The list for the parts of the page drawn only while there is one. While another project's list loads there is
   * none for a moment, and a part that is about to be removed may still read it: it then gets an empty list (DF-50).
   */
  const d = () => w() ?? NOTHING;
  /** Read once: a condition written inline is remembered apart from its branch, which then read a list that had gone. */
  const subtitle = () => {
    const list = w();
    return list ? (list.total ? plural(list.total, 'item') : 'Nothing right now') : ' ';
  };
  /** How much waits in each project, from the whole list (chat mentions belong to no project here). */
  const perProject = createMemo(() => {
    const n = new Map<string, number>();
    const all = waiting.data();
    if (!all) return n;
    const rows: { project?: string | null }[] = [...(all.asks ?? []), ...all.signoffs, ...all.feedback, ...all.reviews, ...(all.runs ?? []), ...(all.skill_proposals ?? []), ...all.mentions];
    for (const r of rows) if (r.project) n.set(r.project, (n.get(r.project) ?? 0) + 1);
    return n;
  });
  const projectOpts = () => [
    { value: '', label: 'All projects' },
    ...(store.projects() ?? []).filter((p) => !p.archived || p.key === params.project).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}${perProject().get(p.key) ? ` (${perProject().get(p.key)})` : ''}` })),
  ];
  const projectName = () => (store.projects() ?? []).find((p) => p.key === params.project)?.name ?? params.project ?? '';
  const me = () => store.me()?.username ?? 'you';
  const fb = () => w()?.feedback ?? [];
  const questions = () => fb().filter((f) => f.as === 'handler' || f.as === 'reporter');
  const decisions = () => fb().filter((f) => f.as === 'owner');
  const hands = () => fb().filter((f) => f.as === 'hands');
  const asksOf = (k: AskKind) => (w()?.asks ?? []).filter((a) => a.kind === k);
  /** Long page: big groups start collapsed so every heading fits on a phone. */
  const long = () => (w()?.total ?? 0) > 30;
  /** Hands-on asks in sets by their lane tags, when there are more than a handful, so one sitting with the devices clears a batch. */
  const handSets = createMemo(() => {
    const list = asksOf('hands');
    if (list.length <= SHOWN) return null;
    const by = new Map<string, WaitingAsk[]>();
    for (const a of list) (by.get(lanes(a)) ?? by.set(lanes(a), []).get(lanes(a))!).push(a);
    return by;
  });
  /** The sets' names, biggest first ("no device lane" last). Names, not lists, so a refresh keeps each set's group on screen. */
  const handLanes = createMemo(() => [...(handSets()?.entries() ?? [])].sort(([a, x], [b, y]) => (a === '' ? 1 : b === '' ? -1 : y.length - x.length || a.localeCompare(b))).map(([lane]) => lane), undefined, {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  });
  /** "Most important": the ranked entries whose row is still waiting (an answered or snoozed ask goes at once). */
  const top = createMemo(() => {
    const d = w();
    if (!d) return [];
    return (d.top ?? []).filter((t) =>
      t.section === 'asks' ? (d.asks ?? []).some((x) => x.ask_id === t.id)
      : t.section === 'signoffs' ? d.signoffs.some((x) => x.signoff_id === t.id)
      : t.section === 'feedback' ? d.feedback.some((x) => x.key === t.key)
      : t.section === 'reviews' ? d.reviews.some((x) => x.key === t.key)
      : (d.runs ?? []).some((x) => x.run === t.id),
    );
  });
  return (
    <div class="animate-page">
      <PageHeader title="Waiting on you" subtitle={subtitle()} />
      <Show when={(store.projects() ?? []).length > 1 || params.project}>
        <div class="mt-4 flex flex-wrap items-center gap-2" data-testid="waiting-filters">
          <SelectChip label="Project" value={params.project ?? ''} options={projectOpts()} onChange={(v) => setParams({ project: v || undefined })} />
        </div>
      </Show>
      <div class="mt-5 flex flex-col gap-6">
        <Show when={waiting.error() && !w()}>
          <ErrorBox error={waiting.error()} />
        </Show>
        <Show when={w()} fallback={<Show when={!waiting.error()}><Skeleton rows={4} /></Show>}>
          {(_list) => (
            <Show
              when={d().total > 0}
              fallback={
                <Group>
                  <EmptyState
                    icon={<Inbox class="size-7" aria-hidden="true" />}
                    title={params.project ? `Nothing in ${projectName()} is waiting on you` : 'Nothing is waiting on you'}
                    body="Questions agents ask you, sign-offs and skill changes you can approve, questions on tickets you reported or handle, tickets in feedback tagged owner-<your username>, hands-on tests (needs-hands, needs-human) and reviews in projects you manage, agent runs that need a person, and @mentions show up here."
                  />
                </Group>
              }
            >
              <Show when={top().length}>
                <section class="flex flex-col gap-2" aria-labelledby="g-top-h" data-group="top">
                  <h2 id="g-top-h" class="flex min-h-7 items-end gap-1.5 px-4 text-[13px] font-medium tracking-wide text-ink-3 uppercase">
                    <Flag class="mb-0.5 size-3.5" aria-hidden="true" />
                    Most important <span class="tabular-nums">· {top().length}</span>
                  </h2>
                  <div class="overflow-hidden rounded-2xl bg-surface shadow-card ring-2 ring-accent/40">
                    <div class="divide-y divide-line">
                      <For each={top()}>{(t) => <TopRow t={t} />}</For>
                    </div>
                  </div>
                  <p class="px-4 text-xs text-ink-3">Start here: ranked by the ticket's priority and severity, how many tickets it unblocks and how long it has waited. Each one is also in its group below.</p>
                </section>
              </Show>
              <For each={ASK_GROUPS}>
                {(g) => (
                  <Show when={asksOf(g.kind).length}>
                    <Show
                      when={g.kind === 'hands' && handSets()}
                      fallback={
                        <Section title={g.title} id={`asks-${g.kind}`} items={asksOf(g.kind)} footer={g.footer} collapsed={long() && asksOf(g.kind).length > SHOWN}>
                          {(a) => <AskRow a={a} />}
                        </Section>
                      }
                    >
                      {(sets) => (
                        <div class="flex flex-col gap-4" data-group="asks-hands">
                          <For each={handLanes()}>
                            {(lane) => (
                              <Section
                                title={`${g.title}: ${lane ? lane.replace(/lane-/g, '') : 'no device lane'}`}
                                id={`asks-hands-${lane || 'none'}`}
                                items={sets().get(lane) ?? []}
                                collapsed={long() && (sets().get(lane)?.length ?? 0) > SHOWN}
                              >
                                {(a) => <AskRow a={a} />}
                              </Section>
                            )}
                          </For>
                          <p class="px-4 text-xs text-ink-3">{g.footer} Grouped by the ticket's lane- tags, so one sitting with the devices clears a set.</p>
                        </div>
                      )}
                    </Show>
                  </Show>
                )}
              </For>
              <Show when={d().signoffs.length}>
                <Group title="Sign-offs" footer="An agent can't resolve or close these until a person approves.">
                  <For each={d().signoffs}>
                    {(s) => (
                      <Item
                        href={`/issues/${s.key}`}
                        icon={<ShieldCheck class="size-4.5" />}
                        title={<>{key(s.key)} {s.summary}</>}
                        meta={`${s.requested_by} asks to ${s.action} it`}
                        note={s.note}
                        at={s.requested_at}
                      />
                    )}
                  </For>
                </Group>
              </Show>
              <Show when={questions().length}>
                <Group title="Questions" footer="Tickets in feedback that you reported or handle: waiting for an answer from you.">
                  <For each={questions()}>
                    {(f) => (
                      <Item
                        href={`/issues/${f.key}`}
                        icon={<CircleHelp class="size-4.5" />}
                        title={<>{key(f.key)} {f.summary}</>}
                        meta={f.as === 'handler' ? 'You handle it' : 'You reported it'}
                        at={f.since}
                      />
                    )}
                  </For>
                </Group>
              </Show>
              <Show when={decisions().length}>
                <Group title="Tagged decisions and accounts" footer={`Tickets in feedback tagged owner-${me()}: a decision, an account or a purchase only you can make.`}>
                  <For each={decisions()}>
                    {(f) => (
                      <Item
                        href={`/issues/${f.key}`}
                        icon={<KeyRound class="size-4.5" />}
                        title={<>{key(f.key)} {f.summary}</>}
                        meta={`Tagged owner-${me()}`}
                        at={f.since}
                      />
                    )}
                  </For>
                </Group>
              </Show>
              <Show when={hands().length}>
                <Group title="Tagged hands-on tests" footer="Tickets in feedback tagged needs-hands or needs-human in projects you manage: a person has to try something for real.">
                  <For each={hands()}>
                    {(f) => (
                      <Item
                        href={`/issues/${f.key}`}
                        icon={<Hand class="size-4.5" />}
                        title={<>{key(f.key)} {f.summary}</>}
                        meta={`Tagged ${(f.tags ?? []).filter((t) => t === 'needs-hands' || t === 'needs-human').join(', ') || 'needs-hands'}`}
                        at={f.since}
                      />
                    )}
                  </For>
                </Group>
              </Show>
              <Show when={d().reviews.length}>
                <Group title="Reviews" footer="Work waiting for review in projects you manage, done by someone else.">
                  <For each={d().reviews}>
                    {(r) => (
                      <Item
                        href={`/issues/${r.key}`}
                        icon={<ScanEye class="size-4.5" />}
                        title={<>{key(r.key)} {r.summary}</>}
                        meta={`${r.requested_by} asked for review`}
                        note={r.note}
                        at={r.requested_at}
                      />
                    )}
                  </For>
                </Group>
              </Show>
              <Show when={d().runs?.length}>
                <Group title="Runs that need you" footer="Agent runs that failed or ran out of time on an open ticket (tagged runner-failed): look at the run, then retry or take it over.">
                  <For each={d().runs ?? []}>
                    {(r) => (
                      <Item
                        href={`/runs/${r.run}`}
                        icon={<Bot class="size-4.5" />}
                        title={<>{key(r.key)} {r.summary}</>}
                        meta={`Run ${r.run} ${runStateText(r.state).toLowerCase()}${r.reason && r.reason !== r.state ? `: ${runReasonText(r.reason)}` : ''}`}
                        note={r.detail ?? undefined}
                        at={r.finished_at}
                      />
                    )}
                  </For>
                </Group>
              </Show>
              <Show when={d().skill_proposals?.length}>
                <Group title="Skill changes" footer="Proposed changes to skills you may write, from people, agents or the nightly curator. Nothing changes until you approve; agents can't decide.">
                  <For each={d().skill_proposals ?? []}>{(p) => <ProposalRow p={p} />}</For>
                </Group>
              </Show>
              <Show when={d().mentions.length}>
                <Group title="Mentions" footer="Unread chat messages and ticket notes that mention you. Opening the ticket clears a note mention.">
                  <For each={d().mentions}>
                    {(m) => (
                      <Item
                        href={mentionHref(m)}
                        icon={<AtSign class="size-4.5" />}
                        title={m.source === 'note' ? <>{key(m.issue ?? '')} {m.summary ?? ''}</> : `${m.author} in #${m.channel}`}
                        meta={m.source === 'note' ? `${m.author} mentioned you in a note` : 'Mentioned you'}
                        note={m.body}
                        at={m.created_at}
                      />
                    )}
                  </For>
                </Group>
              </Show>
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
