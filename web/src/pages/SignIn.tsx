import { Show, createSignal } from 'solid-js';
import { useLocation } from '@solidjs/router';
import { KeyRound, ShieldCheck } from 'lucide-solid';
import { authNotice, oidcConfig, signInWithKeycloak, signInWithToken } from '../lib/auth';
import { Button, ErrorBox, Input, cx } from '../components/ui';
import { Logo } from '../components/Logo';

export function SignIn() {
  const loc = useLocation();
  const [showToken, setShowToken] = createSignal(!oidcConfig());
  const [token, setToken] = createSignal('');
  const [busy, setBusy] = createSignal<'kc' | 'token' | null>(null);
  const [error, setError] = createSignal<unknown>(null);

  const keycloak = async () => {
    setBusy('kc');
    setError(null);
    try {
      await signInWithKeycloak(loc.pathname + loc.search);
    } catch (e) {
      setError(e);
      setBusy(null);
    }
  };
  const submitToken = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!token().trim()) return;
    setBusy('token');
    setError(null);
    try {
      await signInWithToken(token());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div class="flex min-h-dvh items-center justify-center px-5 py-10">
      <div class="w-full max-w-[380px] animate-page">
        <div class="mb-8 flex flex-col items-center text-center">
          <Logo class="mb-4 size-14 drop-shadow-sm" />
          <h1 class="text-[28px] font-bold tracking-tight">Dragonfly</h1>
          <p class="mt-1 text-[15px] text-ink-3">Bugs, triaged by people and agents.</p>
        </div>

        <div class="rounded-[22px] bg-surface p-5 shadow-card ring-1 ring-line">
          <Show when={authNotice()}>
            <p role="status" class="mb-4 rounded-xl bg-fill px-3 py-2 text-sm text-ink-2">
              {authNotice()}
            </p>
          </Show>
          <Show when={error()}>
            <ErrorBox error={error()} class="mb-4" />
          </Show>

          <Show when={oidcConfig()}>
            <Button variant="primary" class="h-11 w-full" busy={busy() === 'kc'} onClick={keycloak} icon={<ShieldCheck class="size-4.5" aria-hidden="true" />}>
              Sign in with Keycloak
            </Button>
            <div class="my-4 flex items-center gap-3 text-xs text-ink-3">
              <span class="h-px flex-1 bg-line" />
              or
              <span class="h-px flex-1 bg-line" />
            </div>
          </Show>

          <Show
            when={showToken()}
            fallback={
              <Button variant="secondary" class="h-11 w-full" onClick={() => setShowToken(true)} icon={<KeyRound class="size-4.5" aria-hidden="true" />}>
                Use an API token
              </Button>
            }
          >
            <form onSubmit={submitToken} class="flex flex-col gap-3">
              <label for="token" class="text-[13px] font-medium text-ink-2">
                API token
              </label>
              <Input
                id="token"
                type="password"
                autocomplete="off"
                spellcheck={false}
                placeholder="dfly_…"
                value={token()}
                onInput={(e) => setToken(e.currentTarget.value)}
                autofocus={!oidcConfig()}
              />
              <Button type="submit" variant={oidcConfig() ? 'secondary' : 'primary'} class={cx('h-11 w-full')} busy={busy() === 'token'} disabled={!token().trim()}>
                Continue
              </Button>
              <p class="text-xs leading-relaxed text-ink-3">Kept in this tab only and forgotten when you sign out or close it.</p>
            </form>
          </Show>
        </div>
        <p class="mt-6 text-center text-sm">
          <a href="/docs/" rel="external" class="font-medium text-accent-text hover:underline">
            Read the documentation
          </a>
        </p>
      </div>
    </div>
  );
}
