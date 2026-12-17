import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setup } from './helpers.js';
import { mcpHints } from '../src/mcp.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => close?.());

describe('MCP over HTTP', () => {
  it('lists tools and runs the report → claim → resolve loop', async () => {
    const { app, admin } = await setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${admin}` } } }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['search_issues', 'report_issue', 'update_issue', 'next_issue', 'claim_issue', 'transition_issue']));
    expect(tools.some((t) => /delete/.test(t))).toBe(false);

    const parse = (r: any) => JSON.parse(r.content[0].text);
    const listed = (await client.listTools()).tools;
    const props = (n: string) => Object.keys((listed.find((t) => t.name === n)!.inputSchema as any).properties);
    expect(props('next_issue')).toEqual(expect.arrayContaining(['tag', 'exclude_tags', 'include_feedback', 'include_blocked']));
    expect(props('search_issues')).toEqual(expect.arrayContaining(['exclude_tags', 'blocked']));
    const rep = parse(await client.callTool({ name: 'report_issue', arguments: { project: 'YT', summary: 'Call drops after 30s', severity: 'major', idempotency_key: 'm1' } }));
    expect(rep.issue.key).toBe('YT-1');
    const next = parse(await client.callTool({ name: 'next_issue', arguments: { project: 'YT' } }));
    expect(next.issue.claim.holder).toBe('josh');
    const bad = await client.callTool({ name: 'transition_issue', arguments: { issue: 'YT-1', status: 'nonsense' } });
    expect(bad.isError).toBe(true);
    const done = parse(await client.callTool({ name: 'transition_issue', arguments: { issue: 'YT-1', status: 'resolved', note: 'Fixed keepalive' } }));
    expect(done.status).toBe('resolved');
    const found = parse(await client.callTool({ name: 'search_issues', arguments: { open: false } }));
    expect(found.total).toBe(1);
    const excluded = parse(await client.callTool({ name: 'search_issues', arguments: { exclude_tags: ['nope', 'other'] } }));
    expect(excluded.total).toBe(1);
    // Hints name MCP tools, not REST routes.
    const missing = await client.callTool({ name: 'get_project', arguments: { project: 'NOPE' } });
    expect(missing.isError).toBe(true);
    expect(parse(missing).error.hint).toBe('List your projects with the list_projects tool.');
    await client.close();
  });

  it('records tests and docs through record_test, list_tests, retire_test and add_doc', async () => {
    const { app, admin } = await setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${admin}` } } }),
    );
    const listed = (await client.listTools()).tools;
    const byName = Object.fromEntries(listed.map((t) => [t.name, t]));
    for (const name of ['record_test', 'retire_test', 'add_doc']) expect(byName[name]?.annotations?.readOnlyHint).toBe(false);
    expect(byName.list_tests?.annotations?.readOnlyHint).toBe(true);
    expect(client.getInstructions()).toMatch(/record_test/);

    const parse = (r: any) => JSON.parse(r.content[0].text);
    await client.callTool({ name: 'report_issue', arguments: { project: 'YT', summary: 'Call drops after 30s' } });
    // Resolving without a test warns, and the hint names the tool.
    await client.callTool({ name: 'report_issue', arguments: { project: 'YT', summary: 'Another one' } });
    const warned = parse(await client.callTool({ name: 'transition_issue', arguments: { issue: 'YT-2', status: 'resolved' } }));
    expect(warned.warnings[0].hint).toBe('Record the test that proves the fix with the record_test tool (name, result, commit_sha).');

    const rec = parse(
      await client.callTool({
        name: 'record_test',
        arguments: { issue: 'YT-1', name: 'keepalive', result: 'pass', kind: 'e2e', commit_sha: 'abc1234', output: 'ok', idempotency_key: 'k1' },
      }),
    );
    expect(rec).toMatchObject({ new_test: true, test: { name: 'keepalive', kind: 'e2e' }, verification: { state: 'verified' } });
    const again = parse(
      await client.callTool({
        name: 'record_test',
        arguments: { issue: 'YT-1', name: 'keepalive', result: 'pass', kind: 'e2e', commit_sha: 'abc1234', output: 'ok', idempotency_key: 'k1' },
      }),
    );
    expect(again.idempotent_replay).toBe(true);
    const reused = await client.callTool({ name: 'record_test', arguments: { issue: 'YT-1', name: 'keepalive', result: 'fail', idempotency_key: 'k1' } });
    expect(reused.isError).toBe(true);
    expect(parse(reused).error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const history = parse(await client.callTool({ name: 'list_tests', arguments: { issue: 'YT-1' } }));
    expect(history.tests[0].runs).toHaveLength(1);
    const retired = parse(await client.callTool({ name: 'retire_test', arguments: { issue: 'YT-1', name: 'keepalive', reason: 'replaced' } }));
    expect(retired.verification.state).toBe('untested');
    const doc = parse(await client.callTool({ name: 'add_doc', arguments: { issue: 'YT-1', title: 'Calls', path: 'docs/calls.md', kind: 'user' } }));
    expect(doc.doc).toMatchObject({ title: 'Calls', path: 'docs/calls.md', kind: 'user' });
    const bad = await client.callTool({ name: 'add_doc', arguments: { issue: 'YT-1', title: 'No link' } });
    expect(bad.isError).toBe(true);
    const issue = parse(await client.callTool({ name: 'get_issue', arguments: { issue: 'YT-1' } }));
    expect(issue.docs).toHaveLength(1);
    expect(issue.tests[0].retired.reason).toBe('replaced');
    await client.close();
  });

  it('rewrites REST routes in error hints to tool names', () => {
    const err = (hint: string) => ({ error: { code: 'X', message: 'm', hint } });
    expect(mcpHints(err('Pick another issue (POST /api/v1/issues/next) or wait.')).error.hint).toBe('Pick another issue (the next_issue tool) or wait.');
    expect(mcpHints(err('List users with GET /api/v1/users.')).error.hint).toBe('List users with GET /api/v1/users.');
    expect(mcpHints(err('See GET /api/v1/projects/YT/roadmap')).error.hint).toBe('See GET /api/v1/projects/YT/roadmap');
    expect(mcpHints({ ok: true })).toEqual({ ok: true });
    expect(mcpHints({ warnings: [{ code: 'NO_TEST_RUN', hint: 'Use POST /api/v1/issues/YT-1/tests now.' }] }).warnings[0].hint).toBe('Use the record_test tool now.');
    expect(mcpHints(err('See POST /api/v1/issues/YT-1/tests/retire')).error.hint).toBe('See POST /api/v1/issues/YT-1/tests/retire');
  });

  it('rejects MCP without a token', async () => {
    const { app } = await setup();
    const r = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(r.statusCode).toBe(401);
  });
});
