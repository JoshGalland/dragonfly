// Attachments: files and photos on chat messages, issues and issue notes. This module is the database side (rows,
// access, signed URLs, attaching and hiding); src/filestore.ts holds the bytes and image processing.
//
// Rules:
// - An upload is pending (no target) and only its uploader can see it, until it is attached to a message, an issue
//   or a note. Pending uploads never attached are swept after 24 hours: the only deletion anywhere.
// - An attached file is readable by exactly the people who can see what it is attached to: the channel's readers
//   for a message, project members for an issue, and for a private note those who may read that note.
// - Removing an attachment hides it (hidden_at); it is then left out of every listing and refused to everyone but
//   administrators. Nothing is deleted.
// - Browsers can't send a bearer token for <img>, so listings carry short-lived signed URLs (HMAC-SHA256 over the
//   attachment id, the variant and the expiry) for readers who already passed the access check.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { tx, type DB } from './db.js';
import { ROLES } from './enums.js';
import { DfError, forbidden, invalid, notFound } from './errors.js';
import type { Actor, Service } from './service.js';

type Row = Record<string, any>;

export const MAX_ATTACHMENTS_PER_TARGET = 10;
/** Uploads a user may have waiting (not attached yet) at once. */
export const MAX_PENDING_PER_USER = 50;
/** Pending uploads older than this are swept. */
export const PENDING_TTL_MS = 24 * 3600_000;
/** Signed URLs last between URL_TTL_MS and URL_TTL_MS + URL_STEP_MS: the expiry is rounded up so a URL stays the
 *  same for a while and browsers can cache the image. */
const URL_TTL_MS = 3600_000;
const URL_STEP_MS = 30 * 60_000;

export type AttachmentKind = 'image' | 'text' | 'file';
export type Variant = 'full' | 'thumb';

export type Target = { message: number } | { issue: number; note?: number };

export interface AttachmentDto {
  id: string;
  filename: string;
  size: number;
  mime: string;
  kind: AttachmentKind;
  width: number | null;
  height: number | null;
  uploader: string;
  created_at: string;
  /** Where it is attached: null while pending. */
  attached_to: { message_id: number } | { issue: string; note_id: number | null } | null;
  /** Signed URL for the file (images open inline; everything else downloads). No token needed until expires_at. */
  url: string;
  /** Signed URL of a WebP thumbnail (images only). */
  thumb_url: string | null;
  expires_at: string;
  /** For API clients: the file with a bearer token (?variant=thumb|preview|full). */
  content_url: string;
  /** Only administrators see hidden attachments, and only by id. */
  hidden?: { at: string; by: string | null };
}

const ID_RE = /^att_[A-Za-z0-9_-]{16,40}$/;
export const isAttachmentId = (s: string) => ID_RE.test(s);

export class AttachmentService {
  private key: Buffer;

  constructor(
    private db: DB,
    private now: () => Date,
    private svc: Service,
  ) {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'file_url_key'").get() as Row | undefined;
    this.key = Buffer.from(row?.value ?? randomBytes(32).toString('hex'), 'hex');
  }

  private ts() {
    return this.now().toISOString();
  }

  // ---------------------------------------------------------------- signed URLs

  private sign(publicId: string, variant: Variant, exp: number) {
    return createHmac('sha256', this.key).update(`${publicId}:${variant}:${exp}`).digest('base64url');
  }

  /** The current expiry for new signed URLs (seconds since the epoch), stable within a 30-minute step. */
  private expiry(): number {
    const t = this.now().getTime() + URL_TTL_MS;
    return Math.ceil(t / URL_STEP_MS) * (URL_STEP_MS / 1000);
  }

  signedUrl(publicId: string, variant: Variant, exp = this.expiry()) {
    return `/files/${publicId}/${variant}?exp=${exp}&sig=${this.sign(publicId, variant, exp)}`;
  }

  /** Check a signed URL's parts: right signature for this id and variant, not expired. */
  verify(publicId: string, variant: string, exp: string | undefined, sig: string | undefined): boolean {
    if (!isAttachmentId(publicId) || (variant !== 'full' && variant !== 'thumb') || !exp || !sig || !/^\d{1,12}$/.test(exp)) return false;
    if (Number(exp) * 1000 < this.now().getTime()) return false;
    const want = Buffer.from(this.sign(publicId, variant, Number(exp)));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  // ---------------------------------------------------------------- rows and DTOs

  row(publicId: string): Row | undefined {
    if (!isAttachmentId(publicId)) return undefined;
    return this.db.prepare('SELECT * FROM attachments WHERE public_id = ?').get(publicId) as Row | undefined;
  }

  private dtoRows(rows: Row[], withHidden = false): AttachmentDto[] {
    if (!rows.length) return [];
    const names = new Map<number, string>();
    const name = (id: number | null) => {
      if (id == null) return null;
      if (!names.has(id)) names.set(id, ((this.db.prepare('SELECT username FROM users WHERE id = ?').get(id) as Row | undefined)?.username as string) ?? '?');
      return names.get(id)!;
    };
    const issueKeys = new Map<number, string>();
    const issueKey = (id: number) => {
      if (!issueKeys.has(id)) {
        const r = this.db.prepare('SELECT p.key, i.number FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(id) as Row;
        issueKeys.set(id, `${r.key}-${r.number}`);
      }
      return issueKeys.get(id)!;
    };
    const exp = this.expiry();
    return rows.map((a) => ({
      id: a.public_id,
      filename: a.filename,
      size: a.size,
      mime: a.mime,
      kind: a.kind,
      width: a.width ?? null,
      height: a.height ?? null,
      uploader: name(a.uploader_id)!,
      created_at: a.created_at,
      attached_to: a.message_id != null ? { message_id: a.message_id } : a.issue_id != null ? { issue: issueKey(a.issue_id), note_id: a.note_id ?? null } : null,
      url: this.signedUrl(a.public_id, 'full', exp),
      thumb_url: a.thumb_sha256 ? this.signedUrl(a.public_id, 'thumb', exp) : null,
      expires_at: new Date(exp * 1000).toISOString(),
      content_url: `/api/v1/attachments/${a.public_id}/content`,
      ...(withHidden && a.hidden_at ? { hidden: { at: a.hidden_at, by: name(a.hidden_by) } } : {}),
    }));
  }

  dto(row: Row, withHidden = false): AttachmentDto {
    return this.dtoRows([row], withHidden)[0]!;
  }

  /** Visible attachments of these messages, by message id, in upload order. The caller has checked the reader can see the messages. */
  forMessages(ids: number[]): Map<number, AttachmentDto[]> {
    const out = new Map<number, AttachmentDto[]>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(`SELECT * FROM attachments WHERE message_id IN (${ids.map(() => '?').join(',')}) AND hidden_at IS NULL ORDER BY id`)
      .all(...ids) as Row[];
    const dtos = this.dtoRows(rows);
    rows.forEach((r, i) => (out.get(r.message_id) ?? out.set(r.message_id, []).get(r.message_id)!).push(dtos[i]!));
    return out;
  }

  /** Visible attachments of an issue: the issue's own, and per note id. The caller filters notes the reader can't see. */
  forIssue(issueId: number): { issue: AttachmentDto[]; notes: Map<number, AttachmentDto[]> } {
    const rows = this.db.prepare('SELECT * FROM attachments WHERE issue_id = ? AND hidden_at IS NULL ORDER BY id').all(issueId) as Row[];
    const dtos = this.dtoRows(rows);
    const notes = new Map<number, AttachmentDto[]>();
    const issue: AttachmentDto[] = [];
    rows.forEach((r, i) => {
      if (r.note_id == null) issue.push(dtos[i]!);
      else (notes.get(r.note_id) ?? notes.set(r.note_id, []).get(r.note_id)!).push(dtos[i]!);
    });
    return { issue, notes };
  }

  // ---------------------------------------------------------------- access

  /** Whether the actor may read this attachment's bytes and metadata (hidden ones: administrators only). */
  canRead(actor: Actor, a: Row): boolean {
    if (a.hidden_at) return actor.isAdmin;
    if (a.message_id == null && a.issue_id == null) return a.uploader_id === actor.id;
    if (a.message_id != null) return this.svc.chat.canSeeMessage(actor, a.message_id);
    const role = this.svc.roles(actor).get(this.issueProject(a.issue_id)) ?? 0;
    if (!role) return false;
    if (a.note_id != null) {
      const n = this.db.prepare('SELECT visibility, author_id FROM notes WHERE id = ?').get(a.note_id) as Row | undefined;
      if (!n) return false;
      if (n.visibility === 'private' && role < ROLES.developer && n.author_id !== actor.id) return false;
    }
    return true;
  }

  private issueProject(issueId: number): number {
    return (this.db.prepare('SELECT project_id FROM issues WHERE id = ?').get(issueId) as Row).project_id;
  }

  /** The attachment if this actor may read it; 404 otherwise (an attachment you can't see doesn't exist for you). */
  readable(actor: Actor, publicId: string): Row {
    const a = this.row(publicId);
    if (!a || !this.canRead(actor, a)) throw notFound('Attachment', publicId, 'Attachments are listed on the message or ticket they belong to.');
    return a;
  }

  get(actor: Actor, publicId: string): AttachmentDto {
    this.svc.need(actor, 'read');
    return this.dto(this.readable(actor, publicId), true);
  }

  // ---------------------------------------------------------------- uploads

  /** Refuse a new upload when the actor already has too many waiting to be attached. */
  checkPendingQuota(actor: Actor) {
    const n = (this.db.prepare('SELECT count(*) AS n FROM attachments WHERE uploader_id = ? AND message_id IS NULL AND issue_id IS NULL').get(actor.id) as Row).n as number;
    if (n >= MAX_PENDING_PER_USER)
      throw new DfError(429, 'TOO_MANY_PENDING', `You have ${n} uploads not attached to anything yet`, 'Attach them (attachment_ids on a message or note) or wait: unattached uploads are removed after 24 hours.');
  }

  /** Record a stored upload as pending for its uploader. Called synchronously right after the file is in place. */
  insert(actor: Actor, f: { sha256: string; size: number; mime: string; kind: AttachmentKind; filename: string; width?: number | null; height?: number | null; thumbSha256?: string | null; thumbSize?: number | null }) {
    const publicId = 'att_' + randomBytes(16).toString('base64url');
    this.db
      .prepare(
        `INSERT INTO attachments (public_id, sha256, size, mime, kind, filename, width, height, thumb_sha256, thumb_size, uploader_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(publicId, f.sha256, f.size, f.mime, f.kind, f.filename, f.width ?? null, f.height ?? null, f.thumbSha256 ?? null, f.thumbSize ?? null, actor.id, this.ts());
    return this.dto(this.row(publicId)!);
  }

  // ---------------------------------------------------------------- attaching and hiding

  /**
   * Attach pending uploads to a target, inside the caller's transaction (the caller has already checked the actor may
   * post the message or note). Each id must be the actor's own pending upload; at most 10 visible per target.
   */
  attach(actor: Actor, ids: readonly string[] | undefined, target: Target) {
    if (!ids?.length) return;
    const unique = [...new Set(ids)];
    if (unique.length !== ids.length) throw invalid('attachment_ids', 'The same attachment is listed twice');
    const hint = 'Upload with POST /api/v1/attachments first; each upload can be attached once, by the person who uploaded it.';
    const rows = unique.map((id) => {
      const a = this.row(id);
      if (!a || a.uploader_id !== actor.id || a.hidden_at) throw invalid('attachment_ids', `Attachment ${id} is not one of your uploads`, hint);
      if (a.message_id != null || a.issue_id != null) throw invalid('attachment_ids', `Attachment ${id} is already attached`, hint);
      return a;
    });
    const existing =
      'message' in target
        ? (this.db.prepare('SELECT count(*) AS n FROM attachments WHERE message_id = ? AND hidden_at IS NULL').get(target.message) as Row).n
        : (
            this.db
              .prepare(`SELECT count(*) AS n FROM attachments WHERE issue_id = ? AND ${target.note != null ? 'note_id = ?' : 'note_id IS NULL'} AND hidden_at IS NULL`)
              .get(...(target.note != null ? [target.issue, target.note] : [target.issue])) as Row
          ).n;
    if ('message' in target || target.note != null) {
      if (existing + rows.length > MAX_ATTACHMENTS_PER_TARGET)
        throw invalid('attachment_ids', `At most ${MAX_ATTACHMENTS_PER_TARGET} attachments per ${'message' in target ? 'message' : 'note'}`, 'Send the rest in another message or note.');
    } else if (rows.length > MAX_ATTACHMENTS_PER_TARGET) throw invalid('attachment_ids', `At most ${MAX_ATTACHMENTS_PER_TARGET} attachments at a time`);
    const at = this.ts();
    const set = this.db.prepare('UPDATE attachments SET message_id = ?, issue_id = ?, note_id = ?, attached_at = ? WHERE id = ? AND message_id IS NULL AND issue_id IS NULL');
    for (const a of rows) {
      const r =
        'message' in target ? set.run(target.message, null, null, at, a.id) : set.run(null, target.issue, target.note ?? null, at, a.id);
      if (!Number(r.changes)) throw invalid('attachment_ids', `Attachment ${a.public_id} is already attached`, hint);
    }
    return rows.map((a) => a.public_id);
  }

  /**
   * Hide (or show again) an attached file. Allowed for its uploader, an administrator, and a manager of the project
   * the message or issue belongs to. Pending uploads can't be hidden; they are swept unless attached.
   */
  hide(actor: Actor, publicId: string, hidden: boolean) {
    this.svc.need(actor, 'write');
    const a = this.row(publicId);
    // Admins can find hidden ones; everyone else must be able to read it now.
    if (!a || (!this.canRead(actor, a) && !(a.hidden_at && a.uploader_id === actor.id))) throw notFound('Attachment', publicId);
    if (a.message_id == null && a.issue_id == null)
      throw invalid('attachment', 'This upload is not attached to anything', 'Unattached uploads are removed after 24 hours; there is nothing to hide.');
    let projectId: number | null = null;
    let channelId: number | null = null;
    if (a.message_id != null) {
      const m = this.db.prepare('SELECT c.id, c.project_id FROM chat_messages m JOIN chat_channels c ON c.id = m.channel_id WHERE m.id = ?').get(a.message_id) as Row;
      projectId = m.project_id ?? null;
      channelId = m.id;
    } else projectId = this.issueProject(a.issue_id);
    const manager = projectId != null && (this.svc.roles(actor).get(projectId) ?? 0) >= ROLES.manager;
    if (a.uploader_id !== actor.id && !actor.isAdmin && !manager)
      throw forbidden('Only the person who attached this file, a project manager or an administrator can remove it');
    if (!hidden && !actor.isAdmin && a.hidden_by !== actor.id && a.hidden_by != null && !manager)
      throw forbidden('Only whoever removed this file, a project manager or an administrator can restore it');
    tx(this.db, () => {
      if (hidden) this.db.prepare('UPDATE attachments SET hidden_at = COALESCE(hidden_at, ?), hidden_by = COALESCE(hidden_by, ?) WHERE id = ?').run(this.ts(), actor.id, a.id);
      else this.db.prepare('UPDATE attachments SET hidden_at = NULL, hidden_by = NULL WHERE id = ?').run(a.id);
      if (a.issue_id != null) this.svc.attachmentChanged(actor, a.issue_id, hidden ? 'attachment_hidden' : 'attachment_restored', a.filename, a.public_id);
    });
    if (channelId != null) this.svc.chat.hub.emit({ type: 'message_updated', channelId, messageId: a.message_id });
    const now = this.row(publicId)!;
    return actor.isAdmin || !now.hidden_at ? this.dto(now, true) : { id: publicId, hidden: true };
  }

  // ---------------------------------------------------------------- sweep

  /**
   * Remove pending uploads older than 24 hours. Returns the content hashes those rows used that no remaining row
   * references, so the file store can unlink them (synchronously, right after, so no upload can claim them between).
   */
  sweepPending(): { removed: number; unused: string[] } {
    const cutoff = new Date(this.now().getTime() - PENDING_TTL_MS).toISOString();
    return tx(this.db, () => {
      const rows = this.db.prepare('SELECT id, sha256, thumb_sha256 FROM attachments WHERE message_id IS NULL AND issue_id IS NULL AND created_at < ?').all(cutoff) as Row[];
      if (!rows.length) return { removed: 0, unused: [] };
      const del = this.db.prepare('DELETE FROM attachments WHERE id = ?');
      for (const r of rows) del.run(r.id);
      const shas = new Set<string>();
      for (const r of rows) {
        shas.add(r.sha256);
        if (r.thumb_sha256) shas.add(r.thumb_sha256);
      }
      return { removed: rows.length, unused: [...shas].filter((s) => !this.referenced(s)) };
    });
  }

  /** Whether any row still uses this content hash, as a file or a thumbnail. */
  referenced(sha: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM attachments WHERE sha256 = ? OR thumb_sha256 = ? LIMIT 1').get(sha, sha);
  }
}
