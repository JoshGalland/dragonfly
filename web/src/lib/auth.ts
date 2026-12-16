// Two ways in: Keycloak (OIDC code flow with PKCE, public client) or a pasted API token.
// Everything lives in sessionStorage or memory, never localStorage, and is cleared on sign-out.
import { createSignal } from 'solid-js';
import type { UserManager } from 'oidc-client-ts';

const TOKEN_KEY = 'dfly.token';
const MODE_KEY = 'dfly.mode';

export interface OidcInfo {
  issuer: string;
  client_id: string;
}

type Mode = 'token' | 'oidc' | null;

const [mode, setMode] = createSignal<Mode>(null);
const [ready, setReady] = createSignal(false);
const [oidcInfo, setOidcInfo] = createSignal<OidcInfo | null>(null);
const [notice, setNotice] = createSignal<string | null>(null);

export const authReady = ready;
export const signedIn = () => mode() !== null;
export const authMode = mode;
export const oidcConfig = oidcInfo;
/** A message for the sign-in screen, e.g. why the session ended. */
export const authNotice = notice;
export const clearAuthNotice = () => setNotice(null);

let manager: UserManager | null = null;
let renewing: Promise<boolean> | null = null;

async function getManager(): Promise<UserManager | null> {
  const info = oidcInfo();
  if (!info) return null;
  if (manager) return manager;
  const { UserManager, WebStorageStateStore } = await import('oidc-client-ts');
  const origin = window.location.origin;
  const base = info.issuer.replace(/\/+$/, '');
  manager = new UserManager({
    authority: base,
    client_id: info.client_id,
    redirect_uri: `${origin}/auth/callback`,
    post_logout_redirect_uri: `${origin}/`,
    response_type: 'code',
    scope: 'openid profile email',
    // Keycloak's endpoints, so no discovery round trip is needed.
    metadata: {
      issuer: base,
      authorization_endpoint: `${base}/protocol/openid-connect/auth`,
      token_endpoint: `${base}/protocol/openid-connect/token`,
      end_session_endpoint: `${base}/protocol/openid-connect/logout`,
      jwks_uri: `${base}/protocol/openid-connect/certs`,
      userinfo_endpoint: `${base}/protocol/openid-connect/userinfo`,
    },
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
    stateStore: new WebStorageStateStore({ store: window.sessionStorage }),
    automaticSilentRenew: true, // uses the refresh token; no iframes (the CSP forbids framing)
    monitorSession: false,
    loadUserInfo: false,
  });
  manager.events.addSilentRenewError(() => void endSession('Your sign-in expired. Sign in again to continue.'));
  return manager;
}

/** Load the sign-in config and restore any session in this tab. */
export async function initAuth() {
  try {
    const res = await fetch('/api/v1/auth/config', { headers: { Accept: 'application/json' } });
    if (res.ok) setOidcInfo(((await res.json()) as { oidc: OidcInfo | null }).oidc);
  } catch {
    // offline or old server: token sign-in still works
  }
  if (sessionStorage.getItem(TOKEN_KEY)) setMode('token');
  else if (sessionStorage.getItem(MODE_KEY) === 'oidc' && oidcInfo()) {
    const m = await getManager();
    const user = await m?.getUser();
    if (user && !user.expired) setMode('oidc');
    else if (user && (await renew())) setMode('oidc');
    else sessionStorage.removeItem(MODE_KEY);
  }
  setReady(true);
}

async function renew(): Promise<boolean> {
  const m = await getManager();
  if (!m) return false;
  renewing ??= m
    .signinSilent()
    .then((u) => !!u && !u.expired)
    .catch(() => false)
    .finally(() => (renewing = null));
  return renewing;
}

export async function currentToken(): Promise<string | null> {
  if (mode() === 'token') return sessionStorage.getItem(TOKEN_KEY);
  if (mode() === 'oidc') {
    const m = await getManager();
    let user = await m?.getUser();
    if (user?.expired && (await renew())) user = await m?.getUser();
    return user?.access_token ?? null;
  }
  return null;
}

/** Called on a 401. Returns true when the request should be retried with a fresh token. */
export async function handleUnauthorized(): Promise<boolean> {
  if (mode() === 'oidc' && (await renew())) return true;
  await endSession(mode() === 'token' ? 'That API token was rejected: it may be revoked or expired.' : 'Your sign-in expired. Sign in again to continue.');
  return false;
}

async function endSession(message: string | null) {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(MODE_KEY);
  if (manager) await manager.removeUser().catch(() => {});
  setNotice(message);
  setMode(null);
}

/** Check the token against /me before keeping it. Throws the API error on failure. */
export async function signInWithToken(token: string) {
  const t = token.trim();
  const res = await fetch('/api/v1/me', { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error?.message ?? `Sign-in failed (${res.status})`);
  }
  sessionStorage.setItem(TOKEN_KEY, t);
  setNotice(null);
  setMode('token');
}

export async function signInWithKeycloak(returnTo = '/') {
  const m = await getManager();
  if (!m) throw new Error('Keycloak sign-in is not configured on this server.');
  await m.signinRedirect({ state: { returnTo } });
}

/** Finish the redirect from Keycloak; returns where to go next. */
export async function completeSignIn(): Promise<string> {
  const m = await getManager();
  if (!m) throw new Error('Keycloak sign-in is not configured on this server.');
  const user = await m.signinRedirectCallback();
  sessionStorage.setItem(MODE_KEY, 'oidc');
  setNotice(null);
  setMode('oidc');
  const to = (user.state as { returnTo?: string } | undefined)?.returnTo;
  return to && to.startsWith('/') && !to.startsWith('//') ? to : '/';
}

export async function signOut() {
  const wasOidc = mode() === 'oidc';
  const m = wasOidc ? await getManager() : null;
  const user = await m?.getUser();
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(MODE_KEY);
  if (m && user) {
    // RP-initiated logout ends the Keycloak session too, then Keycloak sends the browser back to /.
    await m.signoutRedirect({ id_token_hint: user.id_token }).catch(async () => {
      await m.removeUser();
      setMode(null);
    });
    return;
  }
  await m?.removeUser().catch(() => {});
  setNotice(null);
  setMode(null);
}
