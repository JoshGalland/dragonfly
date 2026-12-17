import { For, Show, createMemo, createResource, createSignal } from 'solid-js';
import { A, useNavigate } from '@solidjs/router';
import { Archive, ArchiveRestore, Check, Hash, LogOut, Search } from 'lucide-solid';
import { LAST_CHANNEL_KEY, SLUG_RE, chatApi, channelTitle, type Channel } from '../../lib/chat';
import { chat } from '../../lib/chatStore';
import { ago, dateTime } from '../../lib/format';
import { can, canWrite, now, store, toast } from '../../lib/store';
import { Avatar, Button, ErrorBox, Field, Input, Select, Sheet, Spinner, TextArea, cx } from '../ui';
import { AgentBadge } from './Message';
import { safe } from '../../lib/resource';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ------------------------------------------------------------------ create channel

export function CreateChannel(props: { open: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const [slug, setSlug] = createSignal('');
  const [name, setName] = createSignal('');
  const [topic, setTopic] = createSignal('');
  const [project, setProject] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const projects = createMemo(() => (store.projects() ?? []).filter((p) => !p.archived && can(p.key, 'developer')));
  const slugError = () => (slug() && !SLUG_RE.test(slug()) ? 'Use 2–40 lowercase letters, digits and hyphens, starting with a letter or digit.' : undefined);
  const reset = () => {
    setSlug('');
    setName('');
    setTopic('');
    setProject('');
    setError(null);
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!SLUG_RE.test(slug())) return;
    setBusy(true);
    setError(null);
    try {
      const c = await chat.createChannel({ slug: slug(), name: name().trim() || undefined, topic: topic().trim() || undefined, project: project() || undefined });
      toast(`Created #${c.slug}`);
      reset();
      props.onClose();
      nav(`/chat/${c.slug}`);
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
      title="New channel"
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form="chat-create" variant="primary" busy={busy()} disabled={!SLUG_RE.test(slug())}>
            Create channel
          </Button>
        </>
      }
    >
      <form id="chat-create" onSubmit={submit} class="flex flex-col gap-4">
        <Field label="Slug" id="cc-slug" error={slugError()} hint="Lowercase, like release-train. It's the channel's address and can't change.">
          <div class="relative">
            <Hash class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
            <Input
              id="cc-slug"
              value={slug()}
              onInput={(e) => setSlug(e.currentTarget.value.toLowerCase().replace(/[\s_]+/g, '-'))}
              class="pl-8"
              required
              maxLength={40}
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              aria-invalid={!!slugError()}
            />
          </div>
        </Field>
        <Field label="Name" id="cc-name" hint="Optional. Defaults to the slug.">
          <Input id="cc-name" value={name()} onInput={(e) => setName(e.currentTarget.value)} maxLength={80} placeholder={slug() || undefined} />
        </Field>
        <Field label="Topic" id="cc-topic" hint="Optional. What the channel is for.">
          <TextArea id="cc-topic" value={topic()} onInput={(e) => setTopic(e.currentTarget.value)} maxLength={250} class="min-h-16" />
        </Field>
        <Field
          label="Project"
          id="cc-project"
          hint={project() ? `Visible to everyone with a role on ${project()}; posting needs reporter or higher.` : 'A workspace channel: every signed-in user can see and join it.'}
        >
          <Select
            id="cc-project"
            value={project()}
            onChange={(e) => setProject(e.currentTarget.value)}
            options={[{ value: '', label: 'None (workspace channel)' }, ...projects().map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))]}
          />
        </Field>
        <Show when={error()}>
          <ErrorBox error={error()} />
        </Show>
      </form>
    </Sheet>
  );
}

// ------------------------------------------------------------------ start a DM

export function StartDm(props: { open: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const [q, setQ] = createSignal('');
  const [picked, setPicked] = createSignal<string[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const people = createMemo(() => {
    const me = store.me()?.username;
    const needle = q().trim().toLowerCase();
    return (store.users() ?? [])
      .filter((u) => u.username !== me)
      .filter((u) => !needle || u.username.toLowerCase().includes(needle) || u.display_name.toLowerCase().includes(needle))
      .sort((a, b) => a.display_name.localeCompare(b.display_name));
  });
  const toggle = (username: string) =>
    setPicked((p) => (p.includes(username) ? p.filter((x) => x !== username) : p.length >= 7 ? p : [...p, username]));
  const close = () => {
    setQ('');
    setPicked([]);
    setError(null);
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!picked().length) return;
    setBusy(true);
    setError(null);
    try {
      const c = await chat.startDm(picked());
      close();
      nav(`/chat/${c.slug}`);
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
      title="New message"
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="chat-dm" variant="primary" busy={busy()} disabled={!picked().length}>
            {picked().length > 1 ? 'Start group message' : 'Start message'}
          </Button>
        </>
      }
    >
      <form id="chat-dm" onSubmit={submit} class="flex flex-col gap-3">
        <div class="relative">
          <Search class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          <Input value={q()} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Find people and agents" aria-label="Find people and agents" class="pl-9" autocomplete="off" />
        </div>
        <p class="text-xs text-ink-3">Pick up to 7 people. The same group always opens the same conversation.</p>
        <Show when={picked().length}>
          <div class="flex flex-wrap gap-1.5">
            <For each={picked()}>
              {(u) => (
                <button type="button" onClick={() => toggle(u)} class="inline-flex h-7 items-center gap-1.5 rounded-full bg-accent-soft pr-2.5 pl-1 text-[13px] font-medium text-accent-text" aria-label={`Remove ${u}`}>
                  <Avatar name={u} class="size-5! text-[9px]!" /> {u} <span aria-hidden="true">×</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <ul class="-mx-2 flex max-h-[45dvh] flex-col overflow-y-auto" aria-label="People">
          <For each={people()} fallback={<li class="px-2 py-3 text-[15px] text-ink-3">No one matches.</li>}>
            {(u) => {
              const on = () => picked().includes(u.username);
              return (
                <li>
                  <label class="flex cursor-pointer items-center gap-3 rounded-xl px-2 py-2 hover:bg-fill">
                    <input type="checkbox" class="sr-only" checked={on()} onChange={() => toggle(u.username)} disabled={!on() && picked().length >= 7} />
                    <Avatar name={u.username} agent={u.kind === 'agent'} size="md" />
                    <span class="min-w-0 flex-1">
                      <span class="flex items-center gap-2 text-[15px] font-medium">
                        <span class="truncate">{u.display_name}</span>
                        <Show when={u.kind === 'agent'}>
                          <AgentBadge />
                        </Show>
                      </span>
                      <span class="block truncate text-[13px] text-ink-3">{u.username}</span>
                    </span>
                    <span
                      class={cx(
                        'flex size-5.5 items-center justify-center rounded-full ring-1 transition-colors',
                        on() ? 'bg-accent text-on-accent ring-accent' : 'ring-line-strong',
                      )}
                      aria-hidden="true"
                    >
                      <Show when={on()}>
                        <Check class="size-3.5" stroke-width={3} />
                      </Show>
                    </span>
                  </label>
                </li>
              );
            }}
          </For>
        </ul>
        <Show when={error()}>
          <ErrorBox error={error()} />
        </Show>
      </form>
    </Sheet>
  );
}

// ------------------------------------------------------------------ browse channels

export function BrowseChannels(props: { open: boolean; onClose: () => void }) {
  return (
    <Show when={props.open}>
      <BrowseBody onClose={props.onClose} />
    </Show>
  );
}

function BrowseBody(props: { onClose: () => void }) {
  const nav = useNavigate();
  const [archived, setArchived] = createSignal(false);
  const [q, setQ] = createSignal('');
  const [listRes, { refetch }] = createResource(() => ({ archived: archived() }), (s) => chatApi.channels({ all: true, archived: s.archived }));
  const list = safe(listRes);
  const [busy, setBusy] = createSignal<string | null>(null);
  const shown = createMemo(() => {
    const needle = q().trim().toLowerCase();
    return (list() ?? [])
      .filter((c) => c.kind === 'channel' && (archived() || !c.archived))
      .filter((c) => !needle || c.slug.includes(needle) || c.name.toLowerCase().includes(needle) || c.topic.toLowerCase().includes(needle))
      .sort((a, b) => a.slug.localeCompare(b.slug));
  });
  const open = (c: Channel) => {
    props.onClose();
    nav(`/chat/${c.slug}`);
  };
  const join = async (c: Channel) => {
    setBusy(c.slug);
    try {
      await chat.join(c.slug);
      toast(`Joined #${c.slug}`);
      void refetch();
    } catch (e) {
      toast(errMsg(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <Sheet open onClose={props.onClose} title="Browse channels" wide>
      <div class="flex flex-col gap-3">
        <div class="flex items-center gap-2">
          <div class="relative flex-1">
            <Search class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
            <Input value={q()} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Search channels" aria-label="Search channels" class="pl-9" autocomplete="off" />
          </div>
          <label class="inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-full px-3 text-[13px] font-medium text-ink-2 hover:bg-fill">
            <input type="checkbox" checked={archived()} onChange={(e) => setArchived(e.currentTarget.checked)} class="size-4 accent-[var(--df-accent)]" />
            Archived
          </label>
        </div>
        <Show when={list.error}>
          <ErrorBox error={list.error} />
        </Show>
        <Show when={!list.loading || list()} fallback={<div class="flex justify-center py-8 text-ink-3"><Spinner /></div>}>
          <ul class="-mx-2 flex flex-col">
            <For each={shown()} fallback={<li class="px-2 py-6 text-center text-[15px] text-ink-3">{q() ? 'No channels match.' : 'No other channels yet.'}</li>}>
              {(c) => (
                <li class="flex items-center gap-3 rounded-xl px-2 py-2.5 hover:bg-fill/60">
                  <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-fill text-ink-2">
                    <Hash class="size-4.5" aria-hidden="true" />
                  </span>
                  <button type="button" class="min-w-0 flex-1 text-left" onClick={() => open(c)}>
                    <span class="flex items-center gap-2">
                      <span class="truncate text-[15px] font-medium">{c.name}</span>
                      <Show when={c.project}>
                        <span class="rounded-full bg-fill px-1.5 font-mono text-[11px] text-ink-2">{c.project}</span>
                      </Show>
                      <Show when={c.archived}>
                        <span class="rounded-full bg-fill px-1.5 text-[11px] text-ink-2">Archived</span>
                      </Show>
                    </span>
                    <span class="block truncate text-[13px] text-ink-3">
                      #{c.slug}
                      {c.topic ? ` · ${c.topic}` : ''}
                    </span>
                  </button>
                  <Show
                    when={!c.member && !c.archived && canWrite()}
                    fallback={
                      <Show when={c.member}>
                        <span class="inline-flex items-center gap-1 text-[13px] font-medium text-ink-3">
                          <Check class="size-4" aria-hidden="true" /> Joined
                        </span>
                      </Show>
                    }
                  >
                    <Button size="sm" variant="primary" busy={busy() === c.slug} onClick={() => void join(c)}>
                      Join
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </Sheet>
  );
}

// ------------------------------------------------------------------ channel details

export function ChannelDetails(props: { open: boolean; slug: string; onClose: () => void }) {
  return (
    <Show when={props.open}>
      <DetailsBody slug={props.slug} onClose={props.onClose} />
    </Show>
  );
}

function DetailsBody(props: { slug: string; onClose: () => void }) {
  const nav = useNavigate();
  const c = () => chat.channel(props.slug)!;
  const [editing, setEditing] = createSignal(false);
  const [name, setName] = createSignal(c()?.name ?? '');
  const [topic, setTopic] = createSignal(c()?.topic ?? '');
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  void chat.loadDetail(props.slug); // fresh member list

  const run = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(null);
    }
  };
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    if (await run('save', () => chat.updateChannel(props.slug, { name: name().trim() || c().slug, topic: topic().trim() }))) {
      setEditing(false);
      toast('Channel updated');
    }
  };
  const archive = async (archived: boolean) => {
    if (await run('archive', () => chat.updateChannel(props.slug, { archived }))) toast(archived ? `Archived #${c().slug}` : `Restored #${c().slug}`);
  };
  const leave = async () => {
    if (await run('leave', () => chat.leave(props.slug))) {
      toast(`Left #${props.slug}`);
      props.onClose();
      // Desktop /chat reopens the last channel: don't let that be the one just left.
      try {
        if (localStorage.getItem(LAST_CHANNEL_KEY) === props.slug.toLowerCase()) localStorage.removeItem(LAST_CHANNEL_KEY);
      } catch {
        // storage disabled
      }
      nav('/chat');
    }
  };
  const join = async () => {
    if (await run('join', () => chat.join(props.slug))) toast(`Joined #${props.slug}`);
  };
  const isGeneral = () => c()?.slug === 'general';

  return (
    <Sheet open onClose={props.onClose} title={c()?.kind === 'dm' ? 'Conversation' : `#${c()?.slug ?? props.slug}`}>
      <Show when={c()}>
        <div class="flex flex-col gap-5">
          <Show
            when={editing()}
            fallback={
              <section class="flex flex-col gap-1">
                <p class="text-[17px] font-semibold">{channelTitle(c())}</p>
                <p class="text-[15px] text-ink-2">{c().topic || <span class="text-ink-3">No topic</span>}</p>
                <p class="mt-1 text-xs text-ink-3">
                  <Show when={c().project}>
                    In project{' '}
                    <A href={`/projects/${c().project}`} class="font-mono font-medium text-accent-text hover:underline" onClick={props.onClose}>
                      {c().project}
                    </A>{' '}
                    ·{' '}
                  </Show>
                  <span title={dateTime(c().created_at)}>Created {ago(c().created_at, now())}</span>
                </p>
                <Show when={c().can_manage && c().kind === 'channel' && !c().archived && canWrite()}>
                  <div class="mt-2">
                    <Button size="sm" onClick={() => setEditing(true)}>
                      Edit name and topic
                    </Button>
                  </div>
                </Show>
              </section>
            }
          >
            <form onSubmit={save} class="flex flex-col gap-3">
              <Field label="Name" id="cd-name">
                <Input id="cd-name" value={name()} onInput={(e) => setName(e.currentTarget.value)} maxLength={80} />
              </Field>
              <Field label="Topic" id="cd-topic">
                <TextArea id="cd-topic" value={topic()} onInput={(e) => setTopic(e.currentTarget.value)} maxLength={250} class="min-h-16" />
              </Field>
              <div class="flex justify-end gap-2">
                <Button size="sm" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button size="sm" type="submit" variant="primary" busy={busy() === 'save'}>
                  Save
                </Button>
              </div>
            </form>
          </Show>

          <section>
            <h3 class="mb-2 text-[13px] font-medium tracking-wide text-ink-3 uppercase">
              Members <span class="tabular-nums">{c().members?.length ?? ''}</span>
            </h3>
            <Show when={c().members} fallback={<Spinner />}>
              <ul class="flex flex-col gap-0.5">
                <For each={c().members}>
                  {(u) => (
                    <li class="flex items-center gap-3 py-1.5">
                      <Avatar name={u.username} agent={u.kind === 'agent'} />
                      <span class="min-w-0 flex-1 truncate text-[15px]">
                        {u.display_name} <span class="text-ink-3">{u.username}</span>
                      </span>
                      <Show when={u.kind === 'agent'}>
                        <AgentBadge />
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </section>

          <Show when={error()}>
            <ErrorBox error={error()} />
          </Show>

          <Show when={c().kind === 'channel' && canWrite()}>
            <section class="flex flex-wrap gap-2 border-t border-line pt-4">
              <Show when={!c().member && !c().archived}>
                <Button variant="primary" size="sm" busy={busy() === 'join'} onClick={() => void join()}>
                  Join channel
                </Button>
              </Show>
              <Show when={c().member}>
                <Button variant="danger" size="sm" busy={busy() === 'leave'} onClick={() => void leave()} icon={<LogOut class="size-3.5" aria-hidden="true" />}>
                  Leave channel
                </Button>
              </Show>
              <Show when={c().can_manage && !isGeneral()}>
                <Button
                  size="sm"
                  busy={busy() === 'archive'}
                  onClick={() => void archive(!c().archived)}
                  icon={c().archived ? <ArchiveRestore class="size-3.5" aria-hidden="true" /> : <Archive class="size-3.5" aria-hidden="true" />}
                >
                  {c().archived ? 'Unarchive' : 'Archive channel'}
                </Button>
              </Show>
            </section>
            <Show when={c().can_manage && !isGeneral() && !c().archived}>
              <p class="-mt-3 text-xs text-ink-3">Archiving keeps every message readable and stops new posts. Nothing is deleted.</p>
            </Show>
          </Show>
          <Show when={c().kind === 'dm'}>
            <p class="text-xs text-ink-3">Only the people in this conversation can read it. Its members are fixed.</p>
          </Show>
        </div>
      </Show>
    </Sheet>
  );
}
