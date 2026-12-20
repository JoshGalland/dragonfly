// Seeds project FAC for the Factory view: a queue, agent loops in every phase, review work, fixes at every GitHub
// stage (answered by github-fixture.ts) and a regression; and project FOFF with no GitHub repository (offline states).
// Idempotent: does nothing when FAC exists. Uses only the public API with an admin token.
import { SHA } from './github-fixture.ts';

type Call = (method: string, path: string, body?: unknown) => Promise<any>;

export function caller(base: string, token: string): Call {
  return async (method, path, body) => {
    const res = await fetch(base + '/api/v1' + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
}

export async function seedFactory(base: string, adminToken: string) {
  const a = caller(base, adminToken);
  const existing = await a('GET', '/projects');
  if (existing.projects.some((p: any) => p.key === 'FAC')) return;
  const users = (await a('GET', '/users')).users.map((u: any) => u.username);
  for (const [u, kind] of [['codex', 'agent'], ['gemini', 'agent'], ['claude-code', 'agent'], ['sam', 'human']] as const)
    if (!users.includes(u)) await a('POST', '/users', { username: u, kind });
  const token = async (u: string) => caller(base, (await a('POST', '/tokens', { username: u, name: `factory-${u}-${Date.now()}`, scopes: ['read', 'write'] })).token);

  await a('POST', '/projects', { key: 'FAC', name: 'Atlas app', description: 'Factory view demo.' });
  await a('POST', '/projects', { key: 'FOFF', name: 'Offline demo', description: 'A project without GitHub.' });
  for (const p of ['FAC', 'FOFF']) {
    for (const u of ['codex', 'gemini', 'claude-code']) await a('PUT', `/projects/${p}/members`, { username: u, role: 'developer' });
    await a('PUT', `/projects/${p}/members`, { username: 'sam', role: 'manager' });
  }
  for (const v of ['2.4.0', '2.5.0']) await a('POST', '/projects/FAC/versions', { name: v });
  await a('PATCH', '/projects/FAC/versions/2.4.0', { released: true });
  await a('PATCH', '/projects/FAC', {
    github_repo: 'acme/app',
    wip_limits: { assigned: 4, review: 2 },
    working_agreement: { instructions: 'Small pull requests. Record a test for every fix.', definition_of_done: '- [ ] test recorded\n- [ ] reviewed' },
  });

  const codex = await token('codex');
  const gemini = await token('gemini');
  const claude = await token('claude-code');
  const sam = await token('sam');
  const report = (p: string, summary: string, extra: Record<string, unknown> = {}) => a('POST', '/issues', { project: p, summary, ...extra }).then((r) => r.issue.key as string);

  // The queue.
  const queue: [string, string, string, string?][] = [
    ['Crash when the camera permission is revoked mid-scan', 'crash', 'urgent', '- [ ] no crash\n- [ ] prompt again'],
    ['Offline sync drops edits made in airplane mode', 'major', 'high', '- [ ] edits survive'],
    ['Dark mode for the settings screen', 'feature', 'normal', '- [ ] follows the system'],
    ['Export a project as CSV', 'feature', 'normal'],
    ['Typo on the onboarding screen', 'text', 'low', '- [ ] fixed'],
    ['Map pins flicker while zooming', 'minor', 'normal'],
    ['Push notifications arrive twice on Android', 'major', 'high'],
    ['Search ignores accents', 'minor', 'normal', '- [ ] café finds cafe'],
    ['Share sheet shows the wrong icon', 'trivial', 'low'],
    ['Widget for today’s tasks', 'feature', 'normal'],
    ['Login loop after token expiry', 'block', 'immediate'],
    ['Slow cold start on older phones', 'tweak', 'normal'],
    ['Calendar view for due dates', 'feature', 'low'],
    ['Attachments over 20 MB fail silently', 'major', 'normal'],
  ];
  const q: string[] = [];
  for (const [summary, severity, priority, ac] of queue) q.push(await report('FAC', summary, { severity, priority, ...(ac ? { acceptance_criteria: ac } : {}) }));
  await a('POST', `/issues/${q[5]}/transition`, { status: 'feedback' });
  await a('POST', `/issues/${q[1]}/links`, { type: 'blocks', target: q[7] });

  // Loops: context, act, verify, review.
  const ctx = await report('FAC', 'Pull to refresh does nothing on tablets', { severity: 'minor', acceptance_criteria: '- [ ] refreshes' });
  await codex('POST', `/issues/${ctx}/claim`, {});
  const act = await report('FAC', 'Timezone shifts due dates by a day', { severity: 'major', priority: 'high', acceptance_criteria: '- [ ] dates stay put' });
  await claude('POST', `/issues/${act}/claim`, {});
  await claude('POST', `/issues/${act}/notes`, { kind: 'analysis', body: 'Dates are parsed as UTC midnight and shown in local time.' });
  const ver = await report('FAC', 'Retry failed uploads with backoff', { severity: 'feature', acceptance_criteria: '- [ ] retries 3 times' });
  await gemini('POST', `/issues/${ver}/claim`, {});
  await gemini('POST', `/issues/${ver}/notes`, { kind: 'fix', body: 'Exponential backoff in the upload queue.' });
  await gemini('PATCH', `/issues/${ver}`, { branch: 'feature/upload-retry' });
  await gemini('POST', `/issues/${ver}/tests`, { name: 'retries three times', result: 'pass' });
  const rev = await report('FAC', 'Keyboard covers the comment box', { severity: 'minor' });
  await claude('POST', `/issues/${rev}/claim`, {});
  await claude('POST', `/issues/${rev}/review`, { note: 'Insets fixed; tested on iPhone SE and Pixel 8.' });
  await sam('POST', `/issues/${rev}/claim`, {});
  const rev2 = await report('FAC', 'Badge count stays after reading', { severity: 'minor' });
  await codex('POST', `/issues/${rev2}/claim`, {});
  await codex('POST', `/issues/${rev2}/notes`, { kind: 'fix', body: 'Clear the badge on read.' });
  await codex('POST', `/issues/${rev2}/review`, { note: 'Badge cleared on read receipt.' });

  // Fixes at every stage.
  const fixed = async (summary: string, f: { commit_sha?: string; branch?: string; fixed_version?: string }) => {
    const k = await report('FAC', summary, { severity: 'major' });
    if (f.branch) await a('PATCH', `/issues/${k}`, { branch: f.branch });
    await claude('POST', `/issues/${k}/notes`, { kind: 'fix', body: `Fixed: ${summary.toLowerCase()}.` });
    await a('POST', `/issues/${k}/transition`, { status: 'resolved', ...(f.commit_sha ? { commit_sha: f.commit_sha } : {}), ...(f.fixed_version ? { fixed_version: f.fixed_version } : {}) });
  };
  await fixed('Avatar upload rotates photos', { commit_sha: SHA.shipped });
  await fixed('Settings lose focus on save', { commit_sha: SHA.squash });
  await fixed('Empty state shows a spinner forever', { commit_sha: SHA.merged });
  await fixed('Calls drop after 30 s in the background', { commit_sha: SHA.inPr });
  await fixed('BLE scan stalls after airplane mode', { branch: 'feature/scan-retry' });
  await fixed('Wrong plural on the inbox badge', { commit_sha: SHA.local });
  await fixed('Draft lost when switching tabs', { commit_sha: SHA.pushed });
  await fixed('Old release notes link 404s', { fixed_version: '2.4.0' });
  await fixed('Splash screen too long', {});

  // Self-healing: a fixed crash seen again reopens as a regression; repeat reports count as occurrences.
  const fp = await report('FAC', 'NullPointerException in SyncWorker.run', { severity: 'crash', fingerprint: 'sync-npe' });
  await a('POST', `/issues/${fp}/transition`, { status: 'resolved', commit_sha: SHA.shipped });
  await report('FAC', 'NullPointerException in SyncWorker.run', { severity: 'crash', fingerprint: 'sync-npe' });
  await report('FAC', 'NullPointerException in SyncWorker.run', { severity: 'crash', fingerprint: 'sync-npe' });

  // Quality gates (0.12.0): release-tagged and Migration issues need a person's sign-off; the Definition of Done also
  // asks for a commit. Set last, so the fixes above resolve as before.
  await a('POST', '/projects/FAC/categories', { name: 'Migration' });
  await a('PATCH', '/projects/FAC', { signoff: { tags: ['release'], categories: ['Migration'] }, done: { rules: { commit_recorded: true } } });
  await a('PATCH', `/issues/${rev2}`, { tags: ['release'] });
  await codex('POST', `/issues/${rev2}/signoff`, { note: 'Ships in 2.5.0; check the badge on both platforms.' });
  await a('PATCH', `/issues/${q[1]}`, { category: 'Migration' });
  await gemini('POST', `/issues/${q[1]}/signoff`, { note: 'Adds a column to the local store.' });
  for (const [k, who, verdict, note] of [
    [q[4], claude, 'approve', 'Copy checked.'],
    [q[13], codex, 'decline', 'Show the size limit in the UI first.'],
  ] as const) {
    await a('PATCH', `/issues/${k}`, { tags: ['release'] });
    await who('POST', `/issues/${k}/signoff`, {});
    await sam('POST', `/issues/${k}/signoff/decide`, { verdict, note });
  }

  // Communication (DF-41): a ticket thread with replies, a channel message, a direct message, an answered ask and an
  // open one, and a claim released without a handoff note. Low-urgency tickets, so the queue's first 12 don't change.
  const talk = await report('FAC', 'Onboarding copy reads stiffly', { severity: 'text', priority: 'low' });
  const thread = (await codex('POST', `/issues/${talk}/thread`)).thread;
  await codex('POST', `/chat/channels/${thread.channel.slug}/messages`, { body: 'Rewording the three onboarding cards; @claude-code can you check the tone?', parent_id: thread.root.id });
  await claude('POST', `/chat/channels/${thread.channel.slug}/messages`, { body: '@codex reads well, ship it.', parent_id: thread.root.id });
  await sam('POST', `/chat/channels/${thread.channel.slug}/messages`, { body: 'Release 2.5.0 freezes on Friday.' });
  const dm = await codex('POST', '/chat/dms', { usernames: ['gemini'] });
  await codex('POST', `/chat/channels/${dm.slug}/messages`, { body: 'Are you touching the upload queue? I need it for a test.' });
  const asked = (await codex('POST', `/issues/${talk}/asks`, { to: 'sam', kind: 'decision', question: 'Friendly or formal tone?', options: ['Friendly', 'Formal'], recommended: 'Friendly' })).ask;
  await sam('POST', `/asks/${asked.id}/answer`, { choice: 'Friendly' });
  const pending = await report('FAC', 'Pick an analytics provider', { severity: 'feature', priority: 'low' });
  await gemini('POST', `/issues/${pending}/asks`, { to: 'sam', kind: 'account', question: 'Can you create the analytics account?' });
  const dropped = await report('FAC', 'Tooltip flickers on hover', { severity: 'trivial', priority: 'low' });
  await gemini('POST', `/issues/${dropped}/claim`, {});
  await gemini('POST', `/issues/${dropped}/release`, {});

  // FOFF: some work, no GitHub.
  const o1 = await report('FOFF', 'Offline project issue', { severity: 'minor' });
  await codex('POST', `/issues/${o1}/claim`, {});
  await report('FOFF', 'Another queued issue', { severity: 'feature' });
  const o2 = await report('FOFF', 'Fixed without GitHub', { severity: 'major' });
  await a('POST', `/issues/${o2}/transition`, { status: 'resolved', commit_sha: SHA.merged });
}

// node --experimental-strip-types test-e2e/factory-seed.ts http://127.0.0.1:18131 <admin token>
if (process.argv[1]?.endsWith('factory-seed.ts')) void seedFactory(process.argv[2]!, process.argv[3]!).then(() => console.log('seeded'));
