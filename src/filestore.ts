// Attachment bytes on disk: <root>/<ab>/<cd>/<sha256>, content-addressed so identical content is stored once.
// Uploads stream to <root>/tmp first (hashed and size-capped as they arrive), then move into place with a rename.
// Server only: images go through sharp, which the dfly CLI never imports (it runs on hosts without it).
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readSync, closeSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { AttachmentKind } from './attachments.js';

export class TooLarge extends Error {}

export interface Sniffed {
  mime: string;
  kind: AttachmentKind;
}

/** Image types shown inline. Everything else downloads. */
export const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** The type of a file from its first bytes; the client's Content-Type and file name are never trusted. */
export function sniff(head: Buffer): Sniffed {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => head[at + i] === b);
  const ascii = (s: string, at = 0) => head.length >= at + s.length && head.toString('latin1', at, at + s.length) === s;
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', kind: 'image' };
  if (starts([0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', kind: 'image' };
  if (ascii('GIF87a') || ascii('GIF89a')) return { mime: 'image/gif', kind: 'image' };
  if (ascii('RIFF') && ascii('WEBP', 8)) return { mime: 'image/webp', kind: 'image' };
  if (ascii('%PDF-')) return { mime: 'application/pdf', kind: 'file' };
  if (starts([0x50, 0x4b, 0x03, 0x04]) || starts([0x50, 0x4b, 0x05, 0x06])) return { mime: 'application/zip', kind: 'file' };
  if (starts([0x1f, 0x8b])) return { mime: 'application/gzip', kind: 'file' };
  if (head.length === 0) return { mime: 'text/plain', kind: 'text' };
  if (looksLikeText(head)) {
    const start = head.toString('utf8', 0, Math.min(head.length, 1024)).replace(/^﻿/, '').trimStart().toLowerCase();
    // Markup that a browser would run is kept as a download, never served as text/html or an SVG image.
    if (start.startsWith('<svg') || (start.startsWith('<?xml') && start.includes('<svg'))) return { mime: 'image/svg+xml', kind: 'file' };
    if (/^<(!doctype html|html|head|body|script)\b/.test(start)) return { mime: 'text/html', kind: 'file' };
    return { mime: 'text/plain', kind: 'text' };
  }
  return { mime: 'application/octet-stream', kind: 'file' };
}

/** UTF-8 with no NUL bytes (a multi-byte character cut off at the end of the sample is fine). */
function looksLikeText(b: Buffer): boolean {
  if (b.includes(0)) return false;
  let end = b.length;
  // Step back over a trailing partial UTF-8 sequence.
  for (let i = 1; i <= 3 && end - i >= 0; i++) {
    const c = b[end - i]!;
    if ((c & 0xc0) === 0x80) continue;
    if ((c & 0xe0) === 0xc0 && i < 2) end -= i;
    else if ((c & 0xf0) === 0xe0 && i < 3) end -= i;
    else if ((c & 0xf8) === 0xf0 && i < 4) end -= i;
    break;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, end));
    return true;
  } catch {
    return false;
  }
}

/** A safe display name: no path, no control characters, at most 200 characters (keeping the extension). */
export function cleanFilename(raw: string | undefined, sniffed: Sniffed): string {
  let name = (raw ?? '').split(/[\\/]/).pop() ?? '';
  name = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '').trim();
  if (name.length > 200) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name = name.slice(0, 200 - ext.length) + ext;
  }
  if (!name) {
    const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf', 'text/plain': '.txt' }[sniffed.mime] ?? '';
    name = `file${ext}`;
  }
  return name;
}

export interface Stored {
  sha256: string;
  size: number;
}

export class FileStore {
  readonly tmp: string;

  constructor(readonly root: string) {
    this.tmp = join(root, 'tmp');
    mkdirSync(this.tmp, { recursive: true });
  }

  path(sha: string) {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('bad content hash');
    return join(this.root, sha.slice(0, 2), sha.slice(2, 4), sha);
  }

  has(sha: string) {
    return existsSync(this.path(sha));
  }

  /** Stream into a temp file, hashing as it goes; TooLarge once more than maxBytes arrive. */
  async receive(stream: Readable, maxBytes: number): Promise<{ tmp: string } & Stored> {
    const tmp = join(this.tmp, `${Date.now()}-${randomBytes(8).toString('hex')}`);
    const hash = createHash('sha256');
    let size = 0;
    const out = createWriteStream(tmp, { flags: 'wx', mode: 0o640 });
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (e: Error) => {
          stream.unpipe(out);
          out.destroy();
          reject(e);
        };
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            stream.pause();
            return fail(new TooLarge());
          }
          hash.update(chunk);
        });
        stream.on('error', fail);
        stream.on('aborted', () => fail(new Error('upload aborted')));
        out.on('error', fail);
        out.on('finish', () => resolve());
        stream.pipe(out);
      });
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return { tmp, sha256: hash.digest('hex'), size };
  }

  /** Move a received temp file into place (or drop it when the same content is already stored). Synchronous on purpose. */
  commit(tmp: string, sha: string) {
    const dest = this.path(sha);
    if (existsSync(dest)) return void rmSync(tmp, { force: true });
    mkdirSync(join(dest, '..'), { recursive: true });
    renameSync(tmp, dest);
  }

  /** Store bytes (a processed image or thumbnail). Synchronous, so a row can be inserted in the same tick. */
  put(buf: Buffer): Stored {
    const sha = createHash('sha256').update(buf).digest('hex');
    const dest = this.path(sha);
    if (!existsSync(dest)) {
      mkdirSync(join(dest, '..'), { recursive: true });
      const tmp = join(this.tmp, `${Date.now()}-${randomBytes(8).toString('hex')}`);
      writeFileSync(tmp, buf, { mode: 0o640 });
      renameSync(tmp, dest);
    }
    return { sha256: sha, size: buf.length };
  }

  head(file: string, n = 4096): Buffer {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(n);
      const got = readSync(fd, buf, 0, n, 0);
      return buf.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  }

  open(sha: string) {
    const p = this.path(sha);
    return { stream: createReadStream(p), size: statSync(p).size };
  }

  /** Unlink stored files that nothing references any more (called by the sweep, synchronously after its query). */
  remove(shas: string[]) {
    for (const s of shas) rmSync(this.path(s), { force: true });
  }

  /** Temp files left by uploads that never finished (a crash or a dropped connection), older than an hour. */
  cleanTmp(nowMs: number) {
    for (const f of readdirSync(this.tmp)) {
      const p = join(this.tmp, f);
      try {
        if (nowMs - statSync(p).mtimeMs > 3600_000) unlinkSync(p);
      } catch {
        // already gone
      }
    }
  }
}

// ---------------------------------------------------------------- images (sharp, loaded on first use)

type Sharp = typeof import('sharp').default;
let sharpMod: Promise<Sharp> | null = null;
async function sharp(): Promise<Sharp> {
  sharpMod ??= import('sharp').then((m) => {
    const s = ((m as any).default ?? m) as Sharp;
    s.cache(false);
    s.concurrency(1);
    return s;
  });
  return sharpMod;
}

/** Longest side of the thumbnail (WebP). */
export const THUMB_SIZE = 480;
/** Longest side of the preview an MCP client gets (models read screenshots at about this size). */
export const PREVIEW_SIZE = 1568;
/** Refuse images bigger than this many pixels (decompression bombs). */
const MAX_PIXELS = 100_000_000;

export interface ProcessedImage {
  /** The image to store: re-encoded with orientation applied and every metadata block (EXIF, GPS, XMP) removed. GIFs are kept as uploaded. */
  data: Buffer | null;
  width: number;
  height: number;
  thumb: Buffer;
}

/**
 * Prepare an uploaded image: JPEG, PNG and WebP are auto-oriented and re-encoded at high quality, which drops all
 * metadata (sharp keeps none unless asked); GIFs are kept byte for byte (animations intact). Every image gets a WebP
 * thumbnail. Throws when the file doesn't decode as the image its bytes claim to be.
 */
export async function processImage(file: string, mime: string): Promise<ProcessedImage> {
  const s = await sharp();
  const opts = { limitInputPixels: MAX_PIXELS, failOn: 'error' as const };
  let data: Buffer | null = null;
  let width: number;
  let height: number;
  if (mime === 'image/gif') {
    const meta = await s(file, opts).metadata();
    width = meta.width ?? 0;
    height = meta.pageHeight ?? meta.height ?? 0;
  } else {
    let img = s(file, opts).rotate();
    if (mime === 'image/jpeg') img = img.jpeg({ quality: 92, chromaSubsampling: '4:4:4', mozjpeg: true });
    else if (mime === 'image/png') img = img.png({ compressionLevel: 9, effort: 7 });
    else img = img.webp({ quality: 92, effort: 4 });
    const out = await img.toBuffer({ resolveWithObject: true });
    data = out.data;
    width = out.info.width;
    height = out.info.height;
  }
  const thumb = await s(data ?? file, { ...opts, pages: 1 })
    .rotate()
    .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
  return { data, width, height, thumb };
}

/** A size-capped copy for MCP clients: at most PREVIEW_SIZE on the longest side, WebP (first frame of a GIF). */
export async function previewImage(file: string): Promise<Buffer> {
  const s = await sharp();
  return s(file, { limitInputPixels: MAX_PIXELS, pages: 1 })
    .resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();
}
