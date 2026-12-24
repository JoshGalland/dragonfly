// What finished work taught (DF-57), as it is sent with the calls that finish it: a lesson, or "none" with a reason.
import { invalid } from './errors.js';

export interface SaidLesson {
  text: string;
  /** The symptom someone would report: what later tickets are matched on. */
  read_when: string;
  /** An earlier lesson note on the ticket that this one replaces. */
  replaces: number | null;
  /** What was wrong with that one. */
  reason: string;
}

/** The ways people and agents write "nothing to pass on" ... */
const NONE = /^(?:none|no lessons?|n\/a|nothing(?:\s+(?:to\s+(?:pass on|add|learn|report|note|share)|new))?)/i;
/** ... and what may follow for it to be that and not the start of a sentence ("None-blocking IO is needed", "Nothing else ..."). */
const REST = [/^[\s.!]*$/, /^\s*[:;,]\s*([\s\S]*)$/, /^\s*\(([\s\S]*?)\)?[\s.]*$/, /^\s+[-–—]+\s*([\s\S]*)$/, /^[–—]\s*([\s\S]*)$/, /^\.\s+([\s\S]+)$/, /^\s+(because\b[\s\S]*)$/i];

/** A lesson as sent: its text and read_when, or none and why. "none" without a reason is refused: that is the answer nobody thought about. */
export function parseLesson(v: string | { text: string; read_when?: string; replaces?: number; reason?: string }): SaidLesson | { none: string } {
  const said = typeof v === 'string' ? { text: v } : v;
  const text = said.text.trim();
  const head = NONE.exec(text);
  const m = head && REST.map((r) => r.exec(text.slice(head[0].length))).find(Boolean);
  if (m) {
    const why = (m[1] ?? '').trim().replace(/^because\s*$/i, '');
    if (!why) throw invalid('lesson', '"none" needs a reason', 'Send "none: <why>", e.g. "none: a typo in a label"; or the lesson in a sentence or two.');
    return { none: why };
  }
  const o = said as { read_when?: string; replaces?: number; reason?: string };
  return { text, read_when: o.read_when ?? '', replaces: o.replaces ?? null, reason: o.reason ?? '' };
}

/** A lesson this short rarely tells the next agent anything. */
export const LESSON_SHORT = 20;

/** What would make a saved lesson easier to find and use. */
export function lessonAdvice(l: { text: string; read_when: string }) {
  const out: { code: string; message: string; hint: string }[] = [];
  if (l.text.length < LESSON_SHORT)
    out.push({ code: 'LESSON_SHORT', message: `The lesson is only ${l.text.length} characters long`, hint: 'Say what to do and why, so it helps someone who was not here. Replace it with add_note (kind lesson, replaces, reason).' });
  if (!l.read_when)
    out.push({
      code: 'LESSON_NO_READ_WHEN',
      message: 'The lesson has no read_when, so only its own words can bring it back',
      hint: 'Next time send lesson as {text, read_when}, with read_when the symptom someone would report, e.g. "photos stop sending when the app is in the background".',
    });
  return out;
}
