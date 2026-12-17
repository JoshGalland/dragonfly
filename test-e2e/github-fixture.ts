// A stand-in for the GitHub REST API for the Factory e2e tests: fixed answers for repository acme/app, so the browser
// tests never touch the network. The test server reaches it through DRAGONFLY_GITHUB_API (see run.sh).
import { createServer, type Server } from 'node:http';

export const SHA = { shipped: 'aaaaaaa1', merged: 'bbbbbbb2', inPr: 'ccccccc3', local: 'ddddddd4', pushed: 'eeeeeee5', squash: 'fffffff6' };

const pr = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n, title: `Fix ${n}`, html_url: `https://github.com/acme/app/pull/${n}`, state: 'open', draft: false, merged_at: null, merge_commit_sha: null,
  head: { sha: `${n}`.padStart(7, '1'), ref: `fix-${n}` }, ...extra,
});
const cmp = (status: string) => ({ status });

export const ROUTES: Record<string, unknown> = {
  '/repos/acme/app': { default_branch: 'main', private: false, html_url: 'https://github.com/acme/app' },
  '/repos/acme/app/releases/latest': { tag_name: 'v2.4.0', name: 'v2.4.0', html_url: 'https://github.com/acme/app/releases/tag/v2.4.0', published_at: '2026-12-10T00:00:00Z' },
  [`/repos/acme/app/compare/main...${SHA.shipped}?per_page=1`]: cmp('behind'),
  [`/repos/acme/app/compare/v2.4.0...${SHA.shipped}?per_page=1`]: cmp('behind'),
  [`/repos/acme/app/compare/main...${SHA.merged}?per_page=1`]: cmp('identical'),
  [`/repos/acme/app/compare/v2.4.0...${SHA.merged}?per_page=1`]: cmp('ahead'),
  [`/repos/acme/app/compare/main...${SHA.inPr}?per_page=1`]: cmp('ahead'),
  [`/repos/acme/app/commits/${SHA.inPr}/pulls`]: [pr(42, { title: 'Keep the audio session alive', head: { sha: SHA.inPr, ref: 'fix/voip-background' } })],
  [`/repos/acme/app/commits/${SHA.inPr}/check-runs?per_page=100`]: { check_runs: [{ status: 'completed', conclusion: 'success' }] },
  [`/repos/acme/app/commits/${SHA.inPr}/status`]: { state: 'pending', total_count: 0 },
  '/repos/acme/app/pulls/42/reviews?per_page=100': [{ user: { login: 'sam' }, state: 'APPROVED' }],
  [`/repos/acme/app/compare/main...${SHA.pushed}?per_page=1`]: cmp('diverged'),
  [`/repos/acme/app/commits/${SHA.pushed}/pulls`]: [],
  [`/repos/acme/app/compare/main...${SHA.squash}?per_page=1`]: cmp('ahead'),
  [`/repos/acme/app/commits/${SHA.squash}/pulls`]: [pr(39, { state: 'closed', merged_at: '2026-12-09T00:00:00Z', merge_commit_sha: '9999999', head: { sha: SHA.squash, ref: 'fix-39' } })],
  '/repos/acme/app/compare/v2.4.0...9999999?per_page=1': cmp('behind'),
  '/repos/acme/app/pulls?head=acme%3Afeature%2Fscan-retry&state=all&per_page=5': [pr(44, { draft: true, title: 'Retry BLE scan', head: { sha: '1111144', ref: 'feature/scan-retry' } })],
  '/repos/acme/app/commits/1111144/check-runs?per_page=100': { check_runs: [{ status: 'in_progress', conclusion: null }] },
  '/repos/acme/app/commits/1111144/status': { state: 'pending', total_count: 0 },
};

export function startGitHubFixture(port: number, host = '0.0.0.0'): Promise<Server> {
  const server = createServer((req, res) => {
    const body = ROUTES[req.url ?? ''];
    res.writeHead(body === undefined ? 404 : 200, {
      'content-type': 'application/json',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4990',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
    });
    res.end(JSON.stringify(body ?? { message: 'Not Found' }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

// Run directly (node --experimental-strip-types test-e2e/github-fixture.ts 18097) for a manual check.
if (process.argv[1]?.endsWith('github-fixture.ts')) void startGitHubFixture(Number(process.argv[2] ?? 18097)).then(() => console.log('GitHub fixture up'));
