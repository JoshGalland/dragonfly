// Keeping the Activity feed current: poll for events after a cursor, page until caught up, and drop answers that
// arrive after the feed was reloaded (another project picked, Refresh pressed) so they never mix into it.

export interface FeedPage<E> {
  events: E[];
  next_after: number;
}

export interface FeedPoller<E> {
  /** Start a fresh load: every request begun before it is now stale. Returns its token. */
  begin(): number;
  /** Whether a request begun with this token (begin() or token()) still belongs to the feed on screen. */
  current(token: number): boolean;
  /** The token for work that should be dropped by the next begin() but doesn't itself restart the feed (Load older). */
  token(): number;
  /** The feed now shows everything up to this event id. */
  caughtUp(after: number): void;
  /** Fetch every event after the cursor (oldest first, page by page) and hand over the new ones, newest first. */
  poll(): Promise<void>;
}

/**
 * fetchPage(after, limit) returns events with id > after, oldest first (order=asc). One poll at a time: a poll asked for
 * while one is running is skipped (the running one covers it). At most maxPages pages per poll; the cursor moves to the
 * last event fetched, so the next poll carries on without a gap.
 */
export function createFeedPoller<E extends { id: number }>(opts: {
  fetchPage: (after: number, limit: number) => Promise<FeedPage<E>>;
  onNew: (newestFirst: E[]) => void;
  limit?: number;
  maxPages?: number;
}): FeedPoller<E> {
  const limit = opts.limit ?? 200;
  const maxPages = opts.maxPages ?? 10;
  let gen = 0;
  let after: number | null = null;
  let polling = false;
  return {
    begin: () => {
      after = null;
      return ++gen;
    },
    current: (t) => t === gen,
    token: () => gen,
    caughtUp: (a) => {
      after = a;
    },
    poll: async () => {
      if (polling || after === null) return;
      polling = true;
      const mine = gen;
      try {
        let cursor = after;
        const got: E[] = [];
        for (let page = 0; page < maxPages; page++) {
          const r = await opts.fetchPage(cursor, limit);
          if (mine !== gen) return;
          got.push(...r.events);
          cursor = Math.max(cursor, r.next_after);
          if (r.events.length < limit) break;
        }
        if (mine !== gen) return;
        after = cursor;
        if (got.length) opts.onNew(got.reverse());
      } finally {
        polling = false;
      }
    },
  };
}

/** Put new events (newest first) in front of the feed, skipping any it already has. */
export function prependNew<E extends { id: number }>(feed: readonly E[], newestFirst: readonly E[]): E[] {
  const have = new Set(feed.map((e) => e.id));
  const add = newestFirst.filter((e) => !have.has(e.id));
  return add.length ? [...add, ...feed] : (feed as E[]);
}
