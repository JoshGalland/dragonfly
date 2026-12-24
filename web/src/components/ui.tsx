import { For, Show, createEffect, createUniqueId, onCleanup, splitProps, type JSX, type ParentProps } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { ArrowDown, ArrowUp, BookOpen, Bot, Bug, ChevronDown, ChevronsUp, CircleAlert, Lightbulb, Minus, Rocket, Sparkles, X } from 'lucide-solid';
import { ApiError, type Priority, type Severity, type Status, type TicketType } from '../lib/api';
import { initials, label, timeLeft } from '../lib/format';
import { dismissToast, toasts } from '../lib/store';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

// ------------------------------------------------------------------ buttons

type BtnVariant = 'primary' | 'secondary' | 'plain' | 'danger';
const BTN: Record<BtnVariant, string> = {
  primary: 'bg-accent text-on-accent hover:bg-accent-hover shadow-sm',
  secondary: 'bg-fill text-ink hover:bg-fill-strong',
  plain: 'text-accent-text hover:bg-accent-soft',
  danger: 'text-danger hover:bg-danger-soft',
};

export function Button(
  props: JSX.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md'; icon?: JSX.Element; busy?: boolean },
) {
  const [own, rest] = splitProps(props, ['variant', 'size', 'icon', 'busy', 'class', 'children', 'type']);
  return (
    <button
      type={own.type ?? 'button'}
      class={cx(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap select-none',
        'transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50',
        own.size === 'sm' ? 'h-8 px-3 text-[13px]' : 'h-10 px-4 text-[15px]',
        BTN[own.variant ?? 'secondary'],
        own.class,
      )}
      aria-busy={own.busy ? 'true' : undefined}
      {...rest}
      disabled={rest.disabled || own.busy}
    >
      <Show when={own.busy} fallback={own.icon}>
        <Spinner class="size-4" />
      </Show>
      {own.children}
    </button>
  );
}

export function Spinner(props: { class?: string }) {
  return (
    <svg class={cx('animate-spin', props.class ?? 'size-5')} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.2" stroke-width="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="3" stroke-linecap="round" />
    </svg>
  );
}

// ------------------------------------------------------------------ badges

const STATUS_STYLE: Record<Status, { pill: string; dot: string }> = {
  new: { pill: 'bg-slate-100 text-slate-700 dark:bg-slate-400/15 dark:text-slate-300', dot: 'bg-slate-400' },
  feedback: { pill: 'bg-violet-50 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300', dot: 'bg-violet-500' },
  acknowledged: { pill: 'bg-teal-50 text-teal-800 dark:bg-teal-400/15 dark:text-teal-300', dot: 'bg-teal-500' },
  confirmed: { pill: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300', dot: 'bg-indigo-500' },
  assigned: { pill: 'bg-sky-50 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300', dot: 'bg-sky-500' },
  review: { pill: 'bg-orange-50 text-orange-800 dark:bg-orange-400/15 dark:text-orange-300', dot: 'bg-orange-500' },
  resolved: { pill: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300', dot: 'bg-emerald-500' },
  closed: { pill: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-400/15 dark:text-zinc-400', dot: 'bg-zinc-400' },
};
export const statusDot = (s: Status) => STATUS_STYLE[s]?.dot ?? 'bg-zinc-400';

export function StatusPill(props: { status: Status; class?: string }) {
  return (
    <span
      class={cx(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap',
        STATUS_STYLE[props.status]?.pill,
        props.class,
      )}
    >
      <span class={cx('size-1.5 rounded-full', statusDot(props.status))} aria-hidden="true" />
      {label(props.status)}
    </span>
  );
}

/** Each ticket type's icon and icon colour; the badge itself stays neutral so it never competes with status or severity. */
const TYPE_STYLE: Record<TicketType, { icon: typeof Bug; tone: string }> = {
  bug: { icon: Bug, tone: 'text-rose-600 dark:text-rose-300' },
  feature: { icon: Sparkles, tone: 'text-violet-600 dark:text-violet-300' },
  suggestion: { icon: Lightbulb, tone: 'text-amber-600 dark:text-amber-300' },
  documentation: { icon: BookOpen, tone: 'text-sky-600 dark:text-sky-300' },
  release: { icon: Rocket, tone: 'text-emerald-600 dark:text-emerald-300' },
};
export function TypeIcon(props: { type: TicketType; class?: string }) {
  const s = () => TYPE_STYLE[props.type] ?? TYPE_STYLE.bug;
  return <Dynamic component={s().icon} class={cx('shrink-0', s().tone, props.class ?? 'size-3.5')} aria-hidden="true" />;
}
export function TypeBadge(props: { type: TicketType; quiet?: boolean }) {
  return (
    <span
      class={cx('inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap', props.quiet ? 'text-ink-2' : 'bg-fill text-ink-2')}
      title={`Type: ${label(props.type)}`}
      data-type={props.type}
    >
      <TypeIcon type={props.type} />
      {label(props.type)}
    </span>
  );
}

const SEV_HIGH = new Set<Severity>(['block', 'crash']);
export function SeverityBadge(props: { severity: Severity; quiet?: boolean }) {
  const high = () => SEV_HIGH.has(props.severity);
  const mid = () => props.severity === 'major';
  return (
    <span
      class={cx(
        'inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap',
        high()
          ? 'bg-rose-50 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300'
          : mid()
            ? 'bg-amber-50 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300'
            : props.quiet
              ? 'text-ink-3'
              : 'bg-fill text-ink-2',
      )}
      title={`Severity: ${label(props.severity)}`}
    >
      <Show when={high()}>
        <CircleAlert class="size-3.5" aria-hidden="true" />
      </Show>
      {label(props.severity)}
    </span>
  );
}

export function PriorityBadge(props: { priority: Priority; withLabel?: boolean }) {
  const Icon = () => {
    switch (props.priority) {
      case 'immediate':
      case 'urgent':
        return <ChevronsUp class="size-4" aria-hidden="true" />;
      case 'high':
        return <ArrowUp class="size-3.5" aria-hidden="true" />;
      case 'low':
      case 'none':
        return <ArrowDown class="size-3.5" aria-hidden="true" />;
      default:
        return <Minus class="size-3.5" aria-hidden="true" />;
    }
  };
  const tone = () =>
    props.priority === 'immediate' || props.priority === 'urgent'
      ? 'text-rose-700 dark:text-rose-300'
      : props.priority === 'high'
        ? 'text-amber-800 dark:text-amber-300'
        : 'text-ink-3';
  return (
    <span class={cx('inline-flex h-6 items-center gap-0.5 text-xs font-medium whitespace-nowrap', tone())} title={`Priority: ${label(props.priority)}`}>
      <Icon />
      <Show when={props.withLabel !== false} fallback={<span class="sr-only">Priority {label(props.priority)}</span>}>
        {label(props.priority)}
      </Show>
    </span>
  );
}

const AVATAR_TONES = [
  'bg-sky-100 text-sky-800 dark:bg-sky-400/20 dark:text-sky-200',
  'bg-indigo-100 text-indigo-800 dark:bg-indigo-400/20 dark:text-indigo-200',
  'bg-teal-100 text-teal-800 dark:bg-teal-400/20 dark:text-teal-200',
  'bg-violet-100 text-violet-800 dark:bg-violet-400/20 dark:text-violet-200',
  'bg-slate-200 text-slate-800 dark:bg-slate-400/20 dark:text-slate-200',
  'bg-cyan-100 text-cyan-800 dark:bg-cyan-400/20 dark:text-cyan-200',
];
const tone = (s: string) => AVATAR_TONES[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR_TONES.length];

export function Avatar(props: { name: string | null | undefined; agent?: boolean; size?: 'sm' | 'md'; class?: string }) {
  return (
    <span
      class={cx(
        'relative inline-flex shrink-0 items-center justify-center rounded-full font-semibold',
        props.size === 'md' ? 'size-9 text-[13px]' : 'size-7 text-[11px]',
        props.name ? tone(props.name) : 'border border-dashed border-line-strong text-ink-3',
        props.class,
      )}
      title={props.name ?? 'Unassigned'}
      aria-label={props.name ? `${props.name}${props.agent ? ' (agent)' : ''}` : 'Unassigned'}
      role="img"
    >
      <Show when={props.agent} fallback={props.name ? initials(props.name) : ''}>
        <Bot class={props.size === 'md' ? 'size-4.5' : 'size-4'} aria-hidden="true" />
      </Show>
    </span>
  );
}

export function ClaimBadge(props: { claim: { holder: string; expires_at: string }; now?: number }) {
  return (
    <span
      class="inline-flex h-6 items-center gap-1 rounded-full bg-accent-soft px-2 text-xs font-medium whitespace-nowrap text-accent-text"
      title={`Claimed by ${props.claim.holder}`}
    >
      <Bot class="size-3.5" aria-hidden="true" />
      <span>
        {props.claim.holder} · {timeLeft(props.claim.expires_at, props.now)}
      </span>
    </span>
  );
}

export function Tag(props: { name: string; onClick?: () => void }) {
  const cls = 'inline-flex h-6 items-center rounded-full bg-fill px-2 text-xs text-ink-2';
  return (
    <Show when={props.onClick} fallback={<span class={cls}>#{props.name}</span>}>
      <button type="button" class={cx(cls, 'hover:bg-fill-strong')} onClick={props.onClick} title={`Show tickets tagged ${props.name}`}>
        #{props.name}
      </button>
    </Show>
  );
}

// ------------------------------------------------------------------ controls

export function Segmented<T extends string>(props: {
  options: readonly { value: T; label: string; count?: number }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
  class?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div role="radiogroup" aria-label={props.label} class={cx('inline-flex rounded-[10px] bg-fill p-0.5', props.class)}>
      <For each={props.options}>
        {(o) => (
          <button
            type="button"
            role="radio"
            aria-checked={props.value === o.value}
            onClick={() => props.onChange(o.value)}
            onKeyDown={(e) => {
              const i = props.options.findIndex((x) => x.value === props.value);
              const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
              if (!step) return;
              e.preventDefault();
              const next = props.options[(i + step + props.options.length) % props.options.length]!;
              props.onChange(next.value);
              (e.currentTarget.parentElement?.children[props.options.indexOf(next)] as HTMLElement | undefined)?.focus();
            }}
            tabIndex={props.value === o.value ? 0 : -1}
            class={cx(
              'flex-1 rounded-lg px-3 font-medium whitespace-nowrap transition-all duration-150',
              props.size === 'sm' ? 'h-7 text-[13px]' : 'h-8 text-[13px] sm:text-sm',
              props.value === o.value ? 'bg-raised text-ink shadow-sm ring-1 ring-line dark:bg-fill-strong' : 'text-ink-2 hover:text-ink',
            )}
          >
            {o.label}
            <Show when={o.count !== undefined}>
              <span class="ml-1 text-ink-3 tabular-nums">{o.count}</span>
            </Show>
          </button>
        )}
      </For>
    </div>
  );
}

/** A filter chip that is a native select underneath (works with keyboard and phone pickers). */
export function SelectChip(props: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (v: string) => void;
  icon?: JSX.Element;
}) {
  const active = () => props.value !== '';
  const current = () => props.options.find((o) => o.value === props.value)?.label;
  return (
    <label
      class={cx(
        'relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-full pr-2 pl-3 text-[13px] font-medium whitespace-nowrap transition-colors',
        'focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent',
        active() ? 'bg-accent-soft text-accent-text' : 'bg-surface text-ink-2 ring-1 ring-line hover:bg-fill',
      )}
    >
      {props.icon}
      <span>{active() ? current() : props.label}</span>
      <ChevronDown class="size-3.5 opacity-70" aria-hidden="true" />
      <select
        class="absolute inset-0 cursor-pointer opacity-0"
        aria-label={props.label}
        value={props.value}
        onChange={(e) => props.onChange(e.currentTarget.value)}
      >
        <For each={props.options}>
          {(o) => (
            <option value={o.value} selected={o.value === props.value}>
              {o.label}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}

const fieldBase =
  'w-full rounded-xl bg-fill px-3 text-[16px] sm:text-[15px] text-ink placeholder:text-ink-3 outline-none ring-1 ring-transparent transition focus:bg-surface focus:ring-2 focus:ring-accent';

export function Field(props: ParentProps<{ label: string; hint?: string; class?: string; id?: string; error?: string }>) {
  return (
    <div class={cx('flex flex-col gap-1.5', props.class)}>
      <label for={props.id} class="text-[13px] font-medium text-ink-2">
        {props.label}
      </label>
      {props.children}
      <Show when={props.error}>
        <p class="text-xs text-danger">{props.error}</p>
      </Show>
      <Show when={props.hint && !props.error}>
        <p class="text-xs text-ink-3">{props.hint}</p>
      </Show>
    </div>
  );
}

export function Input(props: JSX.InputHTMLAttributes<HTMLInputElement>) {
  const [own, rest] = splitProps(props, ['class']);
  return <input {...rest} class={cx(fieldBase, 'h-10', own.class)} />;
}

export function TextArea(props: JSX.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const [own, rest] = splitProps(props, ['class']);
  return <textarea {...rest} class={cx(fieldBase, 'min-h-24 resize-y py-2.5 leading-relaxed', own.class)} />;
}

export function Select(props: JSX.SelectHTMLAttributes<HTMLSelectElement> & { options: readonly { value: string; label: string }[] }) {
  const [own, rest] = splitProps(props, ['class', 'options']);
  return (
    <div class="relative">
      <select {...rest} class={cx(fieldBase, 'h-10 appearance-none pr-9', own.class)}>
        {/* selected per option: the select's own value is applied before its options exist */}
        <For each={own.options}>
          {(o) => (
            <option value={o.value} selected={o.value === rest.value}>
              {o.label}
            </option>
          )}
        </For>
      </select>
      <ChevronDown class="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
    </div>
  );
}

export const opts = (values: readonly string[], blank?: string) => [
  ...(blank !== undefined ? [{ value: '', label: blank }] : []),
  ...values.map((v) => ({ value: v, label: label(v) })),
];

// ------------------------------------------------------------------ layout pieces

export function Group(props: ParentProps<{ title?: string; footer?: JSX.Element; class?: string; action?: JSX.Element }>) {
  return (
    <section class={cx('flex flex-col gap-2', props.class)}>
      <Show when={props.title || props.action}>
        <div class="flex min-h-7 items-end justify-between gap-2 px-4">
          <h2 class="text-[13px] font-medium tracking-wide text-ink-3 uppercase">{props.title}</h2>
          {props.action}
        </div>
      </Show>
      <div class="overflow-hidden rounded-2xl bg-surface shadow-card ring-1 ring-line">
        <div class="divide-y divide-line">{props.children}</div>
      </div>
      <Show when={props.footer}>
        <p class="px-4 text-xs text-ink-3">{props.footer}</p>
      </Show>
    </section>
  );
}

export function Row(props: ParentProps<{ label: string; class?: string }>) {
  return (
    <div class={cx('flex min-h-11 items-center justify-between gap-4 px-4 py-2.5', props.class)}>
      <span class="shrink-0 text-[15px] text-ink-2">{props.label}</span>
      <span class="min-w-0 text-right text-[15px] break-words text-ink">{props.children}</span>
    </div>
  );
}

export function PageHeader(props: { title: JSX.Element; subtitle?: JSX.Element; actions?: JSX.Element; back?: JSX.Element; children?: JSX.Element; /** Show all of a long title; on a phone the header then scrolls away with the page. */ wrapTitle?: boolean }) {
  return (
    <header class={cx('top-0 z-20 -mx-4 border-b border-line bg-chrome px-4 pt-[max(env(safe-area-inset-top),0.75rem)] pb-3 backdrop-blur-xl backdrop-saturate-150 sm:-mx-8 sm:px-8 lg:pt-6', props.wrapTitle ? 'relative sm:sticky' : 'sticky')}>
      <Show when={props.back}>
        <div class="mb-1">{props.back}</div>
      </Show>
      <div class="flex items-end justify-between gap-3">
        <div class="min-w-0">
          <h1 class={cx('font-bold tracking-tight', props.wrapTitle ? 'text-[24px] leading-snug break-words sm:text-[28px]' : 'truncate text-[28px] leading-tight sm:text-[32px]')}>{props.title}</h1>
          <Show when={props.subtitle}>
            <p class="mt-0.5 truncate text-sm text-ink-3">{props.subtitle}</p>
          </Show>
        </div>
        <Show when={props.actions}>
          <div class="flex shrink-0 items-center gap-2">{props.actions}</div>
        </Show>
      </div>
      {props.children}
    </header>
  );
}

export function EmptyState(props: { icon: JSX.Element; title: string; body?: JSX.Element; action?: JSX.Element }) {
  return (
    <div class="flex flex-col items-center px-6 py-16 text-center">
      <div class="mb-4 flex size-14 items-center justify-center rounded-2xl bg-fill text-ink-3">{props.icon}</div>
      <p class="text-[17px] font-semibold">{props.title}</p>
      <Show when={props.body}>
        <p class="mt-1 max-w-sm text-[15px] text-ink-3">{props.body}</p>
      </Show>
      <Show when={props.action}>
        <div class="mt-5">{props.action}</div>
      </Show>
    </div>
  );
}

export function ErrorBox(props: { error: unknown; class?: string; action?: JSX.Element }) {
  const e = () => props.error;
  const msg = () => (e() instanceof Error ? (e() as Error).message : String(e()));
  const hint = () => (e() instanceof ApiError ? (e() as ApiError).hint : undefined);
  return (
    <div role="alert" class={cx('flex gap-3 rounded-2xl bg-danger-soft px-4 py-3 text-[15px]', props.class)}>
      <CircleAlert class="mt-0.5 size-5 shrink-0 text-danger" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <p class="font-medium text-ink">{msg()}</p>
        <Show when={hint()}>
          <p class="mt-0.5 text-sm text-ink-2">{hint()}</p>
        </Show>
        <Show when={props.action}>
          <div class="mt-2">{props.action}</div>
        </Show>
      </div>
    </div>
  );
}

export function Skeleton(props: { rows?: number }) {
  return (
    <div class="overflow-hidden rounded-2xl bg-surface ring-1 ring-line" aria-busy="true" aria-label="Loading">
      <For each={Array.from({ length: props.rows ?? 5 })}>
        {() => (
          <div class="flex items-center gap-3 border-b border-line px-4 py-4 last:border-0">
            <div class="h-3 w-12 animate-pulse rounded bg-fill" />
            <div class="h-3 flex-1 animate-pulse rounded bg-fill" />
            <div class="size-7 animate-pulse rounded-full bg-fill" />
          </div>
        )}
      </For>
    </div>
  );
}

// ------------------------------------------------------------------ sheet

/** Bottom sheet on phones, centred sheet on wider screens. Built on <dialog> for focus trapping and Escape. */
export function Sheet(props: ParentProps<{ open: boolean; onClose: () => void; title: string; footer?: JSX.Element; wide?: boolean }>) {
  let ref!: HTMLDialogElement;
  const titleId = createUniqueId();
  createEffect(() => {
    if (props.open && !ref.open) ref.showModal();
    else if (!props.open && ref.open) ref.close();
  });
  onCleanup(() => ref?.open && ref.close());
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => props.open && props.onClose()}
      onClick={(e) => e.target === ref && props.onClose()}
      class={cx(
        'm-0 mt-auto max-h-[92dvh] w-full max-w-none overflow-hidden rounded-t-[22px] bg-raised p-0 text-ink shadow-sheet',
        'sm:m-auto sm:max-h-[86dvh] sm:rounded-[22px]',
        props.wide ? 'sm:max-w-2xl' : 'sm:max-w-lg',
        'transition-[translate,opacity,display,overlay] transition-discrete duration-300 ease-out-soft',
        'starting:open:translate-y-8 starting:open:opacity-0 sm:starting:open:translate-y-3',
      )}
    >
      <Show when={props.open}>
        <div class="flex max-h-[inherit] flex-col">
          <div class="mx-auto mt-2 h-1 w-9 rounded-full bg-line-strong sm:hidden" aria-hidden="true" />
          <div class="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <h2 id={titleId} class="text-[17px] font-semibold">
              {props.title}
            </h2>
            <button type="button" onClick={props.onClose} class="rounded-full p-1.5 text-ink-3 hover:bg-fill" aria-label="Close">
              <X class="size-5" aria-hidden="true" />
            </button>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">{props.children}</div>
          <Show when={props.footer}>
            <div class="flex justify-end gap-2 border-t border-line px-5 py-3 pb-[max(env(safe-area-inset-bottom),0.75rem)]">{props.footer}</div>
          </Show>
        </div>
      </Show>
    </dialog>
  );
}

export function Toaster() {
  return (
    <div
      class="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-50 flex flex-col items-center gap-2 px-4 lg:bottom-6"
      aria-live="polite"
    >
      <For each={toasts()}>
        {(t) => (
          <div
            role={t.tone === 'error' ? 'alert' : 'status'}
            class={cx(
              'pointer-events-auto flex max-w-md items-center gap-3 rounded-2xl px-4 py-2.5 text-sm font-medium shadow-sheet ring-1 ring-line backdrop-blur-xl',
              'transition duration-300 ease-out-soft starting:translate-y-2 starting:opacity-0',
              t.tone === 'error' ? 'bg-danger-soft text-ink' : 'bg-raised/95 text-ink',
            )}
          >
            <span class="min-w-0 flex-1">{t.text}</span>
            <button type="button" class="rounded-full p-0.5 text-ink-3 hover:text-ink" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
              <X class="size-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </For>
    </div>
  );
}
