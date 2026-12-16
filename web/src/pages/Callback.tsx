import { Show, createSignal, onMount } from 'solid-js';
import { useNavigate } from '@solidjs/router';
import { completeSignIn, initAuth, authReady } from '../lib/auth';
import { Button, ErrorBox, Spinner } from '../components/ui';
import { Logo } from '../components/Logo';

/** Keycloak sends the browser here with ?code=…&state=…; swap the code (PKCE) for tokens, then go on. */
export function Callback() {
  const navigate = useNavigate();
  const [error, setError] = createSignal<unknown>(null);
  onMount(async () => {
    try {
      if (!authReady()) await initAuth();
      const to = await completeSignIn();
      navigate(to, { replace: true });
    } catch (e) {
      setError(e);
    }
  });
  return (
    <div class="flex min-h-dvh flex-col items-center justify-center gap-5 px-6">
      <Logo class="size-12" />
      <Show
        when={error()}
        fallback={
          <p class="flex items-center gap-2 text-ink-2">
            <Spinner class="size-4" /> Signing you in…
          </p>
        }
      >
        <div class="w-full max-w-sm">
          <ErrorBox error={error()} />
          <Button class="mt-4 w-full" variant="primary" onClick={() => navigate('/', { replace: true })}>
            Back to sign in
          </Button>
        </div>
      </Show>
    </div>
  );
}
