// How often recall brings back the right lesson when the new ticket describes the same problem in other words (DF-57).
// The lessons (text and read_when) were written first, each as the agent that fixed the bug might leave it; the tickets
// after, as two different people might report the same thing again, without looking for shared words. The controls are
// tickets no lesson here is about. One person wrote all of it, so read the figures as a guide, not as field data.
//
// The numbers asserted are floors the code reaches today, a little under the measured ones, so a change that makes recall
// worse fails here. They are not targets. Run it to see the table: npx vitest run test/recall-reworded.test.ts
import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

interface Lesson {
  /** The ticket it was learned on. */
  on: string;
  text: string;
  read_when: string;
}
const LESSONS: Record<string, Lesson> = {
  photos: { on: 'Attachments stuck at 0% after switching apps', text: 'Hand uploads to a background URL session: the system suspends the normal one a few seconds after the app leaves the screen.', read_when: 'photos stop sending when the app is in the background' },
  tone: { on: 'Notification sound ends the call audio', text: 'Play alert sounds through the ambient audio session. The playback category takes the audio route away from a call.', read_when: 'a message alert cuts off the sound of a call' },
  clock: { on: 'Reminder fires an hour late after the clocks change', text: 'Store the local time and the zone name, and work out the instant when it is due. A stored UTC instant is wrong after daylight saving starts or ends.', read_when: 'a scheduled time is off by one hour' },
  login: { on: 'Users signed out at random', text: 'Refresh the token once for all waiting requests. Two refreshes at the same moment invalidate each other and the session dies.', read_when: 'people have to sign in again for no reason' },
  scroll: { on: 'Conversation jumps while reading', text: 'Keep the first visible row in place when older messages are inserted above it; measure before and after and correct the offset.', read_when: 'the list jumps when older messages load' },
  emoji: { on: 'Name with emoji breaks export', text: 'Cut strings by grapheme, never by code unit: half of a surrogate pair is not valid UTF-8 and the writer throws.', read_when: 'a crash or garbled text when a name has an emoji' },
  battery: { on: 'Phone runs hot overnight', text: 'Stop the Bluetooth scan after two minutes without a peer and back off. A scan left running keeps the radio awake.', read_when: 'the battery drains while the app is idle' },
  cache: { on: 'Old version shown after release', text: 'Serve index.html with no-cache and only hashed files with a long lifetime, or browsers keep the previous release.', read_when: 'a new release does not show up until people clear their browser' },
  money: { on: 'Invoice total off by a cent', text: 'Keep amounts in cents as integers and round once, at the end. Adding rounded lines gives a different total from the rounded sum.', read_when: 'a total does not match the sum of its lines' },
  keyboard: { on: 'Send button unreachable on small phones', text: 'Size the page with dvh and listen to visualViewport: the on-screen keyboard covers whatever is fixed to the bottom of the layout viewport.', read_when: 'the keyboard hides the input or a button on a phone' },
  dup: { on: 'Order created twice', text: 'Send an idempotency key with every create and make the server return the first result for a repeat. A retry after a timeout is a second request.', read_when: 'the same thing is saved twice on a slow connection' },
  search: { on: 'Search finds nothing for accents', text: 'Fold accents and case in both the index and the query (NFKD, then strip marks).', read_when: 'a search misses a name written with accents' },
  camera: { on: 'Black preview the second time', text: 'Release the camera in onPause, not onDestroy: the next screen opens before the old one is destroyed and finds the device busy.', read_when: 'the camera shows black after going back and opening it again' },
  migrate: { on: 'Upgrade failed on a large database', text: 'Add the column as nullable, fill it in batches, then tighten it. One statement over the whole table holds the lock until clients time out.', read_when: 'the service stops answering during an upgrade' },
};
/** Two tickets per lesson: the same problem, reported by someone who never saw the lesson. */
const REWORDED: [keyof typeof LESSONS & string, string][] = [
  ['photos', 'Pictures never arrive if I lock my iPhone right after sharing them'], ['photos', 'Image transfer halts once you minimise the window on Android'],
  ['tone', 'I lose the other person for a second whenever a text comes in'], ['tone', 'Incoming chat ping mutes an ongoing voice conversation'],
  ['clock', 'Standup notification came at 10 instead of 9 since Sunday'], ['clock', 'Daylight saving broke the nightly report time'],
  ['login', 'Kicked back to the password screen in the middle of my work'], ['login', 'Session expires several times a day on the web app'],
  ['scroll', 'I keep losing my place when I go back through a long chat history'], ['scroll', 'Screen leaps upward as earlier posts appear'],
  ['emoji', 'CSV download fails for a customer called Zoë 🌸'], ['emoji', 'Weird question marks in the PDF where the smiley should be'],
  ['battery', 'App uses 40% power overnight without being touched'], ['battery', 'Handset is warm in my pocket and dies by lunch'],
  ['cache', 'Colleagues still see last week\'s layout after we deployed'], ['cache', 'Have to hard refresh to get the updated site'],
  ['money', 'Statement shows $100.01 but the items add up to $100.00'], ['money', 'Rounding difference between the basket and the receipt'],
  ['keyboard', 'Cannot see what I am typing in the reply box on my mobile'], ['keyboard', 'Submit is pushed off the screen as soon as I tap a field on a small handset'],
  ['dup', 'Two identical bookings after I pressed save on the train'], ['dup', 'Customers charged double when the network is flaky'],
  ['search', 'Looking up Jose does not return José'], ['search', 'Cannot find Müller unless I type the umlaut'],
  ['camera', 'Viewfinder is blank when I return to take another picture'], ['camera', 'Scanner opens dark on the second try'],
  ['migrate', 'Site was down for ten minutes while we installed 2.4'], ['migrate', 'Requests time out as soon as the new schema is applied'],
];
const CONTROLS = [
  'Add a dark theme to the settings page', 'Translate the onboarding screens into Italian', 'Support signing in with a passkey', 'Show the author beside each comment',
  'Rename the Reports menu to Insights', 'Let admins export the audit log', 'Sort contacts by last name', 'Document how to rotate the API keys',
];

/** Lessons in the store: half as notes on fixed tickets, half as Brain entries; then `filler` newer lessons about other things. */
async function store(filler: number) {
  const ctx = await setup();
  const dev = await ctx.member('dev', 'developer');
  const reader = await ctx.member('reader', 'developer');
  const where = new Map<string, { entry?: number; ticket?: string }>();
  let i = 0;
  const add = async (l: Lesson, asEntry: boolean) => {
    ctx.clock.t += 60_000;
    if (asEntry) return { entry: (await dev('POST', '/brain/entries', { space: 'YT', type: 'lesson', title: l.on, body: l.text, read_when: l.read_when })).body.id as number };
    const key = (await dev('POST', '/issues', { project: 'YT', summary: l.on })).body.issue.key as string;
    await dev('POST', `/issues/${key}/transition`, { status: 'resolved', lesson: { text: l.text, read_when: l.read_when } });
    return { ticket: key };
  };
  for (const [k, l] of Object.entries(LESSONS)) where.set(k, await add(l, i++ % 2 === 1));
  const parts = ['printer', 'invoice footer', 'map tile', 'webhook', 'calendar feed', 'avatar', 'font', 'tooltip', 'chart axis', 'backup job', 'mail header', 'license file'];
  for (let n = 0; n < filler; n++)
    await add({ on: `The ${parts[n % parts.length]} is wrong in case ${n}`, text: `Check the ${parts[n % parts.length]} setting first; number ${n} had the default.`, read_when: `the ${parts[n % parts.length]} looks wrong` }, n % 2 === 1);
  return { ...ctx, reader, dev, where };
}

async function measure(filler: number) {
  const w = await store(filler);
  let matched = 0;
  let either = 0;
  let other = 0;
  let onControls = 0;
  const missed: string[] = [];
  const look = async (summary: string) => {
    const key = (await w.dev('POST', '/issues', { project: 'YT', summary })).body.issue.key as string;
    return (await w.reader('POST', `/issues/${key}/claim`, {})).body.recall;
  };
  const found = (r: any) => [...(r?.entries ?? []).map((e: any) => `e${e.id}`), ...(r?.tickets ?? []).map((t: any) => t.key), ...(r?.lessons ?? []).map((l: any) => l.issue)];
  for (const [k, summary] of REWORDED) {
    const r = await look(summary);
    const at = w.where.get(k)!;
    const id = at.entry ? `e${at.entry}` : at.ticket!;
    const hits = [...new Set(found(r))];
    const hit = hits.includes(id);
    const line = (r?.index.lines ?? []).some((l: string) => (at.entry ? l.startsWith(`entry ${at.entry} `) : l.startsWith(`${at.ticket} `)));
    if (hit) matched++;
    if (hit || line) either++;
    if (!hit) missed.push(summary);
    other += hits.length - (hit ? 1 : 0);
  }
  for (const c of CONTROLS) onControls += new Set(found(await look(c))).size;
  const n = REWORDED.length;
  console.log(
    `recall, ${Object.keys(LESSONS).length} lessons + ${filler} others: right lesson matched ${matched}/${n}, matched or in the index ${either}/${n}; other matches ${other} over ${n} tickets, ${onControls} over ${CONTROLS.length} controls\n  not matched: ${missed.join(' | ')}`,
  );
  return { matched, either, other, onControls };
}

describe('recall on reworded tickets', () => {
  // Whether the reader then picks the right line from the index is not measured here: that takes an agent.
  it('a small store: matching finds some, the index holds the rest', async () => {
    const m = await measure(0); // measured: 6 matched, 28 of 28 with the index, 9 other matches, 5 on controls
    expect(m.matched).toBeGreaterThanOrEqual(5);
    expect(m.either).toBe(REWORDED.length);
    expect(m.other).toBeLessThanOrEqual(12);
    expect(m.onControls).toBeLessThanOrEqual(7);
  });
  it('a store with more lessons than the index can list', async () => {
    const m = await measure(80); // measured: 6 matched, 10 of 28 with the index: older lessons fall off its end unless a word is shared
    expect(m.matched).toBeGreaterThanOrEqual(5);
    expect(m.either).toBeGreaterThanOrEqual(9);
    expect(m.other).toBeLessThanOrEqual(20);
  });
});
