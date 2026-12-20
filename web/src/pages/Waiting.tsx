import { For, Show, onMount, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { AtSign, Bot, ChevronRight, CircleHelp, Hand, Inbox, KeyRound, ScanEye, ShieldCheck } from 'lucide-solid';
import { messageLink } from '../lib/chat';
import { ago, dateTime, plural } from '../lib/format';
import { runReasonText, runStateText } from '../lib/runs';
import { now, store } from '../lib/store';
import { waiting } from '../lib/waiting';
import { EmptyState, ErrorBox, Group, PageHeader, Skeleton } from '../components/ui';

/** One row: an icon, what it is, a line of context, and a link to the thing itself. */
function Item(props: { href: string; icon: JSX.Element; title: JSX.Element; meta: JSX.Element; note?: string; at: string }) {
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
      </span>
      <ChevronRight class="mt-1.5 size-4.5 shrink-0 text-ink-3" aria-hidden="true" />
    </A>
  );
}

const key = (k: string) => <span class="font-mono text-ink-3">{k}</span>;

/** Everything waiting on the signed-in person, each row linking to the issue or message. */
export function WaitingPage() {
  onMount(() => void waiting.refresh());
  const w = () => waiting.data();
  const me = () => store.me()?.username ?? 'you';
  const fb = () => w()?.feedback ?? [];
  const questions = () => fb().filter((f) => f.as === 'handler' || f.as === 'reporter');
  const decisions = () => fb().filter((f) => f.as === 'owner');
  const hands = () => fb().filter((f) => f.as === 'hands');
  return (
    <div class="animate-page">
      <PageHeader title="Waiting on you" subtitle={w() ? (w()!.total ? plural(w()!.total, 'item') : 'Nothing right now') : ' '} />
      <div class="mt-5 flex flex-col gap-6">
        <Show when={waiting.error() && !w()}>
          <ErrorBox error={waiting.error()} />
        </Show>
        <Show when={w()} fallback={<Show when={!waiting.error()}><Skeleton rows={4} /></Show>}>
          {(d) => (
            <Show
              when={d().total > 0}
              fallback={
                <Group>
                  <EmptyState
                    icon={<Inbox class="size-7" aria-hidden="true" />}
                    title="Nothing is waiting on you"
                    body="Sign-offs you can approve, questions on tickets you reported or handle, tickets in feedback tagged owner-<your username>, hands-on tests (needs-hands, needs-human) and reviews in projects you manage, agent runs that need a person, and @mentions show up here."
                  />
                </Group>
              }
            >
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
                <Group title="Decisions and accounts" footer={`Tickets in feedback tagged owner-${me()}: a decision, an account or a purchase only you can make.`}>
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
                <Group title="Hands-on tests" footer="Tickets in feedback tagged needs-hands or needs-human in projects you manage: a person has to try something for real.">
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
              <Show when={d().mentions.length}>
                <Group title="Mentions" footer="Unread messages that mention you.">
                  <For each={d().mentions}>
                    {(m) => (
                      <Item href={messageLink(m)} icon={<AtSign class="size-4.5" />} title={`${m.author} in #${m.channel}`} meta="Mentioned you" note={m.body} at={m.created_at} />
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
