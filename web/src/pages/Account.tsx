import { For, Show, createResource, createSignal } from 'solid-js';
import { A } from '@solidjs/router';
import { BookOpen, Check, ChevronRight, Copy, Inbox, KeyRound, LogOut, Plus } from 'lucide-solid';
import { WaitingCount } from '../components/Shell';
import { api, SCOPES, type Token } from '../lib/api';
import { ago, dateTime, label } from '../lib/format';
import { authMode, signOut } from '../lib/auth';
import { canWrite, now, store, toast } from '../lib/store';
import { Avatar, Button, ErrorBox, Field, Group, Input, PageHeader, Row, Sheet, Skeleton, cx } from '../components/ui';
import { safe } from '../lib/resource';

export function Account() {
  const [tokensRes, { refetch }] = createResource(() => api.get<{ tokens: Token[] }>('/tokens').then((r) => r.tokens));
  const tokens = safe(tokensRes);
  const [creating, setCreating] = createSignal(false);
  const [revoking, setRevoking] = createSignal<Token | null>(null);
  const [busy, setBusy] = createSignal(false);
  /** The server only creates tokens for a Keycloak sign-in or an admin token, so a leaked token can't mint more. */
  const canMint = () => authMode() === 'oidc' || (!!store.me()?.is_admin && !!store.me()?.scopes.includes('admin'));

  const revoke = async () => {
    const t = revoking();
    if (!t) return;
    setBusy(true);
    try {
      await api.post(`/tokens/${t.id}/revoke`);
      toast(`Token “${t.name}” revoked`);
      setRevoking(null);
      await refetch();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="animate-page">
      <PageHeader
        title="Account"
        actions={
          <Button size="sm" variant="danger" onClick={() => void signOut()} icon={<LogOut class="size-3.5" aria-hidden="true" />}>
            Sign out
          </Button>
        }
      />
      <div class="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div class="flex flex-col gap-6">
          <Show when={store.me()} fallback={<Skeleton rows={3} />}>
            {(m) => (
              <>
                <div class="flex items-center gap-4 rounded-2xl bg-surface p-4 shadow-card ring-1 ring-line">
                  <Avatar name={m().username} agent={m().kind === 'agent'} size="md" class="size-14! text-lg!" />
                  <div class="min-w-0">
                    <p class="truncate text-[20px] font-semibold">{m().display_name}</p>
                    <p class="truncate text-[15px] text-ink-3">
                      {m().username} · {m().kind === 'agent' ? 'Agent' : 'Human'}
                      {m().is_admin ? ' · Administrator' : ''}
                    </p>
                  </div>
                </div>
                <Group title="Session" footer={authMode() === 'token' ? 'Signed in with an API token kept in this tab only.' : 'Signed in with Keycloak.'}>
                  <Row label="Signed in with">{authMode() === 'token' ? 'API token' : 'Keycloak'}</Row>
                  <Row label="Scopes">
                    <span class="inline-flex flex-wrap justify-end gap-1">
                      <For each={m().scopes}>{(s) => <span class="rounded-full bg-fill px-2 py-0.5 text-xs font-medium text-ink-2">{s}</span>}</For>
                    </span>
                  </Row>
                </Group>
                {/* Waiting on you is in the desktop sidebar; phones reach it from here. */}
                <A
                  href="/waiting"
                  class="flex items-center gap-3 rounded-2xl bg-surface px-4 py-3 shadow-card ring-1 ring-line transition-colors hover:bg-fill/60 lg:hidden"
                >
                  <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text">
                    <Inbox class="size-4.5" aria-hidden="true" />
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block text-[15px] font-medium">Waiting on you</span>
                    <span class="block truncate text-[13px] text-ink-3">Sign-offs, questions, reviews and mentions</span>
                  </span>
                  <WaitingCount class="" />
                  <ChevronRight class="size-4.5 text-ink-3" aria-hidden="true" />
                </A>
                {/* Docs is in the desktop sidebar; phones reach it from here. rel="external": the docs are a separate static site. */}
                <a
                  href="/docs/"
                  rel="external"
                  class="flex items-center gap-3 rounded-2xl bg-surface px-4 py-3 shadow-card ring-1 ring-line transition-colors hover:bg-fill/60 lg:hidden"
                >
                  <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-text">
                    <BookOpen class="size-4.5" aria-hidden="true" />
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block text-[15px] font-medium">Docs</span>
                    <span class="block truncate text-[13px] text-ink-3">Guides and the API reference</span>
                  </span>
                  <ChevronRight class="size-4.5 text-ink-3" aria-hidden="true" />
                </a>
                <Group title="Project roles" footer={m().is_admin ? 'Administrators can see and manage every project.' : undefined}>
                  <For each={m().projects} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No project roles yet. Ask an admin to add you to a project.</p>}>
                    {(p) => <Row label={p.key}>{label(p.role)}</Row>}
                  </For>
                </Group>
              </>
            )}
          </Show>
        </div>

        <Group
          title="API tokens"
          footer={
            'Tokens let agents and scripts use the API and MCP server. Revoked tokens stop working immediately and stay listed.' +
            (canMint() ? '' : ' To create one, sign in with Keycloak or ask an administrator.')
          }
          action={
            <Show when={canWrite() && canMint()}>
              <button type="button" class="inline-flex items-center gap-1 text-sm font-medium text-accent-text hover:underline" onClick={() => setCreating(true)}>
                <Plus class="size-4" aria-hidden="true" /> New token
              </button>
            </Show>
          }
        >
          <Show when={tokens.error}>
            <div class="p-3">
              <ErrorBox error={tokens.error} />
            </div>
          </Show>
          <Show when={tokens()} fallback={<Show when={!tokens.error}><p class="px-4 py-3 text-ink-3">Loading…</p></Show>}>
            <For each={[...tokens()!].reverse()} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No tokens yet</p>}>
              {(t) => (
                <div class={cx('flex items-center gap-3 px-4 py-3', t.revoked_at && 'opacity-60')}>
                  <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-fill text-ink-3">
                    <KeyRound class="size-4.5" aria-hidden="true" />
                  </span>
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-[15px] font-medium">
                      {t.name}
                      <Show when={t.revoked_at}>
                        <span class="ml-2 rounded-full bg-fill px-2 py-0.5 text-xs font-normal text-ink-2">Revoked</span>
                      </Show>
                    </p>
                    <p class="truncate text-xs text-ink-3">
                      {t.scopes.join(', ')} · created {ago(t.created_at, now())}
                      {t.last_used_at ? ` · used ${ago(t.last_used_at, now())}` : ' · never used'}
                      {t.expires_at ? ` · expires ${dateTime(t.expires_at).split(',')[0]}` : ''}
                    </p>
                  </div>
                  <Show when={!t.revoked_at && canWrite()}>
                    <Button size="sm" variant="danger" onClick={() => setRevoking(t)}>
                      Revoke
                    </Button>
                  </Show>
                </div>
              )}
            </For>
          </Show>
        </Group>
      </div>

      <CreateToken open={creating()} onClose={() => setCreating(false)} onCreated={() => void refetch()} />
      <Sheet
        open={!!revoking()}
        onClose={() => setRevoking(null)}
        title="Revoke token?"
        footer={
          <>
            <Button onClick={() => setRevoking(null)}>Cancel</Button>
            <Button variant="primary" class="bg-danger! text-white! dark:text-canvas!" busy={busy()} onClick={revoke}>
              Revoke
            </Button>
          </>
        }
      >
        <p class="text-[15px] text-ink-2">
          Anything using <span class="font-semibold text-ink">“{revoking()?.name}”</span> will stop working straight away. This can't be undone, but you can create a new token.
        </p>
      </Sheet>
    </div>
  );
}

function CreateToken(props: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = createSignal('');
  const [scopes, setScopes] = createSignal<string[]>(['read', 'write']);
  const [days, setDays] = createSignal('');
  const [secret, setSecret] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const held = () => store.me()?.scopes ?? [];

  const close = () => {
    setName('');
    setScopes(['read', 'write']);
    setDays('');
    setSecret(null);
    setCopied(false);
    setError(null);
    props.onClose();
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ token: string }>('/tokens', {
        name: name().trim(),
        scopes: scopes(),
        ...(days() ? { expires_in_days: Number(days()) } : {}),
      });
      setSecret(r.token);
      props.onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret()!);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Copy failed: select the token and copy it by hand', 'error');
    }
  };

  return (
    <Sheet
      open={props.open}
      onClose={close}
      title={secret() ? 'Token created' : 'New API token'}
      footer={
        <Show
          when={!secret()}
          fallback={
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          }
        >
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="token-form" variant="primary" busy={busy()} disabled={!name().trim() || !scopes().length}>
            Create token
          </Button>
        </Show>
      }
    >
      <Show
        when={!secret()}
        fallback={
          <div class="flex flex-col gap-3">
            <p class="text-[15px] text-ink-2">Copy it now and keep it in a password manager. It won't be shown again.</p>
            <div class="flex items-center gap-2 rounded-xl bg-fill p-2 pl-3">
              <code class="min-w-0 flex-1 font-mono text-[13px] break-all select-all" data-testid="new-token">
                {secret()}
              </code>
              <Button size="sm" variant="primary" onClick={copy} icon={copied() ? <Check class="size-4" aria-hidden="true" /> : <Copy class="size-4" aria-hidden="true" />}>
                {copied() ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </div>
        }
      >
        <form id="token-form" onSubmit={submit} class="flex flex-col gap-4">
          <Field label="Name" id="tk-name" hint="What will use it, e.g. triage-agent">
            <Input id="tk-name" value={name()} onInput={(e) => setName(e.currentTarget.value)} required maxLength={100} />
          </Field>
          <fieldset class="flex flex-col gap-1.5">
            <legend class="mb-1.5 text-[13px] font-medium text-ink-2">Scopes</legend>
            <div class="flex flex-wrap gap-2">
              <For each={SCOPES.filter((s) => held().includes(s))}>
                {(s) => (
                  <label
                    class={cx(
                      'inline-flex h-9 cursor-pointer items-center gap-2 rounded-full px-3.5 text-sm font-medium ring-1 transition-colors has-focus-visible:outline-2 has-focus-visible:outline-accent',
                      scopes().includes(s) ? 'bg-accent-soft text-accent-text ring-accent' : 'bg-surface text-ink-2 ring-line',
                    )}
                  >
                    <input
                      type="checkbox"
                      class="sr-only"
                      checked={scopes().includes(s)}
                      onChange={(e) => setScopes((x) => (e.currentTarget.checked ? [...x, s] : x.filter((y) => y !== s)))}
                    />
                    <Show when={scopes().includes(s)}>
                      <Check class="size-3.5" aria-hidden="true" />
                    </Show>
                    {s}
                  </label>
                )}
              </For>
            </div>
          </fieldset>
          <Field label="Expires after (days)" id="tk-days" hint="At most 365 days (12 months); leave empty for 365">
            <Input id="tk-days" type="number" min="1" max="365" inputmode="numeric" value={days()} onInput={(e) => setDays(e.currentTarget.value)} />
          </Field>
          <Show when={error()}>
            <ErrorBox error={error()} />
          </Show>
        </form>
      </Show>
    </Sheet>
  );
}
