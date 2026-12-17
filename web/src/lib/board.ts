// Board moves: which columns a card can go to for this user, and undoing one failed move without touching others.
import type { Issue, Status } from './api';

/**
 * Where this user can move a card. allowed_transitions already reflects their project role (empty below developer);
 * on top of that, the people whose work is under review can't approve it (review → resolved), so it isn't offered.
 */
export function movesFor(issue: Pick<Issue, 'status' | 'allowed_transitions' | 'review' | 'handler'>, me: string | undefined): Status[] {
  const own = issue.status === 'review' && !!me && (issue.review?.requested_by === me || issue.handler === me);
  return issue.allowed_transitions.filter((s) => !(own && s === 'resolved'));
}

/** One card's fields set (optimistic move, or putting it back); every other card is left as it is now. */
export function patchCard<T extends Pick<Issue, 'key'>>(issues: readonly T[], key: string, patch: Partial<T>): T[] {
  return issues.map((i) => (i.key === key ? { ...i, ...patch } : i));
}
