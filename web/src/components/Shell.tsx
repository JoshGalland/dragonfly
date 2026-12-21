import { For, Show, onMount, type ParentProps } from 'solid-js';
import { A, useLocation } from '@solidjs/router';
import { Activity, BookOpen, Bot, Brain, Factory as FactoryIcon, FolderKanban, GitPullRequest, Inbox, LayoutList, MessagesSquare, Plus, Sparkles, SquareKanban, UserRound } from 'lucide-solid';
import { store } from '../lib/store';
import { chat } from '../lib/chatStore';
import { waiting } from '../lib/waiting';
import { Avatar, Toaster, cx } from './ui';
import { Logo } from './Logo';

const NAV = [
  { href: '/', label: 'Tickets', icon: LayoutList, match: (p: string) => p === '/' || p.startsWith('/issues') },
  { href: '/board', label: 'Board', icon: SquareKanban, match: (p: string) => p.startsWith('/board') },
  // Phones reach the Factory view from the Board (the tab bar is full).
  { href: '/factory', label: 'Factory', icon: FactoryIcon, match: (p: string) => p.startsWith('/factory'), desktopOnly: true },
  // Phones reach Runs from an issue's Agent runs section and the Factory (the tab bar is full).
  { href: '/runs', label: 'Runs', icon: Bot, match: (p: string) => p.startsWith('/runs'), desktopOnly: true },
  // Phones reach Git from the Board (the tab bar is full).
  { href: '/git', label: 'Git', icon: GitPullRequest, match: (p: string) => p.startsWith('/git'), desktopOnly: true },
  { href: '/chat', label: 'Chat', icon: MessagesSquare, match: (p: string) => p.startsWith('/chat'), badge: true },
  // Phones reach it from the Account page (the tab bar is full).
  { href: '/waiting', label: 'Waiting on you', icon: Inbox, match: (p: string) => p.startsWith('/waiting'), waiting: true, desktopOnly: true },
  { href: '/projects', label: 'Projects', icon: FolderKanban, match: (p: string) => p.startsWith('/projects') },
  // The company brain (DF-55): entries, the space's skills and agreement, one search over everything.
  { href: '/brain', label: 'Brain', icon: Brain, match: (p: string) => p.startsWith('/brain') },
  // Phones reach Skills from the Projects page and the Brain's Skills section (the tab bar is full).
  { href: '/skills', label: 'Skills', icon: Sparkles, match: (p: string) => p.startsWith('/skills'), desktopOnly: true },
  { href: '/activity', label: 'Activity', icon: Activity, match: (p: string) => p.startsWith('/activity') },
  // The Zensical docs site (built from app-docs/) is a separate static site: a full page load, not a client route.
  { href: '/docs/', label: 'Docs', icon: BookOpen, match: (_p: string) => false, external: true, desktopOnly: true },
  { href: '/account', label: 'Account', icon: UserRound, match: (p: string) => p.startsWith('/account') },
];

/** Router link for app pages; a plain link for the docs site, which the server serves outside the app. */
function NavLink(props: ParentProps<{ href: string; external?: boolean; class?: string; 'aria-current'?: 'page' }>) {
  return (
    <Show
      when={props.external}
      fallback={
        <A href={props.href} class={props.class} aria-current={props['aria-current']}>
          {props.children}
        </A>
      }
    >
      {/* rel="external" stops the app router intercepting the click, so the browser loads the docs site. */}
      <a href={props.href} rel="external" class={props.class}>
        {props.children}
      </a>
    </Show>
  );
}

/** Chat's nav badge: a count of things addressed to me (mentions and unread DMs), else a dot for other unread messages. */
function chatBadge() {
  const t = chat.totals();
  const direct = t.mentions + t.dms;
  if (direct > 0) return { count: direct, label: `${direct} unread mentions and direct messages` };
  if (t.unread > 0) return { count: 0, label: `${t.unread} unread messages` };
  return null;
}

/** The number of things waiting on me (sign-offs, feedback, reviews, unread mentions). */
export function WaitingCount(props: { class?: string }) {
  return (
    <Show when={waiting.total() > 0}>
      <span class="sr-only">, {waiting.total()} waiting on you</span>
      <span
        class={cx(
          'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-fill-strong px-1 text-[11px] leading-none font-semibold text-ink tabular-nums',
          props.class ?? 'ml-auto',
        )}
        aria-hidden="true"
        data-testid="waiting-count"
      >
        {waiting.total() > 99 ? '99+' : waiting.total()}
      </span>
    </Show>
  );
}

function NavBadge(props: { phone?: boolean }) {
  return (
    <Show when={chatBadge()}>
      {(b) => (
        <>
        <span class="sr-only">, {b().label}</span>
        <Show
          when={b().count > 0}
          fallback={
            <span
              class={cx('size-2 rounded-full bg-accent', props.phone ? 'absolute top-0 -right-0.5 ring-2 ring-canvas' : 'ml-auto')}
              aria-hidden="true"
            />
          }
        >
          <span
            class={cx(
              'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[11px] leading-none font-semibold text-on-accent tabular-nums',
              props.phone ? 'absolute -top-1 left-1/2 ml-1.5 ring-2 ring-canvas' : 'ml-auto',
            )}
            aria-hidden="true"
          >
            {b().count > 99 ? '99+' : b().count}
          </span>
        </Show>
        </>
      )}
    </Show>
  );
}

export function Shell(props: ParentProps) {
  const loc = useLocation();
  onMount(() => void waiting.refresh());
  /** Chat lays itself out edge to edge at full viewport height. */
  const bare = () => loc.pathname === '/chat' || loc.pathname.startsWith('/chat/');
  return (
    <div class="min-h-dvh">
      <a href="#main" class="sr-only z-50 rounded-lg bg-surface px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
        Skip to content
      </a>

      {/* Desktop sidebar */}
      <aside class="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-line bg-chrome px-3 py-5 backdrop-blur-xl lg:flex">
        <A href="/" class="mb-6 flex items-center gap-2.5 rounded-xl px-2 py-1" aria-label="Dragonfly home">
          <Logo class="size-8" />
          <span class="text-[17px] font-semibold tracking-tight">Dragonfly</span>
        </A>
        <A
          href="/report"
          class="mb-5 flex h-10 items-center justify-center gap-1.5 rounded-full bg-accent text-[15px] font-medium text-on-accent shadow-sm transition-colors hover:bg-accent-hover"
        >
          <Plus class="size-4.5" aria-hidden="true" /> New ticket
        </A>
        <nav aria-label="Main" class="flex flex-col gap-0.5">
          <For each={NAV}>
            {(n) => (
              <NavLink
                external={n.external}
                href={n.href}
                aria-current={n.match(loc.pathname) ? 'page' : undefined}
                class={cx(
                  'flex h-9 items-center gap-3 rounded-[10px] px-3 text-[15px] transition-colors',
                  n.match(loc.pathname) ? 'bg-accent-soft font-medium text-accent-text' : 'text-ink-2 hover:bg-fill hover:text-ink',
                )}
              >
                <n.icon class="size-[18px]" aria-hidden="true" />
                {n.label}
                <Show when={n.badge}>
                  <NavBadge />
                </Show>
                <Show when={n.waiting}>
                  <WaitingCount />
                </Show>
              </NavLink>
            )}
          </For>
        </nav>
        <div class="mt-auto">
          <Show when={store.me()}>
            {(m) => (
              <A href="/account" class="flex items-center gap-2.5 rounded-xl px-2 py-2 hover:bg-fill">
                <Avatar name={m().username} agent={m().kind === 'agent'} />
                <span class="min-w-0">
                  <span class="block truncate text-sm font-medium">{m().display_name}</span>
                  <span class="block truncate text-xs text-ink-3">
                    {m().username}
                    {m().is_admin ? ' · admin' : ''}
                  </span>
                </span>
              </A>
            )}
          </Show>
        </div>
      </aside>

      <main id="main" class={bare() ? 'lg:ml-60' : 'px-4 pb-[calc(env(safe-area-inset-bottom)+6rem)] sm:px-8 lg:ml-60 lg:pb-12'}>
        <div class={bare() ? '' : 'mx-auto w-full max-w-6xl'}>{props.children}</div>
      </main>

      {/* Phone / tablet tab bar */}
      <nav
        aria-label="Main"
        class="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-chrome pb-[env(safe-area-inset-bottom)] backdrop-blur-xl backdrop-saturate-150 lg:hidden"
      >
        <div class="mx-auto flex max-w-xl">
          <For each={NAV.filter((n) => !n.desktopOnly)}>
            {(n) => (
              <NavLink
                external={n.external}
                href={n.href}
                aria-current={n.match(loc.pathname) ? 'page' : undefined}
                class={cx(
                  'flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors',
                  n.match(loc.pathname) ? 'text-accent-text' : 'text-ink-3 hover:text-ink',
                )}
              >
                <span class="relative">
                  <n.icon class="size-6" aria-hidden="true" stroke-width={n.match(loc.pathname) ? 2.2 : 1.8} />
                  <Show when={n.badge}>
                    <NavBadge phone />
                  </Show>
                </span>
                {n.label}
              </NavLink>
            )}
          </For>
        </div>
      </nav>
      <Toaster />
    </div>
  );
}
