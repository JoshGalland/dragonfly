// Wall-clock maths for scheduled runs, with Intl only (no time zone library). A schedule fires at HH:MM local time in
// an IANA time zone on chosen days of the week. Daylight saving follows Temporal's "compatible" rule:
//   - a local time that doesn't exist (clocks jump forward past it) fires once, as many minutes after the jump as it
//     was after the last minute before it (02:30 on a 02:00→03:00 night fires at 03:30);
//   - a local time that happens twice (clocks go back) fires once, at the first of the two.
// Each local day has at most one slot, so a slot is named by its instant (UTC) and stored once.

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const formatters = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(tz, f);
  }
  return f;
}

/** Whether tz is an IANA time zone this runtime knows. */
export function validTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface Wall {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
}

/** The local wall-clock time of an instant in tz. */
export function wallOf(ms: number, tz: string): Wall {
  const p: Record<string, number> = {};
  for (const part of fmt(tz).formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year!, m: p.month!, d: p.day!, hh: p.hour === 24 ? 0 : p.hour!, mm: p.minute! };
}

/** tz's offset from UTC at an instant, in ms (Sydney in summer: +11 h). */
function offsetAt(ms: number, tz: string): number {
  const p: Record<string, number> = {};
  for (const part of fmt(tz).formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour === 24 ? 0 : p.hour!, p.minute!, p.second!);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which local wall time y-m-d hh:mm happens in tz. A time skipped by a jump forward maps to the same
 * distance past the jump; a time that happens twice maps to the earlier instant.
 */
export function instantOf(w: Wall, tz: string): number {
  const naive = Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm);
  // The offsets a day either side: around a transition they differ, else they agree.
  const before = offsetAt(naive - 86_400_000, tz);
  const after = offsetAt(naive + 86_400_000, tz);
  const candidates = [...new Set([naive - before, naive - after])].sort((a, b) => a - b);
  const exact = candidates.filter((t) => naive - offsetAt(t, tz) === t);
  if (exact.length) return exact[0]!; // the earlier of a repeated time
  // A skipped time: read it with the offset from before the jump, which lands as far past the jump as it was meant to be.
  return naive - before;
}

/** Calendar arithmetic on a local date (no time zone involved). */
function addDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number; dow: number } {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), dow: t.getUTCDay() };
}

export interface ScheduleTiming {
  /** "HH:MM", 24-hour. */
  time: string;
  time_zone: string;
  days: Weekday[];
}

export interface Slot {
  /** The instant it is due. */
  at: number;
  /** Its local date and time in the schedule's zone, e.g. 2026-12-20 03:00 (the time as set, even when DST moved it). */
  local: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

function slotOn(day: { y: number; m: number; d: number; dow: number }, t: ScheduleTiming): Slot | null {
  if (!t.days.includes(WEEKDAYS[day.dow]!)) return null;
  const [hh, mm] = t.time.split(':').map(Number) as [number, number];
  return { at: instantOf({ y: day.y, m: day.m, d: day.d, hh, mm }, t.time_zone), local: `${day.y}-${pad(day.m)}-${pad(day.d)} ${t.time}` };
}

/** Slots due in (from, to], oldest first. Looks at most 9 local days back from `to`. */
export function slotsBetween(t: ScheduleTiming, from: number, to: number): Slot[] {
  const today = wallOf(to, t.time_zone);
  const out: Slot[] = [];
  for (let k = -9; k <= 1; k++) {
    const s = slotOn(addDays(today.y, today.m, today.d, k), t);
    if (s && s.at > from && s.at <= to) out.push(s);
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The first slot after `after` (strictly), within the next 8 local days; null when no day is chosen. */
export function nextSlot(t: ScheduleTiming, after: number): Slot | null {
  const today = wallOf(after, t.time_zone);
  for (let k = -1; k <= 8; k++) {
    const s = slotOn(addDays(today.y, today.m, today.d, k), t);
    if (s && s.at > after) return s;
  }
  return null;
}
