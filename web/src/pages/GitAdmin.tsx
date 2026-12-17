import { For, Show, createEffect, createResource, createSignal } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { ChevronLeft, CircleCheck, CircleX, PlugZap, RotateCw, ShieldCheck, X } from 'lucide-solid';
import { git, type GitConnection, type GitIdentity } from '../lib/api';
import { ago, dateTime, label, plural } from '../lib/format';
import { safe } from '../lib/resource';
import { isAgent, now, store, toast } from '../lib/store';
import { Button, EmptyState, ErrorBox, Field, Group, Input, PageHeader, Row, Select, Skeleton, cx } from '../components/ui';
import { OutLink, errText } from '../components/git/GitBits';

/**
 * Admin → Git: git host connections (health, permissions, Verify), connecting GitHub through its app manifest flow,
 * webhook deliveries with retry, and who people are on GitHub. Administrators only.
 * GitHub's callback redirects here with ?connected=<name> or ?error=<message>.
 */
export function GitAdmin() {
  const [params, setParams] = useSearchParams<{ connected?: string; error?: string }>();
  const admin = () => !!store.me()?.is_admin;
  const [res, { refetch, mutate }] = createResource(() => (admin() ? true : undefined), () => git.connections());
  const data = safe(res);
  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A href="/git" class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> Git
          </A>
        }
        title="Git admin"
        subtitle="Connections to git hosts, webhooks and GitHub logins"
      />
      <div class="mt-5 flex flex-col gap-6">
        <Show when={store.me() && !admin()}>
          <Group>
            <EmptyState icon={<ShieldCheck class="size-7" aria-hidden="true" />} title="Administrators only" body="Ask an administrator to connect GitHub." />
          </Group>
        </Show>
        <Show when={params.connected}>
          <div role="status" class="flex items-center gap-3 rounded-2xl bg-emerald-50 px-4 py-3 text-[15px] ring-1 ring-emerald-200 dark:bg-emerald-400/10 dark:ring-emerald-400/30">
            <CircleCheck class="size-5 shrink-0 text-emerald-700 dark:text-emerald-300" aria-hidden="true" />
            <p class="min-w-0 flex-1">
              <span class="font-medium">GitHub is connected as “{params.connected}”.</span> Install the app on your repositories, then press Verify.
            </p>
            <button type="button" class="rounded-full p-1 text-ink-3 hover:bg-fill" aria-label="Dismiss" onClick={() => setParams({ connected: undefined })}>
              <X class="size-4" aria-hidden="true" />
            </button>
          </div>
        </Show>
        <Show when={params.error}>
          <ErrorBox
            error={new Error(`Connecting GitHub didn’t finish: ${params.error}`)}
            action={
              <Button size="sm" onClick={() => setParams({ error: undefined })}>
                Dismiss
              </Button>
            }
          />
        </Show>
        <Show when={admin()}>
          <Show when={data.error}>
            <ErrorBox error={data.error} />
          </Show>
          <Show when={data()} fallback={<Show when={!data.error}><Skeleton rows={3} /></Show>}>
            {(d) => (
              <>
                <Group title="Connections">
                  <For each={d().connections} fallback={<EmptyState icon={<PlugZap class="size-7" aria-hidden="true" />} title="No git host connected" body="Connect GitHub below to link repositories to projects." />}>
                    {(c) => (
                      <ConnectionItem
                        c={c}
                        onVerified={(next) => mutate((cur) => (cur ? { ...cur, connections: cur.connections.map((x) => (x.id === next.id ? { ...x, ...next } : x)) } : cur))}
                      />
                    )}
                  </For>
                </Group>
                <Connect canSetup={d().can_setup} publicUrl={d().public_url} hasGithub={d().connections.some((c) => c.name === 'github')} onStarted={() => void refetch()} />
                <Show when={d().connections.length}>
                  <Deliveries connections={d().connections} />
                  <Identities connections={d().connections} />
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}

function ConnectionItem(props: { c: GitConnection; onVerified: (c: GitConnection) => void }) {
  const [busy, setBusy] = createSignal(false);
  const h = () => props.c.health ?? {};
  const verify = async () => {
    setBusy(true);
    try {
      const r = await git.verify(props.c.id);
      props.onVerified(r.connection);
      toast(r.connection.health.ok ? `${props.c.name} is working` : `${props.c.name}: ${r.connection.health.error ?? 'not working'}`, r.connection.health.ok ? 'success' : 'error');
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const d24 = () => Object.entries(props.c.deliveries_24h ?? {});
  return (
    <div class="flex flex-col gap-2 px-4 py-3" data-connection={props.c.name}>
      <div class="flex flex-wrap items-center gap-3">
        <Show when={h().ok !== undefined} fallback={<span class="size-2.5 rounded-full bg-zinc-400" aria-hidden="true" />}>
          <Show when={h().ok} fallback={<CircleX class="size-5 text-rose-600 dark:text-rose-300" aria-label="Not working" role="img" />}>
            <CircleCheck class="size-5 text-emerald-600 dark:text-emerald-300" aria-label="Working" role="img" />
          </Show>
        </Show>
        <span class="min-w-0 flex-1">
          <span class="block text-[15px] font-medium">
            {props.c.name} <span class="font-normal text-ink-3">· {props.c.provider === 'github' ? 'GitHub' : label(props.c.provider)}</span>
          </span>
          <span class="block text-[13px] text-ink-3">
            {props.c.account ? `Reaches ${props.c.account}` : 'Account not checked yet'} · {plural(props.c.repos, 'repo')} linked ·{' '}
            {props.c.configured_by === 'environment' ? 'set by server settings' : props.c.configured_by === 'setup' ? 'set up here' : 'no credentials'}
            <Show when={h().checked_at}>
              {' '}
              · checked <span title={dateTime(h().checked_at)}>{ago(h().checked_at, now())}</span>
            </Show>
          </span>
        </span>
        <Button size="sm" busy={busy()} onClick={() => void verify()}>
          Verify
        </Button>
      </div>
      <Show when={h().error}>
        <p class="rounded-xl bg-danger-soft px-3 py-2 text-sm">{h().error}</p>
      </Show>
      <Show when={h().missing?.length}>
        <p class="text-sm text-ink-2">
          <span class="font-medium">Missing permissions:</span> {h().missing!.join(', ')}. Grant them in the app’s settings on GitHub, then verify again.
        </p>
      </Show>
      <Show when={h().permissions && Object.keys(h().permissions!).length}>
        <p class="text-[13px] break-words text-ink-3">
          Granted:{' '}
          {Object.entries(h().permissions!)
            .map(([k, v]) => `${label(k).toLowerCase()} (${v})`)
            .join(', ')}
        </p>
      </Show>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        <Show when={props.c.slug}>
          <OutLink href={`https://github.com/apps/${props.c.slug}/installations/new`}>Install on repositories</OutLink>
        </Show>
        <Show when={d24().length}>
          <span class="text-ink-3">Webhooks today: {d24().map(([k, n]) => `${n} ${k}`).join(', ')}</span>
        </Show>
      </div>
    </div>
  );
}

/** Start GitHub's app manifest flow: the server returns the manifest and GitHub's URL; the browser posts it there. */
function Connect(props: { canSetup: boolean; publicUrl: string | null; hasGithub: boolean; onStarted: () => void }) {
  const [name, setName] = createSignal('');
  const [conn, setConn] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [more, setMore] = createSignal(false);
  let form!: HTMLFormElement;
  let field!: HTMLInputElement;
  const start = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await git.manifest({ name: name().trim() || undefined, connection: conn().trim() || undefined });
      form.action = r.action;
      field.value = JSON.stringify(r.manifest);
      // If this server's content security policy doesn't allow posting to GitHub, the browser drops the post
      // silently: say so instead of spinning.
      const blocked = (ev: SecurityPolicyViolationEvent) => {
        if (!ev.violatedDirective.startsWith('form-action')) return;
        toast("This server's security policy stops the browser sending the app setup to GitHub (form-action). The administrator of this Dragonfly needs to allow GitHub there.", 'error');
        setBusy(false);
      };
      document.addEventListener('securitypolicyviolation', blocked, { once: true });
      setTimeout(() => document.removeEventListener('securitypolicyviolation', blocked), 5000);
      form.submit();
    } catch (err) {
      toast(errText(err), 'error');
      setBusy(false);
    }
  };
  return (
    <>
      <Group
        title={props.hasGithub ? 'Another connection' : 'Connect GitHub'}
        footer={
          props.canSetup && (!props.hasGithub || more())
            ? 'GitHub asks you to confirm the new app, then sends you back here. The app’s keys are kept on this server, never shown.'
            : undefined
        }
      >
        <Show
          when={!props.hasGithub || more()}
          fallback={
            <div class="flex items-center justify-between gap-3 px-4 py-3">
              <span class="text-[15px] text-ink-2">GitHub is connected. Another GitHub app (for another organisation) needs its own connection.</span>
              <Button size="sm" onClick={() => setMore(true)}>
                Add another
              </Button>
            </div>
          }
        >
          <Show
            when={props.canSetup}
            fallback={
              <p class="px-4 py-3 text-[15px] text-ink-2">
                {props.publicUrl
                  ? 'This server has nowhere to keep the app’s keys. Run it with a data directory, or set the DRAGONFLY_GITHUB_APP_* settings.'
                  : 'This server doesn’t know its public address, which GitHub needs for webhooks. Set DRAGONFLY_PUBLIC_URL and restart.'}
              </p>
            }
          >
            <form class="flex flex-col gap-3 px-4 py-3" onSubmit={start}>
              <Field label="App name on GitHub (optional)" id="gh-app-name" hint="34 characters at most, unique on GitHub. Leave empty for a name based on this server’s address.">
                <Input id="gh-app-name" maxLength={34} value={name()} onInput={(e) => setName(e.currentTarget.value)} placeholder="Dragonfly" autocomplete="off" />
              </Field>
              <Show when={props.hasGithub}>
                <Field label="Connection name" id="gh-conn" hint="A connection named github exists; give this one another name (lowercase, dashes).">
                  <Input id="gh-conn" value={conn()} onInput={(e) => setConn(e.currentTarget.value)} placeholder="github-work" autocomplete="off" pattern="[a-z0-9\-]{2,40}" />
                </Field>
              </Show>
              <div class="flex items-center justify-between gap-3">
                <span class="text-[13px] text-ink-3">Webhooks go to {props.publicUrl}</span>
                <Button type="submit" variant="primary" size="sm" busy={busy()} disabled={props.hasGithub && !conn().trim()} icon={<PlugZap class="size-3.5" aria-hidden="true" />}>
                  Connect GitHub
                </Button>
              </div>
            </form>
          </Show>
        </Show>
      </Group>
      {/* Posted to GitHub with the manifest; a real form post, as GitHub's manifest flow needs. */}
      <form ref={form} method="post" class="hidden" aria-hidden="true">
        <input ref={field} type="hidden" name="manifest" />
      </form>
    </>
  );
}

function Deliveries(props: { connections: GitConnection[] }) {
  const [name, setName] = createSignal(props.connections[0]!.name);
  const [res, { refetch }] = createResource(name, (n) => git.deliveries(n));
  const list = safe(res);
  const [busy, setBusy] = createSignal<number | null>(null);
  const retry = async (id: number) => {
    setBusy(id);
    try {
      await git.retry(name(), id);
      const d = (await refetch())?.deliveries.find((x) => x.id === id);
      toast(d?.state === 'failed' ? `Failed again: ${d.error ?? 'unknown error'}` : 'Processed again', d?.state === 'failed' ? 'error' : 'success');
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <Group
      title="Webhook deliveries"
      action={
        <Show when={props.connections.length > 1}>
          <div class="w-40">
            <Select aria-label="Connection" value={name()} onChange={(e) => setName(e.currentTarget.value)} options={props.connections.map((c) => ({ value: c.name, label: c.name }))} />
          </div>
        </Show>
      }
      footer="The last 50 events GitHub sent. Retry processes a recorded one again."
    >
      <Show when={list.error}>
        <ErrorBox error={list.error} class="m-3" />
      </Show>
      <Show when={list.latest} fallback={<Show when={!list.error}><p class="px-4 py-3 text-[15px] text-ink-3">Loading…</p></Show>}>
        {(l) => (
          <For each={l().deliveries} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No deliveries yet</p>}>
            {(d) => (
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5" data-delivery={d.id} data-state={d.state}>
                <span
                  class={cx(
                    'size-2 shrink-0 rounded-full',
                    d.state === 'failed' ? 'bg-rose-500' : d.state === 'processed' || d.state === 'done' ? 'bg-emerald-500' : d.state === 'ignored' ? 'bg-zinc-400' : 'bg-amber-500',
                  )}
                  aria-hidden="true"
                />
                <span class="min-w-0 flex-1">
                  <span class="block font-mono text-[13px]">
                    {d.event}
                    {d.action ? `.${d.action}` : ''}
                  </span>
                  <span class="block text-xs text-ink-3">
                    {label(d.state)} · <span title={dateTime(d.received_at)}>{ago(d.received_at, now())}</span>
                  </span>
                  <Show when={d.error}>
                    <span class="mt-0.5 block text-xs break-words text-danger">{d.error}</span>
                  </Show>
                </span>
                <Show when={d.state === 'failed'}>
                  <Button size="sm" busy={busy() === d.id} onClick={() => void retry(d.id)} icon={<RotateCw class="size-3.5" aria-hidden="true" />}>
                    Retry
                  </Button>
                </Show>
              </div>
            )}
          </For>
        )}
      </Show>
    </Group>
  );
}

/** Dragonfly username ↔ GitHub login, so reviews and comments made on GitHub count as that person's. */
function Identities(props: { connections: GitConnection[] }) {
  const [res, { mutate }] = createResource(() => git.identities());
  const list = safe(res);
  const [user, setUser] = createSignal('');
  const [login, setLogin] = createSignal('');
  const [conn, setConn] = createSignal(props.connections[0]!.name);
  const [busy, setBusy] = createSignal<string | null>(null);
  const existing = () => list()?.identities.find((i) => i.username === user() && i.connection === conn());
  createEffect(() => setLogin(existing()?.login ?? ''));
  const save = async (body: { username: string; connection: string; login: string | null }, done: string) => {
    setBusy(body.username);
    try {
      mutate(await git.setIdentity(body));
      toast(done);
      return true;
    } catch (e) {
      toast(errText(e), 'error');
      return false;
    } finally {
      setBusy(null);
    }
  };
  return (
    <Group title="GitHub logins" footer="Reviews and comments made on GitHub by these logins count as the person’s in Dragonfly.">
      <Show when={list.error}>
        <ErrorBox error={list.error} class="m-3" />
      </Show>
      <For each={list()?.identities ?? []} fallback={<Show when={list()}><p class="px-4 py-3 text-[15px] text-ink-3">No logins linked yet</p></Show>}>
        {(i: GitIdentity) => (
          <Row label={i.username}>
            <span class="inline-flex items-center gap-2">
              <span class="font-mono text-sm">{i.login}</span>
              <Show when={props.connections.length > 1}>
                <span class="text-xs text-ink-3">{i.connection}</span>
              </Show>
              <Button
                size="sm"
                variant="danger"
                busy={busy() === i.username}
                aria-label={`Unlink ${i.login} from ${i.username}`}
                onClick={() => void save({ username: i.username, connection: i.connection, login: null }, `Unlinked ${i.login}`)}
              >
                Unlink
              </Button>
            </span>
          </Row>
        )}
      </For>
      <form
        class="flex flex-wrap items-end gap-2 px-4 py-3"
        aria-label="Link a GitHub login"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!user() || !login().trim()) return;
          if (await save({ username: user(), connection: conn(), login: login().trim() }, `${user()} is ${login().trim()} on GitHub`)) setUser('');
        }}
      >
        <div class="min-w-36 flex-1">
          <Select
            aria-label="Person"
            value={user()}
            onChange={(e) => setUser(e.currentTarget.value)}
            options={[{ value: '', label: 'Choose a person…' }, ...(store.users() ?? []).map((u) => ({ value: u.username, label: `${u.username}${isAgent(u.username) ? ' (agent)' : ''}` }))]}
          />
        </div>
        <Show when={props.connections.length > 1}>
          <div class="w-36">
            <Select aria-label="Connection" value={conn()} onChange={(e) => setConn(e.currentTarget.value)} options={props.connections.map((c) => ({ value: c.name, label: c.name }))} />
          </div>
        </Show>
        <div class="min-w-36 flex-1">
          <Input aria-label="GitHub login" placeholder="GitHub login" value={login()} onInput={(e) => setLogin(e.currentTarget.value)} pattern="[A-Za-z0-9\-]{1,39}" autocomplete="off" spellcheck={false} />
        </div>
        <Button type="submit" size="sm" variant="primary" busy={!!busy() && busy() === user()} disabled={!user() || !login().trim()}>
          {existing() ? 'Change' : 'Link'}
        </Button>
      </form>
    </Group>
  );
}
