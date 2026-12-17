// Attachments: types, uploads (with progress) and helpers shared by chat and issue pages.
import { createSignal } from 'solid-js';
import { ApiError, api, enc } from './api';
import { currentToken, handleUnauthorized } from './auth';

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  mime: string;
  kind: 'image' | 'text' | 'file';
  width: number | null;
  height: number | null;
  uploader: string;
  created_at: string;
  attached_to: { message_id: number } | { issue: string; note_id: number | null } | null;
  /** Signed, short-lived (about an hour): images open inline, other files download. */
  url: string;
  thumb_url: string | null;
  expires_at: string;
  content_url: string;
}

export interface UploadLimits {
  max_bytes: number;
  max_per_message: number;
}

const [limits, setLimits] = createSignal<UploadLimits | null>(null);
let limitsLoading: Promise<void> | null = null;
/** The server's upload limits (null until loaded, or when uploads are off). */
export function uploadLimits() {
  limitsLoading ??= fetch('/api/v1/auth/config')
    .then((r) => r.json())
    .then((c) => setLimits(c.uploads ?? null))
    .catch(() => setLimits(null));
  return limits();
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** Fresh signed URLs for an attachment (they expire after about an hour). */
export const refreshAttachment = (id: string) => api.get<Attachment>(`/attachments/${enc(id)}`);
export const hideAttachment = (id: string, hidden = true) => api.post<unknown>(`/attachments/${enc(id)}/hide`, { hidden });

export interface UploadHandle {
  promise: Promise<Attachment>;
  abort: () => void;
}

/** Upload one file as the raw request body, reporting progress (0..1). XHR, because fetch can't report upload progress. */
export function uploadFile(file: File, onProgress: (fraction: number) => void): UploadHandle {
  let xhr: XMLHttpRequest | null = null;
  let aborted = false;
  const send = (token: string | null, retried: boolean): Promise<Attachment> =>
    new Promise((resolve, reject) => {
      const x = (xhr = new XMLHttpRequest());
      x.open('POST', `/api/v1/attachments?filename=${enc(file.name || 'pasted-image')}`);
      if (token) x.setRequestHeader('Authorization', `Bearer ${token}`);
      x.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      x.setRequestHeader('Accept', 'application/json');
      x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      x.onerror = () => reject(new ApiError(0, 'NETWORK', "Couldn't reach Dragonfly", 'Check your connection and try again.'));
      x.onabort = () => reject(new ApiError(0, 'ABORTED', 'Upload cancelled'));
      x.onload = async () => {
        let json: any = null;
        try {
          json = JSON.parse(x.responseText);
        } catch {
          // not JSON (a proxy error page)
        }
        if (x.status === 401 && token && !retried && (await handleUnauthorized())) return resolve(send(await currentToken(), true));
        if (x.status >= 200 && x.status < 300) return resolve(json as Attachment);
        const e = json?.error ?? {};
        reject(new ApiError(x.status, e.code ?? `HTTP_${x.status}`, e.message ?? (x.status === 413 ? 'That file is too large' : `Upload failed (${x.status})`), e.hint, e.field));
      };
      x.send(file);
    });
  const promise = currentToken().then((t) => {
    if (aborted) throw new ApiError(0, 'ABORTED', 'Upload cancelled');
    return send(t, false);
  });
  return {
    promise,
    abort: () => {
      aborted = true;
      xhr?.abort();
    },
  };
}

/** A file being uploaded from a composer or form. */
export interface PendingUpload {
  key: string;
  name: string;
  size: number;
  isImage: boolean;
  progress: number;
  status: 'uploading' | 'done' | 'failed';
  error?: string;
  attachment?: Attachment;
  abort?: () => void;
}

/**
 * Uploads for one composer: add files (picker, paste, drop), watch progress, remove before sending. Files upload as
 * soon as they're added; `ready()` lists the finished ones to send as attachment_ids.
 */
export function createUploads(max = () => uploadLimits()?.max_per_message ?? 10) {
  const [items, setItems] = createSignal<PendingUpload[]>([]);
  const patch = (key: string, p: Partial<PendingUpload>) => setItems((list) => list.map((x) => (x.key === key ? { ...x, ...p } : x)));
  const add = (files: Iterable<File>): string | null => {
    let problem: string | null = null;
    const limit = uploadLimits();
    for (const f of files) {
      if (items().length >= max()) {
        problem = `At most ${max()} files per message`;
        break;
      }
      if (limit && f.size > limit.max_bytes) {
        problem = `${f.name || 'That file'} is larger than ${formatBytes(limit.max_bytes)}`;
        continue;
      }
      if (f.size === 0) {
        problem = `${f.name || 'That file'} is empty`;
        continue;
      }
      const key = crypto.randomUUID();
      const h = uploadFile(f, (p) => patch(key, { progress: p }));
      setItems((list) => [...list, { key, name: f.name || 'pasted-image.png', size: f.size, isImage: /^image\//.test(f.type), progress: 0, status: 'uploading', abort: h.abort }]);
      h.promise.then(
        (a) => patch(key, { status: 'done', progress: 1, attachment: a, abort: undefined }),
        (e) => {
          if (e instanceof ApiError && e.code === 'ABORTED') return;
          patch(key, { status: 'failed', error: e instanceof Error ? e.message : String(e), abort: undefined });
        },
      );
    }
    return problem;
  };
  const remove = (key: string) => {
    items().find((x) => x.key === key)?.abort?.();
    setItems((list) => list.filter((x) => x.key !== key));
  };
  return {
    items,
    add,
    remove,
    clear: () => setItems([]),
    busy: () => items().some((x) => x.status === 'uploading'),
    failed: () => items().some((x) => x.status === 'failed'),
    ready: () => items().flatMap((x) => (x.status === 'done' && x.attachment ? [x.attachment] : [])),
  };
}
export type Uploads = ReturnType<typeof createUploads>;

/** Files from a paste or drop (images pasted from the clipboard come as files too). */
export function filesFrom(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const out = [...dt.files];
  if (!out.length) for (const item of dt.items) if (item.kind === 'file') { const f = item.getAsFile(); if (f) out.push(f); }
  return out;
}
