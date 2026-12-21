// Errors in the web app are sent to the server, which files them as tickets where it reports its own failures
// (DF-15). Only real Error objects from our own code: failed API calls are expected and never sent, and neither are
// errors the browser hides from the page ("Script error." from another origin). At most five per page load, each
// distinct error once; sending never throws and never shows anything.

import { ApiError, request } from './api';
import { signedIn } from './auth';

const seen = new Set<string>();
const MAX_PER_LOAD = 5;

export function reportClientError(err: unknown, source: 'error' | 'unhandledrejection' | 'boundary') {
  try {
    if (!(err instanceof Error) || err instanceof ApiError || !signedIn() || seen.size >= MAX_PER_LOAD) return;
    const key = `${err.name}:${err.message}`.slice(0, 300);
    if (seen.has(key)) return;
    seen.add(key);
    void request('POST', '/client-errors', {
      name: (err.name || 'Error').slice(0, 100),
      message: err.message.slice(0, 2000),
      stack: (err.stack ?? '').slice(0, 20000),
      path: location.pathname.slice(0, 500),
      source,
    }).catch(() => undefined);
  } catch {
    // reporting an error must never cause one
  }
}

export function installErrorReporting() {
  window.addEventListener('error', (ev) => reportClientError(ev.error, 'error'));
  window.addEventListener('unhandledrejection', (ev) => reportClientError(ev.reason, 'unhandledrejection'));
}
