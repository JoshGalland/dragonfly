// Attachments in the UI: thumbnails and file cards on messages, issues and notes, a full-size viewer, and the upload
// tray, buttons and drop handling used by the chat composer and the issue page.
import { For, Show, createMemo, createSignal, createUniqueId, onCleanup } from 'solid-js';
import { createStore } from 'solid-js/store';
import { Camera, ChevronLeft, ChevronRight, CircleAlert, Download, File as FileIcon, FileText, Image as ImageIcon, Paperclip, Trash2, X } from 'lucide-solid';
import { formatBytes, hideAttachment, refreshAttachment, type Attachment, type Uploads } from '../lib/attachments';
import { cx, Spinner } from './ui';
import { toast } from '../lib/store';

// ------------------------------------------------------------------ signed URLs that refresh

/** Attachments refetched after their signed URLs expired, by id; every view of the attachment picks them up. */
const [fresh, setFresh] = createStore<Record<string, Attachment>>({});
const refreshing = new Map<string, number>();

/** The newest copy of an attachment we have (its URLs may have been refreshed). */
const current = (a: Attachment) => fresh[a.id] ?? a;

/** An <img> or link failed: fetch fresh signed URLs, at most once a minute per attachment. */
async function renew(a: Attachment) {
  const last = refreshing.get(a.id) ?? 0;
  if (Date.now() - last < 60_000) return;
  refreshing.set(a.id, Date.now());
  try {
    setFresh(a.id, await refreshAttachment(a.id));
  } catch {
    // hidden or gone: leave it
  }
}

/** Before following a download link, swap in fresh URLs if the current ones are about to expire. */
function linkFor(a: Attachment, download: boolean) {
  const c = current(a);
  return download ? `${c.url}&download=1` : c.url;
}
const nearlyExpired = (a: Attachment) => Date.parse(current(a).expires_at) - Date.now() < 60_000;

// ------------------------------------------------------------------ listing

function FileKindIcon(props: { a: Attachment; class?: string }) {
  return (
    <Show when={props.a.kind === 'text'} fallback={<FileIcon class={props.class} aria-hidden="true" />}>
      <FileText class={props.class} aria-hidden="true" />
    </Show>
  );
}

/**
 * Attachments of a message, issue or note: images as a grid of thumbnails that open full size, other files as
 * cards with a download link. `canHide` shows a remove button for files this person may remove.
 */
export function AttachmentList(props: { items: readonly Attachment[] | undefined; canHide?: (a: Attachment) => boolean; onHidden?: (a: Attachment) => void; class?: string }) {
  const images = createMemo(() => (props.items ?? []).filter((a) => a.kind === 'image' && a.thumb_url));
  const files = createMemo(() => (props.items ?? []).filter((a) => !(a.kind === 'image' && a.thumb_url)));
  const [open, setOpen] = createSignal<number | null>(null);
  const remove = async (a: Attachment) => {
    if (!window.confirm(`Remove ${a.filename}? It will be hidden from everyone (an administrator can still restore it).`)) return;
    try {
      await hideAttachment(a.id);
      props.onHidden?.(a);
      toast(`Removed ${a.filename}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };
  return (
    <Show when={props.items?.length}>
      <div class={cx('mt-1.5 flex flex-col gap-1.5', props.class)} data-attachments>
        <Show when={images().length}>
          <ul class={cx('grid max-w-md gap-1.5', images().length === 1 ? 'grid-cols-1' : 'grid-cols-2 sm:grid-cols-3')} aria-label="Images">
            <For each={images()}>
              {(a, i) => (
                <li class="group/att relative">
                  <button
                    type="button"
                    class={cx(
                      'block w-full overflow-hidden rounded-xl bg-fill ring-1 ring-line transition hover:ring-line-strong focus-visible:ring-2 focus-visible:ring-accent',
                      images().length === 1 ? 'max-w-xs' : 'aspect-square',
                    )}
                    aria-label={`Open ${a.filename}`}
                    onClick={() => setOpen(i())}
                  >
                    <img
                      src={current(a).thumb_url!}
                      alt={a.filename}
                      loading="lazy"
                      decoding="async"
                      width={a.width ?? undefined}
                      height={a.height ?? undefined}
                      class={cx('block h-auto w-full', images().length === 1 ? 'max-h-72 object-contain' : 'h-full object-cover')}
                      onError={() => void renew(a)}
                    />
                  </button>
                  <Show when={props.canHide?.(a)}>
                    <RemoveButton a={a} onRemove={remove} class="absolute top-1 right-1" />
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={files().length}>
          <ul class="flex max-w-md flex-col gap-1.5" aria-label="Files">
            <For each={files()}>
              {(a) => (
                <li class="group/att flex items-center gap-3 rounded-xl bg-surface px-3 py-2 ring-1 ring-line">
                  <span class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-fill text-ink-2">
                    <FileKindIcon a={a} class="size-4.5" />
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-[14px] font-medium text-ink" title={a.filename}>
                      {a.filename}
                    </span>
                    <span class="block text-xs text-ink-3">{formatBytes(a.size)}</span>
                  </span>
                  <a
                    href={linkFor(a, true)}
                    download={a.filename}
                    class="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-2 hover:bg-fill hover:text-ink"
                    aria-label={`Download ${a.filename}`}
                    title="Download"
                    onPointerDown={() => nearlyExpired(a) && void renew(a)}
                  >
                    <Download class="size-4.5" aria-hidden="true" />
                  </a>
                  <Show when={props.canHide?.(a)}>
                    <RemoveButton a={a} onRemove={remove} />
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={open() !== null}>
          <Lightbox images={images()} index={open()!} onIndex={setOpen} onClose={() => setOpen(null)} />
        </Show>
      </div>
    </Show>
  );
}

function RemoveButton(props: { a: Attachment; onRemove: (a: Attachment) => void; class?: string }) {
  return (
    <button
      type="button"
      class={cx(
        'flex size-7 shrink-0 items-center justify-center rounded-lg bg-raised/90 text-ink-3 ring-1 ring-line transition hover:text-danger',
        'opacity-100 sm:opacity-0 sm:group-hover/att:opacity-100 sm:group-focus-within/att:opacity-100',
        props.class,
      )}
      aria-label={`Remove ${props.a.filename}`}
      title="Remove"
      onClick={() => props.onRemove(props.a)}
    >
      <Trash2 class="size-3.5" aria-hidden="true" />
    </button>
  );
}

/** Full-size images in a modal dialog: Escape closes, arrow keys move between images. */
function Lightbox(props: { images: Attachment[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  let ref!: HTMLDialogElement;
  const titleId = createUniqueId();
  const a = () => props.images[Math.min(props.index, props.images.length - 1)]!;
  const many = () => props.images.length > 1;
  const go = (step: number) => props.onIndex((props.index + step + props.images.length) % props.images.length);
  const [loaded, setLoaded] = createSignal(false);
  const attach = (el: HTMLDialogElement) => {
    ref = el;
    queueMicrotask(() => el.isConnected && !el.open && el.showModal());
  };
  onCleanup(() => ref?.open && ref.close());
  return (
    <dialog
      ref={attach}
      aria-labelledby={titleId}
      class="m-0 h-dvh max-h-none w-screen max-w-none bg-black/90 p-0 text-white backdrop:bg-black/70"
      onClose={props.onClose}
      onClick={(e) => e.target === e.currentTarget && ref.close()}
      onKeyDown={(e) => {
        if (!many()) return;
        if (e.key === 'ArrowRight') (e.preventDefault(), setLoaded(false), go(1));
        else if (e.key === 'ArrowLeft') (e.preventDefault(), setLoaded(false), go(-1));
      }}
    >
      <div class="flex h-full flex-col">
        <div class="flex items-center gap-2 px-3 py-2 pt-[max(env(safe-area-inset-top),0.5rem)]">
          <h2 id={titleId} class="min-w-0 flex-1 truncate text-[15px] font-medium">
            {a().filename}
            <Show when={many()}>
              <span class="ml-2 text-white/60 tabular-nums">
                {props.index + 1} / {props.images.length}
              </span>
            </Show>
          </h2>
          <a
            href={linkFor(a(), true)}
            download={a().filename}
            class="flex size-10 items-center justify-center rounded-full text-white/80 hover:bg-white/10 hover:text-white"
            aria-label={`Download ${a().filename}`}
            title="Download"
          >
            <Download class="size-5" aria-hidden="true" />
          </a>
          <button type="button" class="flex size-10 items-center justify-center rounded-full text-white/80 hover:bg-white/10 hover:text-white" aria-label="Close" onClick={() => ref.close()} autofocus>
            <X class="size-5.5" aria-hidden="true" />
          </button>
        </div>
        <div class="relative flex min-h-0 flex-1 items-center justify-center px-2 pb-[max(env(safe-area-inset-bottom),0.75rem)]" onClick={(e) => e.target === e.currentTarget && ref.close()}>
          <Show when={!loaded()}>
            <Spinner class="absolute text-white/70" />
          </Show>
          <img
            src={current(a()).url}
            alt={a().filename}
            class="max-h-full max-w-full object-contain"
            onLoad={() => setLoaded(true)}
            onError={() => void renew(a())}
          />
          <Show when={many()}>
            <button
              type="button"
              class="absolute top-1/2 left-2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70"
              aria-label="Previous image"
              onClick={() => (setLoaded(false), go(-1))}
            >
              <ChevronLeft class="size-6" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="absolute top-1/2 right-2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70"
              aria-label="Next image"
              onClick={() => (setLoaded(false), go(1))}
            >
              <ChevronRight class="size-6" aria-hidden="true" />
            </button>
          </Show>
        </div>
      </div>
    </dialog>
  );
}

// ------------------------------------------------------------------ uploading

/** Files being sent with a message or note: name, progress, and a remove button. */
export function UploadTray(props: { uploads: Uploads; class?: string }) {
  return (
    <Show when={props.uploads.items().length}>
      <ul class={cx('flex flex-wrap gap-1.5', props.class)} aria-label="Attachments to send">
        <For each={props.uploads.items()}>
          {(u) => (
            <li
              class={cx(
                'relative flex max-w-60 items-center gap-2 overflow-hidden rounded-xl bg-surface py-1.5 pr-1 pl-2 text-[13px] ring-1',
                u.status === 'failed' ? 'ring-danger/60' : 'ring-line',
              )}
              data-upload={u.status}
            >
              <Show when={u.status === 'done' && u.attachment?.thumb_url} fallback={
                <span class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill text-ink-2">
                  <Show when={u.status === 'failed'} fallback={u.isImage ? <ImageIcon class="size-4" aria-hidden="true" /> : <FileIcon class="size-4" aria-hidden="true" />}>
                    <CircleAlert class="size-4 text-danger" aria-hidden="true" />
                  </Show>
                </span>
              }>
                <img src={u.attachment!.thumb_url!} alt={u.name} class="size-8 shrink-0 rounded-lg object-cover" />
              </Show>
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium text-ink" title={u.name}>
                  {u.name}
                </span>
                <span class={cx('block truncate text-[11px]', u.status === 'failed' ? 'text-danger' : 'text-ink-3')}>
                  {u.status === 'failed' ? u.error : u.status === 'uploading' ? `Uploading ${Math.round(u.progress * 100)}%` : formatBytes(u.size)}
                </span>
              </span>
              <button
                type="button"
                class="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-3 hover:bg-fill hover:text-ink"
                aria-label={`Remove ${u.name}`}
                onClick={() => props.uploads.remove(u.key)}
              >
                <X class="size-4" aria-hidden="true" />
              </button>
              <Show when={u.status === 'uploading'}>
                <span class="absolute inset-x-0 bottom-0 h-0.5 bg-fill" aria-hidden="true">
                  <span class="block h-full bg-accent transition-[width]" style={{ width: `${Math.round(u.progress * 100)}%` }} />
                </span>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

/**
 * The paperclip (any file; on a phone this also offers the camera and photo library) and, on touch screens, a
 * camera button that opens the camera directly.
 */
export function AttachButtons(props: { onFiles: (files: File[]) => void; disabled?: boolean; class?: string; size?: 'sm' | 'md' }) {
  let any!: HTMLInputElement;
  let camera!: HTMLInputElement;
  const touch = window.matchMedia('(pointer: coarse)').matches;
  const pick = (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])];
    input.value = '';
    if (files.length) props.onFiles(files);
  };
  const btn = cx(
    'flex shrink-0 items-center justify-center rounded-full text-ink-2 transition hover:bg-fill-strong hover:text-ink disabled:opacity-40',
    props.size === 'sm' ? 'size-8' : 'size-8',
  );
  return (
    <span class={cx('flex items-center', props.class)}>
      <input ref={any} type="file" multiple class="sr-only" tabIndex={-1} aria-hidden="true" data-testid="attach-input" onChange={() => pick(any)} />
      <button type="button" class={btn} aria-label="Attach files" title="Attach files" disabled={props.disabled} onClick={() => any.click()}>
        <Paperclip class="size-4.5" aria-hidden="true" />
      </button>
      <Show when={touch}>
        <input ref={camera} type="file" accept="image/*" capture="environment" class="sr-only" tabIndex={-1} aria-hidden="true" onChange={() => pick(camera)} />
        <button type="button" class={btn} aria-label="Take a photo" title="Take a photo" disabled={props.disabled} onClick={() => camera.click()}>
          <Camera class="size-4.5" aria-hidden="true" />
        </button>
      </Show>
    </span>
  );
}

/** Handlers that accept files dragged onto an element; `over()` is true while a file is held over it. */
export function createDropTarget(onFiles: (files: File[]) => void) {
  const [over, setOver] = createSignal(false);
  let depth = 0;
  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  type H = (e: DragEvent) => void;
  const handlers: { onDragEnter: H; onDragOver: H; onDragLeave: H; onDrop: H } = {
    onDragEnter: (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      setOver(true);
    },
    onDragOver: (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setOver(false);
    },
    onDrop: (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(false);
      const files = [...(e.dataTransfer?.files ?? [])];
      if (files.length) onFiles(files);
    },
  };
  return { over, handlers };
}
