// App-wide data: who I am, my projects and users, and toasts.
import { createResource, createRoot, createSignal } from 'solid-js';
import { api, ROLE_LEVEL, type Me, type ProjectSummary, type RoleName, type User } from './api';
import { signedIn } from './auth';
import { safe } from './resource';

export const store = createRoot(() => {
  const [me, { refetch: refetchMe }] = createResource(signedIn, () => api.get<Me>('/me'));
  const [projects, { refetch: refetchProjects }] = createResource(signedIn, () =>
    api.get<{ projects: ProjectSummary[] }>('/projects').then((r) => r.projects),
  );
  const [users] = createResource(signedIn, () => api.get<{ users: User[] }>('/users').then((r) => r.users));
  return { me: safe(me), refetchMe, projects: safe(projects), refetchProjects, users: safe(users) };
});

/** My role on a project ("admin" for administrators); undefined when I'm not a member. */
export function roleOn(project: string | undefined): RoleName | undefined {
  const m = store.me();
  if (!m || !project) return undefined;
  if (m.is_admin) return 'admin';
  return m.projects.find((p) => p.key === project)?.role;
}

export function can(project: string | undefined, min: RoleName): boolean {
  const m = store.me();
  const r = roleOn(project);
  return !!m && !!r && m.scopes.includes('write') && ROLE_LEVEL[r] >= ROLE_LEVEL[min];
}

export const canWrite = () => !!store.me()?.scopes.includes('write');

// ------------------------------------------------------------------ toasts
export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'success';
}
const [toasts, setToasts] = createSignal<Toast[]>([]);
let nextId = 1;
export { toasts };
export function toast(text: string, tone: Toast['tone'] = 'success') {
  const id = nextId++;
  setToasts((t) => [...t, { id, text, tone }]);
  setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'success' ? 3500 : 7000);
}
export const dismissToast = (id: number) => setToasts((t) => t.filter((x) => x.id !== id));

// ------------------------------------------------------------------ clock for relative times
const [now, setNow] = createSignal(Date.now());
setInterval(() => setNow(Date.now()), 30_000);
export { now };

/** Whether a username belongs to an agent (for avatars). */
export const isAgent = (username: string | null | undefined) => !!username && store.users()?.find((u) => u.username === username)?.kind === 'agent';
