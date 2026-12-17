// Formatting helpers: labels, relative times, initials.

/** "have_not_tried" → "Have not tried" */
export function label(v: string | null | undefined): string {
  if (!v) return '';
  const s = v.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86400],
  ['month', 30 * 86400],
  ['week', 7 * 86400],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const secs = (new Date(iso).getTime() - now) / 1000;
  if (Math.abs(secs) < 45) return 'just now';
  for (const [unit, size] of UNITS) if (Math.abs(secs) >= size || unit === 'minute') return rtf.format(Math.round(secs / size), unit);
  return '';
}

/** Time left until an ISO time, e.g. "24 min left". */
export function timeLeft(iso: string, now = Date.now()): string {
  const mins = Math.max(0, Math.round((new Date(iso).getTime() - now) / 60000));
  if (mins < 1) return 'under a minute left';
  if (mins < 90) return `${mins} min left`;
  return `${Math.round(mins / 60)} h left`;
}

const dtf = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const df = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
export const dateTime = (iso: string | null | undefined) => (iso ? dtf.format(new Date(iso)) : '');
export const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(today.getTime() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return df.format(d);
};

export function initials(name: string | null | undefined): string {
  if (!name) return '?';
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts[1]?.[0] ?? '') : (parts[0]?.[1] ?? ''))).toUpperCase() || '?';
}

export function plural(n: number, one: string, many = one + 's') {
  return `${n} ${n === 1 ? one : many}`;
}

/** Compact age since an ISO time: "5m", "3h", "2d", "6w". */
export function shortAge(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const mins = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${Math.max(1, mins)}m`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)}h`;
  const days = Math.floor(mins / 1440);
  return days < 28 ? `${days}d` : `${Math.floor(days / 7)}w`;
}
