import { afterEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setup } from './helpers.js';
import { FileStore, sniff } from '../src/filestore.js';
import { sweepAttachments } from '../src/http.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const png = (w = 64, h = 48, color = '#3366cc') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();

/** Files stored on disk (not counting the temp folder). */
function storedFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name !== 'tmp') walk(join(d, e.name));
      } else out.push(join(d, e.name));
    }
  };
  walk(dir);
  return out;
}

async function world(opts: Parameters<typeof setup>[0] = {}) {
  const env = await setup(opts);
  const { app, svc } = env;
  /** A user with a token and (optionally) a role on YT. */
  const user = (username: string, role?: string) => {
    svc.createUser(null, { username, kind: 'agent' });
    if (role) svc.setRole(username, 'YT', role as any);
    return svc.createToken(null, { username, name: 't', scopes: ['read', 'write'] }).token;
  };
  const upload = (token: string | undefined, body: Buffer, filename: string, type = 'application/octet-stream') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/attachments?filename=${encodeURIComponent(filename)}`,
      payload: body,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': type },
    });
  const call = async (token: string | undefined, method: string, url: string, body?: unknown) => {
    const res = await app.inject({ method: method as any, url: '/api/v1' + url, payload: body as any, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.statusCode, body: res.json() as any };
  };
  const get = (url: string, token?: string) => app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { ...env, user, upload, call, get };
}

describe('attachments: upload, sniffing and images', () => {
  it('uploads a photo: sniffed type, size, thumbnail; identical content is stored once', async () => {
    const { admin, upload, filesDir, db } = await world();
    const img = await png(800, 600);
    const r = await upload(admin, img, 'screen.png', 'image/png');
    expect(r.statusCode).toBe(201);
    const a = r.json();
    expect(a).toMatchObject({ filename: 'screen.png', kind: 'image', mime: 'image/png', width: 800, height: 600, attached_to: null });
    expect(a.id).toMatch(/^att_[A-Za-z0-9_-]{20,}$/);
    expect(a.url).toMatch(new RegExp(`^/files/${a.id}/full\\?exp=\\d+&sig=`));
    expect(a.thumb_url).toMatch(/\/thumb\?/);
    const first = storedFiles(filesDir).length;
    expect(first).toBe(2); // the image and its thumbnail
    const again = (await upload(admin, img, 'copy.png')).json();
    expect(again.id).not.toBe(a.id);
    expect(storedFiles(filesDir).length).toBe(2);
    const shas = db.prepare('SELECT DISTINCT sha256 FROM attachments').all();
    expect(shas).toHaveLength(1);
    expect(readdirSync(join(filesDir, 'tmp'))).toEqual([]);
  });

  it('trusts the bytes, not the name or Content-Type: a PNG named .txt is an image, SVG and HTML are downloads', async () => {
    const { admin, upload } = await world();
    const disguised = (await upload(admin, await png(), 'notes.txt', 'text/plain')).json();
    expect(disguised).toMatchObject({ kind: 'image', mime: 'image/png', filename: 'notes.txt' });
    const svg = (await upload(admin, Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'logo.svg', 'image/svg+xml')).json();
    expect(svg).toMatchObject({ kind: 'file', mime: 'image/svg+xml', thumb_url: null });
    const html = (await upload(admin, Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>'), 'page.png', 'image/png')).json();
    expect(html).toMatchObject({ kind: 'file', mime: 'text/html' });
    const log = (await upload(admin, Buffer.from('2026-12-17 ERROR something broke\n'), 'app.log', 'text/plain')).json();
    expect(log).toMatchObject({ kind: 'text', mime: 'text/plain' });
    const bin = (await upload(admin, Buffer.from([0, 1, 2, 3, 0, 255]), 'blob.bin')).json();
    expect(bin).toMatchObject({ kind: 'file', mime: 'application/octet-stream' });
    // A file that claims to be a PNG but doesn't decode is kept as a plain download.
    const broken = (await upload(admin, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]), 'broken.png')).json();
    expect(broken).toMatchObject({ kind: 'file', mime: 'application/octet-stream' });
    expect(sniff(Buffer.from('GIF89a....'))).toEqual({ mime: 'image/gif', kind: 'image' });
    expect(sniff(Buffer.from('%PDF-1.7'))).toEqual({ mime: 'application/pdf', kind: 'file' });
  });

  it('serves non-images as sandboxed downloads and images inline', async () => {
    const { admin, upload, call, get } = await world();
    const svg = (await upload(admin, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'evil.svg')).json();
    const pic = (await upload(admin, await png(), 'shot.png')).json();
    const msg = await call(admin, 'POST', '/chat/channels/general/messages', { body: 'files', attachment_ids: [svg.id, pic.id] });
    expect(msg.status).toBe(201);
    const [s, p] = msg.body.attachments;
    for (const url of [s.url, s.content_url]) {
      const r = await get(url, url.startsWith('/api') ? admin : undefined);
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toBe('application/octet-stream');
      expect(String(r.headers['content-disposition'])).toMatch(/^attachment; filename="evil.svg"/);
      expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    }
    const img = await get(p.url);
    expect(img.headers['content-type']).toBe('image/png');
    expect(String(img.headers['content-disposition'])).toMatch(/^inline;/);
    expect(img.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    const thumb = await get(p.thumb_url);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect((await sharp(thumb.rawPayload).metadata()).format).toBe('webp');
    // Text downloads as text/plain.
    const log = (await upload(admin, Buffer.from('line one\nline two\n'), 'run.log')).json();
    await call(admin, 'POST', '/chat/channels/general/messages', { body: '', attachment_ids: [log.id] });
    const t = await get(log.content_url, admin);
    expect(t.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(String(t.headers['content-disposition'])).toMatch(/^attachment;/);
    expect(t.body).toBe('line one\nline two\n');
  });

  it('strips EXIF and GPS from photos and applies their orientation', async () => {
    const { admin, upload, get } = await world();
    const photo = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#c33' } })
      .jpeg()
      .withExif({ IFD0: { Copyright: 'SECRET-OWNER-NAME', Make: 'PhoneCo' }, IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '37/1 48/1 30/1', GPSLongitudeRef: 'E', GPSLongitude: '144/1 57/1 0/1' } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const before = await sharp(photo).metadata();
    expect(before.exif?.includes(Buffer.from([0x25, 0x88]))).toBe(true); // the GPS IFD pointer (tag 0x8825)
    expect(photo.includes('SECRET-OWNER-NAME')).toBe(true);
    const a = (await upload(admin, photo, 'IMG_0001.jpg', 'image/jpeg')).json();
    expect(a).toMatchObject({ kind: 'image', mime: 'image/jpeg', width: 20, height: 40 });
    const stored = (await get(a.content_url, admin)).rawPayload;
    const after = await sharp(stored).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect([after.width, after.height]).toEqual([20, 40]);
    expect(stored.includes('SECRET-OWNER-NAME')).toBe(false);
    expect(stored.includes('PhoneCo')).toBe(false);
  });

  it('refuses files over the size limit, empty files and missing tokens', async () => {
    const { admin, upload, filesDir } = await world({ maxUploadBytes: 1000 });
    const big = await upload(admin, Buffer.alloc(2000, 65), 'big.txt');
    expect(big.statusCode).toBe(413);
    expect(big.json().error.code).toBe('FILE_TOO_LARGE');
    expect((await upload(admin, Buffer.alloc(1000, 65), 'ok.txt')).statusCode).toBe(201);
    expect((await upload(admin, Buffer.alloc(0), 'empty.txt')).json().error.code).toBe('EMPTY_FILE');
    expect((await upload(undefined, Buffer.from('x'), 'x.txt')).statusCode).toBe(401);
    expect(readdirSync(join(filesDir, 'tmp'))).toEqual([]);
  });

  it('a read-only token cannot upload', async () => {
    const { svc, upload } = await world();
    svc.createUser(null, { username: 'reader', kind: 'agent' });
    const ro = svc.createToken(null, { username: 'reader', name: 'ro', scopes: ['read'] }).token;
    expect((await upload(ro, Buffer.from('x'), 'x.txt')).statusCode).toBe(403);
  });

  it('counts uploads against the per-IP limit', async () => {
    const { app, admin } = await world({ limits: { perMinute: 2, authFailures: 0, lockoutMinutes: 5 } });
    const up = () =>
      app.inject({ method: 'POST', url: '/api/v1/attachments?filename=a.txt', payload: Buffer.from('hello'), headers: { authorization: `Bearer ${admin}`, 'content-type': 'text/plain', 'cf-connecting-ip': '203.0.113.9' } });
    expect((await up()).statusCode).toBe(201);
    expect((await up()).statusCode).toBe(201);
    expect((await up()).statusCode).toBe(429);
  });
});

describe('attachments: access', () => {
  it('a pending upload is visible to its uploader only', async () => {
    const { admin, user, upload, call, get } = await world();
    const sam = user('sam', 'developer');
    const a = (await upload(sam, Buffer.from('secret log'), 'a.log')).json();
    expect((await call(sam, 'GET', `/attachments/${a.id}`)).status).toBe(200);
    expect((await call(admin, 'GET', `/attachments/${a.id}`)).status).toBe(404); // not even an admin
    expect((await get(a.content_url, admin)).statusCode).toBe(404);
    // Nobody else can attach it.
    const theft = await call(admin, 'POST', '/chat/channels/general/messages', { body: 'mine now', attachment_ids: [a.id] });
    expect(theft.status).toBe(400);
    expect(theft.body.error.field).toBe('attachment_ids');
  });

  it('follows the message: non-members of a project channel and DM outsiders get 404, and nobody gets in without a token', async () => {
    const { admin, user, upload, call, get } = await world();
    const sam = user('sam', 'developer');
    const outsider = user('outsider');
    const a = (await upload(sam, await png(), 'bug.png')).json();
    const m = await call(sam, 'POST', '/chat/channels/yt/messages', { body: 'see screenshot', attachment_ids: [a.id] });
    expect(m.status).toBe(201);
    expect(m.body.attachments[0]).toMatchObject({ id: a.id, attached_to: { message_id: m.body.id } });
    expect((await call(admin, 'GET', `/attachments/${a.id}`)).status).toBe(200);
    expect((await call(outsider, 'GET', `/attachments/${a.id}`)).status).toBe(404);
    expect((await get(a.content_url, outsider)).statusCode).toBe(404);
    expect((await get(a.content_url)).statusCode).toBe(401);
    // A DM: only its participants.
    const dm = await call(sam, 'POST', '/chat/dms', { usernames: ['josh'] });
    const b = (await upload(sam, Buffer.from('dm file'), 'dm.txt')).json();
    await call(sam, 'POST', `/chat/channels/${dm.body.slug}/messages`, { body: 'for you', attachment_ids: [b.id] });
    expect((await call(admin, 'GET', `/attachments/${b.id}`)).status).toBe(200);
    expect((await call(outsider, 'GET', `/attachments/${b.id}`)).status).toBe(404);
    // Messages read by the outsider in #general never list attachments from #yt.
    const page = await call(admin, 'GET', '/chat/channels/yt/messages');
    expect(page.body.messages.at(-1).attachments).toHaveLength(1);
  });

  it('files on a private note are hidden from reporters', async () => {
    const { user, upload, call, get } = await world();
    const dev = user('dev', 'developer');
    const rep = user('rep', 'reporter');
    await call(dev, 'POST', '/issues', { project: 'YT', summary: 'Crash on start' });
    const priv = (await upload(dev, Buffer.from('token=abc'), 'secrets.txt')).json();
    const pub = (await upload(dev, await png(), 'public.png')).json();
    const n1 = await call(dev, 'POST', '/issues/YT-1/notes', { body: 'internal', visibility: 'private', attachment_ids: [priv.id] });
    expect(n1.status).toBe(201);
    expect(n1.body.note.attachments).toHaveLength(1);
    const n2 = await call(dev, 'POST', '/issues/YT-1/notes', { attachment_ids: [pub.id] }); // a note may be just a file
    expect(n2.status).toBe(201);
    const asRep = await call(rep, 'GET', '/issues/YT-1');
    expect(asRep.body.notes.map((n: any) => n.attachments.map((a: any) => a.id))).toEqual([[pub.id]]);
    expect((await call(rep, 'GET', `/attachments/${priv.id}`)).status).toBe(404);
    expect((await get(priv.content_url, rep)).statusCode).toBe(404);
    expect((await call(rep, 'GET', `/attachments/${pub.id}`)).status).toBe(200);
    expect((await call(dev, 'GET', `/attachments/${priv.id}`)).status).toBe(200);
    const asDev = await call(dev, 'GET', '/issues/YT-1');
    expect(asDev.body.notes[0].attachments[0].id).toBe(priv.id);
    expect(asDev.body.history.filter((e: any) => e.type === 'attachment_added')).toHaveLength(2);
  });

  it('signed URLs work without a token, and refuse tampering and expiry', async () => {
    const { admin, upload, call, get, clock } = await world();
    const a = (await upload(admin, await png(), 'x.png')).json();
    await call(admin, 'POST', '/chat/channels/general/messages', { body: 'pic', attachment_ids: [a.id] });
    const url: string = (await call(admin, 'GET', `/attachments/${a.id}`)).body.url;
    expect((await get(url)).statusCode).toBe(200);
    const sig = /sig=([^&]+)/.exec(url)![1]!;
    const flipped = url.replace(sig, (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1));
    expect((await get(flipped)).json().error.code).toBe('BAD_SIGNATURE');
    expect((await get(url.replace('/full?', '/thumb?'))).statusCode).toBe(403); // bound to the variant
    const other = (await upload(admin, await png(10, 10, '#000'), 'y.png')).json();
    expect((await get(url.replace(a.id, other.id))).statusCode).toBe(403); // and to the attachment
    const exp = Number(/exp=(\d+)/.exec(url)![1]);
    expect((await get(url.replace(`exp=${exp}`, `exp=${exp + 3600}`))).statusCode).toBe(403);
    expect((await get(url.replace(/&sig=[^&]+/, ''))).statusCode).toBe(403);
    clock.t += 2 * 3600_000; // links last 60-90 minutes
    const expired = await get(url);
    expect(expired.statusCode).toBe(403);
    expect(expired.json().error.code).toBe('URL_EXPIRED');
    const fresh = (await call(admin, 'GET', `/attachments/${a.id}`)).body.url;
    expect((await get(fresh)).statusCode).toBe(200);
  });
});

describe('attachments: attaching, limits, hiding and the sweep', () => {
  it('posts a message with only files, refuses an empty one, and caps at 10 per message', async () => {
    const { admin, upload, call } = await world();
    expect((await call(admin, 'POST', '/chat/channels/general/messages', { body: '  ' })).status).toBe(400);
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push((await upload(admin, Buffer.from(`file ${i}`), `f${i}.txt`)).json().id);
    const tooMany = await call(admin, 'POST', '/chat/channels/general/messages', { body: 'x', attachment_ids: ids });
    expect(tooMany.status).toBe(400);
    const ok = await call(admin, 'POST', '/chat/channels/general/messages', { attachment_ids: ids.slice(0, 9) });
    expect(ok.status).toBe(201);
    expect(ok.body.body).toBe('');
    expect(ok.body.attachments).toHaveLength(9);
    // Editing adds more, up to 10.
    const more = await call(admin, 'PATCH', `/chat/messages/${ok.body.id}`, { attachment_ids: [ids[9]] });
    expect(more.body.attachments).toHaveLength(10);
    expect(more.body.edited_at).toBeNull();
    const over = await call(admin, 'PATCH', `/chat/messages/${ok.body.id}`, { attachment_ids: [ids[10]] });
    expect(over.status).toBe(400);
    // Already attached.
    const twice = await call(admin, 'POST', '/chat/channels/general/messages', { body: 'again', attachment_ids: [ids[0]] });
    expect(twice.body.error.message).toMatch(/already attached/);
  });

  it('attaches to an issue (reporter or higher), on report and with POST /issues/:key/attachments', async () => {
    const { user, upload, call } = await world();
    const rep = user('rep', 'reporter');
    const viewer = user('vic', 'viewer');
    const a = (await upload(rep, await png(), 'crash.png')).json();
    const r = await call(rep, 'POST', '/issues', { project: 'YT', summary: 'Crash with screenshot', attachment_ids: [a.id] });
    expect(r.status).toBe(201);
    const b = (await upload(rep, Buffer.from('trace'), 'trace.txt')).json();
    const att = await call(rep, 'POST', '/issues/YT-1/attachments', { attachment_ids: [b.id] });
    expect(att.status).toBe(201);
    expect(att.body.attachments.map((x: any) => x.filename)).toEqual(['crash.png', 'trace.txt']);
    const issue = await call(viewer, 'GET', '/issues/YT-1');
    expect(issue.body.attachments.map((x: any) => x.id)).toEqual([a.id, b.id]);
    const c = (await upload(viewer, Buffer.from('v'), 'v.txt')).json();
    expect((await call(viewer, 'POST', '/issues/YT-1/attachments', { attachment_ids: [c.id] })).status).toBe(403);
  });

  it('hiding removes a file from listings and from everyone but admins; managers may hide, other developers may not', async () => {
    const { admin, user, upload, call, get } = await world();
    const dev = user('dev', 'developer');
    const other = user('other', 'developer');
    const boss = user('boss', 'manager');
    const a = (await upload(dev, await png(), 'oops.png')).json();
    const b = (await upload(dev, await png(20, 20, '#0f0'), 'keep.png')).json();
    const m = await call(dev, 'POST', '/chat/channels/yt/messages', { body: 'two', attachment_ids: [a.id, b.id] });
    expect((await call(other, 'POST', `/attachments/${a.id}/hide`, {})).status).toBe(403);
    const hidden = await call(dev, 'POST', `/attachments/${a.id}/hide`, {});
    expect(hidden.status).toBe(200);
    const thread = await call(other, 'GET', `/chat/messages/${m.body.id}/thread`);
    expect(thread.body.root.attachments.map((x: any) => x.id)).toEqual([b.id]);
    expect((await get(a.content_url, other)).statusCode).toBe(404);
    expect((await get(a.url)).statusCode).toBe(404); // signed links stop working too
    const adminView = await call(admin, 'GET', `/attachments/${a.id}`);
    expect(adminView.body.hidden.by).toBe('dev');
    expect((await get(a.content_url, admin)).statusCode).toBe(200);
    expect((await call(boss, 'POST', `/attachments/${b.id}/hide`, {})).status).toBe(200);
    expect((await call(dev, 'POST', `/attachments/${a.id}/hide`, { hidden: false })).status).toBe(200);
    expect((await call(other, 'GET', `/attachments/${a.id}`)).status).toBe(200);
    // On an issue, hiding is recorded in the history.
    await call(dev, 'POST', '/issues', { project: 'YT', summary: 'Has a file' });
    const c = (await upload(dev, Buffer.from('x'), 'x.txt')).json();
    await call(dev, 'POST', '/issues/YT-1/attachments', { attachment_ids: [c.id] });
    await call(dev, 'POST', `/attachments/${c.id}/hide`, {});
    const issue = await call(dev, 'GET', '/issues/YT-1');
    expect(issue.body.attachments).toEqual([]);
    expect(issue.body.history.some((e: any) => e.type === 'attachment_hidden')).toBe(true);
    // Pending uploads can't be hidden: they are swept.
    const p = (await upload(dev, Buffer.from('p'), 'p.txt')).json();
    expect((await call(dev, 'POST', `/attachments/${p.id}/hide`, {})).status).toBe(400);
  });

  it('the sweep removes unattached uploads after 24 hours, and their files unless something else uses them', async () => {
    const { admin, upload, call, svc, filesDir, clock, db } = await world();
    const shared = await png(30, 30, '#123456');
    const kept = (await upload(admin, shared, 'kept.png')).json();
    await call(admin, 'POST', '/chat/channels/general/messages', { body: 'kept', attachment_ids: [kept.id] });
    const dup = (await upload(admin, shared, 'dup.png')).json();
    const lone = (await upload(admin, Buffer.from('only pending'), 'lone.txt')).json();
    const store = new FileStore(filesDir);
    const loneSha = (db.prepare('SELECT sha256 FROM attachments WHERE public_id = ?').get(lone.id) as any).sha256;
    expect(sweepAttachments(svc, store, clock.t)).toBe(0);
    clock.t += 23 * 3600_000;
    expect(sweepAttachments(svc, store, clock.t)).toBe(0);
    clock.t += 2 * 3600_000;
    expect(sweepAttachments(svc, store, clock.t)).toBe(2);
    expect(svc.attachments.row(dup.id)).toBeUndefined();
    expect(svc.attachments.row(lone.id)).toBeUndefined();
    expect(store.has(loneSha)).toBe(false);
    const keptRow = svc.attachments.row(kept.id)!;
    expect(store.has(keptRow.sha256)).toBe(true);
    expect(store.has(keptRow.thumb_sha256)).toBe(true);
    expect(storedFiles(filesDir)).toHaveLength(2);
  });
});

describe('attachments: MCP and CLI', () => {
  it('uploads, attaches and shows an image as an MCP image block and text as text', async () => {
    const { app, admin } = await setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    close = () => app.close();
    const port = (app.server.address() as any).port;
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${admin}` } } }));
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    expect(Object.keys((tools.upload_attachment!.inputSchema as any).properties)).not.toContain('path'); // no local files over HTTP
    expect(tools.get_attachment!.annotations?.readOnlyHint).toBe(true);
    expect(client.getInstructions()).toMatch(/get_attachment/);
    const parse = (r: any) => JSON.parse(r.content[0].text);
    const shot = await png(2000, 1000, '#ff8800');
    const up = parse(await client.callTool({ name: 'upload_attachment', arguments: { filename: 'shot.png', content_base64: shot.toString('base64') } }));
    expect(up).toMatchObject({ kind: 'image', width: 2000 });
    const post = parse(await client.callTool({ name: 'chat_post', arguments: { channel: 'general', body: 'look', attachment_ids: [up.id] } }));
    expect(post.attachments[0].id).toBe(up.id);
    const seen: any = await client.callTool({ name: 'get_attachment', arguments: { id: up.id } });
    expect(seen.isError).toBeFalsy();
    const img = seen.content.find((c: any) => c.type === 'image');
    expect(img.mimeType).toBe('image/webp');
    const meta = await sharp(Buffer.from(img.data, 'base64')).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1568);
    const thumb: any = await client.callTool({ name: 'get_attachment', arguments: { id: up.id, variant: 'thumb' } });
    expect((await sharp(Buffer.from(thumb.content[1].data, 'base64')).metadata()).width).toBe(480);

    const log = parse(await client.callTool({ name: 'upload_attachment', arguments: { filename: 'build.log', content_base64: Buffer.from('FAIL test/x.ts\n').toString('base64') } }));
    await client.callTool({ name: 'report_issue', arguments: { project: 'YT', summary: 'Build fails' } });
    const attached = parse(await client.callTool({ name: 'attach_files', arguments: { issue: 'YT-1', attachment_ids: [log.id] } }));
    expect(attached.attached).toEqual([log.id]);
    const txt: any = await client.callTool({ name: 'get_attachment', arguments: { id: log.id } });
    expect(txt.content[1]).toEqual({ type: 'text', text: 'FAIL test/x.ts\n' });
    const issue = parse(await client.callTool({ name: 'get_issue', arguments: { issue: 'YT-1' } }));
    expect(issue.attachments[0].filename).toBe('build.log');
    const missing: any = await client.callTool({ name: 'get_attachment', arguments: { id: 'att_doesnotexist000000' } });
    expect(missing.isError).toBe(true);
    await client.close();
  });

  it('the dfly CLI never imports sharp or the file store', () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const spec = (m[1] ?? m[2])!;
        expect(spec, `${file} imports ${spec}`).not.toMatch(/^sharp$|filestore|\/http\.js$/);
        if (spec.startsWith('.')) {
          const next = join(file, '..', spec.replace(/\.js$/, '.ts'));
          if (statSync(next, { throwIfNoEntry: false })) visit(next);
        }
      }
    };
    visit(join(__dirname, '..', 'src', 'cli.ts'));
    expect(seen.size).toBeGreaterThan(2);
  });
});
