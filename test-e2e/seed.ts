// Seeds a throwaway Dragonfly with project YT and realistic Yall Talk bugs. Needs E2E_URL and E2E_TOKEN (an admin token).
const URL_ = process.env.E2E_URL ?? 'http://127.0.0.1:18095';

async function call(token: string, method: string, path: string, body?: unknown, ok = true) {
  const res = await fetch(URL_ + '/api/v1' + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json: any = await res.json();
  if (ok && !res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

export default async function seed() {
  const admin = process.env.E2E_TOKEN;
  if (!admin) throw new Error('E2E_TOKEN is not set');
  const a = (m: string, p: string, b?: unknown) => call(admin, m, p, b);
  const existing = await a('GET', '/projects');
  if (existing.projects.some((p: any) => p.key === 'YT')) {
    await exportTokens(a); // already seeded (KEEP=1 rerun): fresh tokens for the chat tests
    return;
  }

  await a('POST', '/projects', { key: 'YT', name: 'Yall Talk', description: 'Offline-first mesh messaging and calls for Android and iOS.' });
  await a('POST', '/projects', { key: 'WEB', name: 'Galland site', description: 'Marketing site.' });
  for (const c of ['Bluetooth', 'Calls', 'Messaging', 'Settings']) await a('POST', '/projects/YT/categories', { name: c });
  for (const v of ['0.3.0', '0.4.0', '0.5.0']) await a('POST', '/projects/YT/versions', { name: v });
  await a('POST', '/users', { username: 'claude-code', kind: 'agent', display_name: 'Claude Code' });
  await a('POST', '/users', { username: 'sam', kind: 'human', display_name: 'Sam Lee' });
  await a('PUT', '/projects/YT/members', { username: 'claude-code', role: 'developer' });
  await a('PUT', '/projects/YT/members', { username: 'sam', role: 'developer' });
  await a('POST', '/users', { username: 'vera', kind: 'human', display_name: 'Vera Viewer' });
  await a('PUT', '/projects/YT/members', { username: 'vera', role: 'viewer' });
  await exportTokens(a);
  const agent = process.env.E2E_AGENT_TOKEN!;
  const ag = (m: string, p: string, b?: unknown) => call(agent, m, p, b);

  const stack = [
    'java.lang.NullPointerException: Attempt to invoke virtual method on a null object reference',
    '    at com.yall.mesh.ble.GattSession.write(GattSession.kt:212)',
    '    at com.yall.mesh.Router.send(Router.kt:120)',
    '    at com.yall.ui.chat.ChatViewModel.onSend(ChatViewModel.kt:88)',
  ].join('\n');
  // YT-1: Android crash reported by the agent from a crash log; a second report deduplicates into an occurrence.
  await ag('POST', '/issues', {
    project: 'YT', summary: 'Android: crash when a BLE peer disconnects mid-send', severity: 'crash', priority: 'urgent', reproducibility: 'sometimes',
    category: 'Bluetooth', target_version: '0.4.0', tags: ['android', 'ble', 'crash'],
    description: 'The app closes when the other phone walks out of range while a message is still being written to the GATT characteristic.',
    steps: '1. Pair two phones over BLE\n2. Start sending a long message\n3. Turn off Bluetooth on the receiving phone', expected: 'The message is queued and retried.', actual: 'App crashes with a NullPointerException.',
    environment: { platform: 'android', os: '16', app_version: '0.3.1', device: 'Pixel 8' },
    error: { type: 'NullPointerException', message: 'GattSession.write on null characteristic', stack },
  });
  await ag('POST', '/issues', {
    project: 'YT', summary: 'Android: crash when a BLE peer disconnects mid-send', severity: 'crash', error: { type: 'NullPointerException', stack },
    environment: { platform: 'android', os: '15', app_version: '0.3.1', device: 'Nothing Phone (2a)' }, actual: 'Same crash from a field report.',
  });
  // YT-2: iOS call drop, claimed by the agent.
  await a('POST', '/issues', {
    project: 'YT', summary: 'iOS: call drops after 30 seconds when the app is backgrounded', severity: 'major', priority: 'high', reproducibility: 'always',
    category: 'Calls', target_version: '0.4.0', tags: ['ios', 'calls'],
    description: 'Audio calls end about 30 seconds after locking the phone. CallKit shows the call as ended.',
    steps: '1. Start a call\n2. Lock the phone\n3. Wait 30 seconds', expected: 'Call continues in the background.', actual: 'Call ends.',
    environment: { platform: 'ios', os: '19.1', app_version: '0.3.1', device: 'iPhone 16' },
  });
  await ag('POST', '/issues/YT-2/claim', { ttl_seconds: 1800 });
  await ag('POST', '/issues/YT-2/notes', { kind: 'analysis', body: 'The audio session is deactivated when the app suspends: the background mode "voip" is missing from Info.plist, so iOS kills the socket after 30 s.' });
  await ag('POST', '/issues/YT-2/notes', {
    kind: 'handoff',
    body: '**Fix plan** for the next agent:\n\n1. Add `voip` to `UIBackgroundModes`\n2. Keep the audio session active while a call is up\n\n```xml\n<key>UIBackgroundModes</key>\n<array><string>voip</string></array>\n```\n\nSee [Apple: background execution modes](https://developer.apple.com/documentation/xcode/configuring-background-execution-modes).',
  });
  // YT-3..YT-8
  await a('POST', '/issues', {
    project: 'YT', summary: 'Android: BLE scan stalls after toggling airplane mode', severity: 'major', priority: 'normal', category: 'Bluetooth',
    tags: ['android', 'ble'], target_version: '0.5.0', environment: { platform: 'android', os: '16', device: 'Pixel 8' },
    description: 'After airplane mode on/off, no peers are discovered until the app is force-stopped.',
  });
  await a('POST', '/issues', {
    project: 'YT', summary: 'iOS: delivery receipts arrive out of order in group chats', severity: 'minor', priority: 'normal', category: 'Messaging', tags: ['ios'],
    target_version: '0.4.0', handler: 'sam',
  });
  await a('POST', '/issues', { project: 'YT', summary: 'Settings: "Recieve" is misspelt on the notifications screen', severity: 'text', priority: 'low', category: 'Settings' });
  await a('POST', '/issues', { project: 'YT', summary: 'Group call echo on speakerphone', severity: 'major', priority: 'high', category: 'Calls', target_version: '0.3.0', tags: ['calls'] });
  await a('POST', '/issues/YT-6/transition', { status: 'resolved', resolution: 'fixed', fixed_version: '0.3.0', commit_sha: 'a1b2c3d4', note: 'Enabled acoustic echo cancellation for the speaker route.' });
  await a('PATCH', '/projects/YT/versions/0.3.0', { released: true });
  await a('POST', '/issues', { project: 'YT', summary: 'Android: notification sound plays twice', severity: 'minor', priority: 'low', tags: ['android'] });
  await a('POST', '/issues/YT-7/transition', { status: 'closed', resolution: 'not_a_bug', note: 'Two devices on the same account.' });
  await a('POST', '/issues', { project: 'YT', summary: 'Chat bubbles: raise contrast of timestamps in dark mode', severity: 'tweak', priority: 'low', category: 'Messaging', tags: ['ui'] });
  await a('POST', '/issues/YT-8/transition', { status: 'acknowledged' });
  await a('POST', '/issues/YT-3/transition', { status: 'confirmed' });
  await a('POST', '/issues/YT-1/notes', { body: 'Likely the characteristic reference is cleared by onConnectionStateChange on the binder thread.', visibility: 'private', kind: 'analysis' });

  // Tests and documentation. YT-2: the agent's e2e test failed before the fix and passes after it, plus a unit test.
  const e2e = {
    name: 'call survives 60 s with the phone locked', kind: 'e2e', location: 'ios/YallTalkUITests/CallBackgroundTests.swift:testCallSurvivesLock',
    command: 'xcodebuild test -scheme YallTalk -destination "platform=iOS Simulator,name=iPhone 16" -only-testing:YallTalkUITests/CallBackgroundTests',
  };
  await ag('POST', '/issues/YT-2/tests', {
    ...e2e, result: 'fail', commit_sha: '9f8e7d6c', environment: { platform: 'ios-simulator', os: '19.1', xcode: '17.2' },
    output: [
      'Test Suite CallBackgroundTests started',
      "CallBackgroundTests.testCallSurvivesLock: XCTAssertEqual failed: (\"ended\") is not equal to (\"active\") - call state after 60 s locked; CXCallObserver reported hasEnded=true at 31.2 s, AVAudioSession interruption type=began reason=appWasSuspended, socket closed by peer",
      '** TEST FAILED **',
    ].join('\n'),
  });
  await ag('POST', '/issues/YT-2/tests', { ...e2e, result: 'pass', commit_sha: '4c3b2a19', environment: 'iOS 19.1 simulator, Xcode 17.2', output: 'Test Suite CallBackgroundTests passed\n** TEST SUCCEEDED **' });
  await ag('POST', '/issues/YT-2/tests', { name: 'Info.plist declares the voip background mode', kind: 'unit', location: 'ios/YallTalkTests/InfoPlistTests.swift', result: 'pass', commit_sha: '4c3b2a19' });
  await ag('POST', '/issues/YT-2/docs', { title: 'Calls in the background', url: 'https://example.com/yalltalk/docs/calls#background', kind: 'user', note: 'Explains that calls continue with the phone locked.' });
  await ag('POST', '/issues/YT-2/docs', { title: 'Changelog 0.4.0', path: 'ios/YallTalk/Resources/CHANGELOG.md#0.4.0-calls-keep-running-in-the-background', kind: 'changelog' });
  // YT-3: a failing test; YT-6 (resolved): verified by a manual check.
  await a('POST', '/issues/YT-3/tests', { name: 'scan resumes after airplane mode', kind: 'integration', result: 'fail', commit_sha: 'aa11bb22' });
  await a('POST', '/issues/YT-6/tests', { name: 'no echo on speakerphone in a 3-way call', kind: 'manual', result: 'pass', commit_sha: 'a1b2c3d4', environment: 'Pixel 8 + iPhone 16' });

  await seedChat(admin);
}

/** Tokens for the other users, passed to the tests through the environment (workers inherit it). */
async function exportTokens(a: (m: string, p: string, b?: unknown) => Promise<any>) {
  const mint = async (username: string) => (await a('POST', '/tokens', { username, name: `e2e-${username}-${Date.now()}`, scopes: ['read', 'write'] })).token as string;
  process.env.E2E_AGENT_TOKEN = await mint('claude-code');
  process.env.E2E_SAM_TOKEN = await mint('sam');
  process.env.E2E_VIEWER_TOKEN = await mint('vera');
}

/** Chat: a few conversations in #general and #yt, a thread, a mention of the admin (tester), and a long #history. */
async function seedChat(admin: string) {
  const sam = (m: string, p: string, b?: unknown) => call(process.env.E2E_SAM_TOKEN!, m, p, b);
  const ag = (m: string, p: string, b?: unknown) => call(process.env.E2E_AGENT_TOKEN!, m, p, b);
  const me = (m: string, p: string, b?: unknown) => call(admin, m, p, b);
  await me('GET', '/chat/channels'); // joins #general
  await sam('POST', '/chat/channels/general/messages', { body: 'Morning all! The release train for **0.4.0** leaves on Friday.' });
  await ag('POST', '/chat/channels/general/messages', {
    body: "I've picked up YT-2. The fix adds the `voip` background mode:\n\n```xml\n<key>UIBackgroundModes</key>\n<array><string>voip</string></array>\n```",
  });
  await me('POST', '/chat/channels/general/messages', { body: 'Nice. I will test it on the iPhone tonight.' });
  await sam('POST', '/chat/channels/general/messages', { body: '@tester can you review YT-1 when you get a chance? It still crashes in field reports.' });

  const root = await ag('POST', '/chat/channels/yt/messages', { body: 'Crash reports for YT-1 dropped to zero after the GattSession guard landed. Shall I resolve it?' });
  await sam('POST', '/chat/channels/yt/messages', { body: 'Let it run another day of field reports first.', parent_id: root.id });
  await me('POST', '/chat/channels/yt/messages', { body: 'Agreed. Resolve tomorrow if it stays quiet.', parent_id: root.id });
  await me('PUT', `/chat/messages/${root.id}/reactions`, { emoji: '👍', on: true });
  await sam('PUT', `/chat/messages/${root.id}/reactions`, { emoji: '👍', on: true });
  await sam('POST', '/chat/channels/yt/messages', { body: 'YT-4 looks like the same ordering bug as last release. Any ideas?' });

  await me('POST', '/chat/channels', { slug: 'history', name: 'history', topic: 'A long channel for scrolling back' });
  await sam('POST', '/chat/channels/history/join');
  for (let i = 1; i <= 75; i++) await (i % 3 ? sam : me)('POST', '/chat/channels/history/messages', { body: `History message ${i}` });
}
