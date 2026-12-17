// What waits on the signed-in person (GET /api/v1/waiting): the Waiting on you page and its count in the sidebar.
// Refreshed every minute while the tab is visible, when the tab comes back, and after an action that changes it.
import { createRoot, createSignal } from 'solid-js';
import { api, type Waiting } from './api';
import { signedIn } from './auth';

const REFRESH_MS = 60_000;

export const waiting = createRoot(() => {
  const [data, setData] = createSignal<Waiting | undefined>(undefined);
  const [error, setError] = createSignal<unknown>(null);
  let inFlight: Promise<void> | null = null;

  const refresh = (): Promise<void> => {
    if (!signedIn()) return Promise.resolve();
    inFlight ??= api
      .get<Waiting>('/waiting')
      .then((w) => {
        setData(w);
        setError(null);
      })
      .catch((e) => setError(e))
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  setInterval(() => {
    if (document.visibilityState === 'visible') void refresh();
  }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh();
  });

  return { data, error, refresh, total: () => data()?.total ?? 0 };
});
