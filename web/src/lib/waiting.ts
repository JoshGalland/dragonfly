// What waits on the signed-in person (GET /api/v1/waiting): the Waiting on you page and its count in the sidebar.
// Refreshed every minute while the tab is visible, when the tab comes back, and after an action that changes it.
import { createRoot, createSignal } from 'solid-js';
import { api, type Waiting } from './api';
import { signedIn } from './auth';

const REFRESH_MS = 60_000;

/** The sections of a Waiting answer and what names a row in each. */
const ROW_ID: { [K in keyof Waiting]?: (x: any) => string | number } = {
  asks: (x) => x.ask_id,
  signoffs: (x) => x.signoff_id,
  feedback: (x) => x.key,
  reviews: (x) => x.key,
  mentions: (x) => `${x.source ?? 'chat'}:${x.id}`,
  runs: (x) => x.run,
  skill_proposals: (x) => x.id,
  top: (x) => `${x.section}:${x.key}:${x.id}`,
};

/**
 * A fresh answer with every unchanged row replaced by the object already on screen. The page draws rows by object, so
 * a row that did not change is left alone: what is typed in it, its focus and its open panels survive a refresh.
 */
export function keepRows(prev: Waiting | undefined, next: Waiting): Waiting {
  if (!prev) return next;
  const out = { ...next } as Record<string, unknown>;
  for (const [section, id] of Object.entries(ROW_ID)) {
    const before = (prev as unknown as Record<string, unknown[] | undefined>)[section];
    const after = (next as unknown as Record<string, unknown[] | undefined>)[section];
    if (!before || !after) continue;
    const old = new Map(before.map((x) => [id!(x), x]));
    out[section] = after.map((x) => {
      const o = old.get(id!(x));
      return o && JSON.stringify(o) === JSON.stringify(x) ? o : x;
    });
  }
  return out as unknown as Waiting;
}

export const waiting = createRoot(() => {
  const [data, setData] = createSignal<Waiting | undefined>(undefined);
  const [error, setError] = createSignal<unknown>(null);
  let inFlight: Promise<void> | null = null;

  const refresh = (): Promise<void> => {
    if (!signedIn()) return Promise.resolve();
    inFlight ??= api
      .get<Waiting>('/waiting')
      .then((w) => {
        setData(keepRows(data(), w));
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

  /** Take an ask off the list at once (answered, snoozed or sent back), before the refresh confirms it. */
  const dropAsk = (askId: number) => {
    const d = data();
    if (!d?.asks?.some((a) => a.ask_id === askId)) return;
    const asks = d.asks.filter((a) => a.ask_id !== askId);
    setData({ ...d, asks, counts: { ...d.counts, asks: asks.length }, total: Math.max(0, d.total - 1) });
  };

  return { data, error, refresh, dropAsk, total: () => data()?.total ?? 0 };
});
