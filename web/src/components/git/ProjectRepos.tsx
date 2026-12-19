import { For, Show, createResource, createSignal } from 'solid-js';
import { A } from '@solidjs/router';
import { GitBranch, Link2, Settings2, ShieldCheck } from 'lucide-solid';
import { git, type BranchRulesResult, type MergeMethod, type Project, type Repo, type RepoCapabilities, type RepoSettings } from '../../lib/api';
import { safe } from '../../lib/resource';
import { store, toast } from '../../lib/store';
import { Button, ErrorBox, Field, Group, Input, Select, Sheet, Spinner } from '../ui';
import { OutLink, errText } from './GitBits';

/** What the host can enforce for a repo, in plain words. */
function enforces(c: RepoCapabilities): string {
  const bits: string[] = [];
  if (c.branch_rules === 'none') bits.push("GitHub can't protect its branches on this plan (Dragonfly still flags direct pushes)");
  else if (c.branch_rules) bits.push('GitHub can protect the default branch');
  if (c.required_checks === false) bits.push('no required checks');
  else if (c.required_checks) bits.push('can require checks');
  if (c.merge_methods?.length) bits.push(`merges by ${c.merge_methods.join(', ')}`);
  return bits.join(' · ');
}

/**
 * The project's linked repos (everyone sees them) and, for managers, linking one, its settings and the branch rules.
 * Sits on the project's Setup tab: the one place a project's repository is set (the Factory reads it too).
 */
export function ProjectRepos(props: { project: Project; manager: boolean }) {
  const [res, { refetch, mutate }] = createResource(() => props.project.key, (k) => git.repos(k));
  const repos = safe(res);
  const [sheet, setSheet] = createSignal<null | 'link' | { settings: Repo } | { rules: Repo }>(null);
  const replace = (r: Repo) => mutate((cur) => (cur ? { ...cur, repos: cur.repos.map((x) => (x.id === r.id ? r : x)) } : cur));
  return (
    <>
      <Group
        title="Repos"
        action={
          <Show when={props.manager && repos()?.connected}>
            <Button size="sm" variant="plain" onClick={() => setSheet('link')} icon={<Link2 class="size-3.5" aria-hidden="true" />}>
              Link a repo
            </Button>
          </Show>
        }
        footer={
          <Show
            when={repos()?.connected !== false}
            fallback={
              <>
                No git host is connected.{' '}
                <Show when={store.me()?.is_admin} fallback="An administrator connects GitHub first.">
                  <A href="/git/admin" class="text-accent-text hover:underline">
                    Connect GitHub
                  </A>{' '}
                  first.
                </Show>
              </>
            }
          >
            Agents get a branch per ticket when they claim it, and changes merge through Dragonfly's queue.{' '}
            <A href={`/git?project=${encodeURIComponent(props.project.key)}`} class="text-accent-text hover:underline">
              Open Git
            </A>
          </Show>
        }
      >
        <Show when={repos.error}>
          <ErrorBox error={repos.error} class="m-3" />
        </Show>
        <Show when={repos()} fallback={<Show when={!repos.error}><p class="flex items-center gap-2 px-4 py-3 text-[15px] text-ink-3"><Spinner class="size-4" /> Loading…</p></Show>}>
          {(l) => (
            <For each={l().repos} fallback={<p class="px-4 py-3 text-[15px] text-ink-3">No repo linked yet</p>}>
              {(r) => (
                <div class="flex flex-col gap-1 px-4 py-3" data-repo={r.full_name}>
                  <div class="flex flex-wrap items-center gap-2">
                    <GitBranch class="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                    <span class="min-w-0 flex-1">
                      <OutLink href={r.html_url} class="font-mono text-[14px] font-medium">
                        {r.full_name}
                      </OutLink>
                      <Show when={r.name !== r.full_name.split('/')[1]}>
                        <span class="ml-2 text-[13px] text-ink-3">as {r.name}</span>
                      </Show>
                    </span>
                    <Show when={props.manager}>
                      <Button size="sm" variant="plain" onClick={() => setSheet({ settings: r })} icon={<Settings2 class="size-3.5" aria-hidden="true" />}>
                        Settings
                      </Button>
                      <Button size="sm" variant="plain" onClick={() => setSheet({ rules: r })} icon={<ShieldCheck class="size-3.5" aria-hidden="true" />}>
                        Branch rules
                      </Button>
                    </Show>
                  </div>
                  <p class="text-[13px] text-ink-3">
                    Default branch <span class="font-mono text-ink-2">{r.default_branch}</span> · {r.visibility} · {r.sha_format === 'sha256' ? 'SHA-256' : 'SHA-1'} hashes
                  </p>
                  <Show when={enforces(r.capabilities)}>
                    <p class="text-[13px] text-ink-3">{enforces(r.capabilities)}</p>
                  </Show>
                  <Show when={r.health?.ok === false}>
                    <p class="rounded-xl bg-danger-soft px-3 py-1.5 text-sm">{r.health.error ?? 'GitHub can’t reach this repo'}</p>
                  </Show>
                </div>
              )}
            </For>
          )}
        </Show>
      </Group>
      <LinkSheet open={sheet() === 'link'} project={props.project.key} onClose={() => setSheet(null)} onDone={() => (setSheet(null), void refetch())} />
      <SettingsSheet
        repo={(() => {
          const s = sheet();
          return s && typeof s === 'object' && 'settings' in s ? s.settings : null;
        })()}
        onClose={() => setSheet(null)}
        onSaved={(r) => (replace(r), setSheet(null))}
        onArchived={() => (setSheet(null), void refetch())}
      />
      <RulesSheet
        repo={(() => {
          const s = sheet();
          return s && typeof s === 'object' && 'rules' in s ? s.rules : null;
        })()}
        onClose={() => setSheet(null)}
      />
    </>
  );
}

function LinkSheet(props: { open: boolean; project: string; onClose: () => void; onDone: () => void }) {
  const [res] = createResource(() => (props.open ? true : undefined), () => git.available());
  const avail = safe(res);
  const [repo, setRepo] = createSignal('');
  const [name, setName] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!repo().trim()) return;
    setBusy(true);
    try {
      const r = await git.linkRepo(props.project, { repo: repo().trim(), name: name().trim() || undefined });
      toast(`Linked ${r.repo.full_name}`);
      for (const w of r.warnings ?? []) toast(`${w.message}. ${w.hint}`, 'info');
      setRepo('');
      setName('');
      props.onDone();
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  const choices = () => (avail()?.repos ?? []).filter((r) => !r.linked_to);
  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Link a repo"
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" form="link-repo" variant="primary" busy={busy()} disabled={!repo().trim()}>
            Link
          </Button>
        </>
      }
    >
      <form id="link-repo" class="flex flex-col gap-4" onSubmit={submit}>
        <Show when={avail.error}>
          <ErrorBox error={avail.error} />
        </Show>
        <Show when={avail()} fallback={<Show when={!avail.error}><p class="flex items-center gap-2 text-sm text-ink-3"><Spinner class="size-4" /> Asking GitHub which repos it can reach…</p></Show>}>
          {(a) => (
            <fieldset class="flex flex-col gap-1">
              <legend class="mb-1.5 text-[13px] font-medium text-ink-2">Repos the GitHub app can reach</legend>
              <For each={a().repos} fallback={<p class="text-sm text-ink-3">None yet.</p>}>
                {(r) => (
                  <label class="flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-fill has-[:disabled]:opacity-60">
                    <input
                      type="radio"
                      name="repo-choice"
                      class="size-4 accent-[var(--df-accent)]"
                      value={r.full_name}
                      checked={repo() === r.full_name}
                      disabled={!!r.linked_to}
                      onChange={() => setRepo(r.full_name)}
                    />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate font-mono text-[14px]">{r.full_name}</span>
                      <span class="block text-xs text-ink-3">
                        {r.linked_to ? `Linked to ${r.linked_to}` : `${r.visibility} · ${r.default_branch}${r.empty ? ' · no commits yet' : ''}`}
                      </span>
                    </span>
                  </label>
                )}
              </For>
              <Show when={!choices().length && a().repos.length}>
                <p class="mt-1 text-xs text-ink-3">Every repo it can reach is linked already.</p>
              </Show>
              <Show when={a().install_url}>
                <p class="mt-1 text-xs text-ink-3">
                  Missing one? <OutLink href={a().install_url}>Add it to the GitHub app</OutLink>, then open this again.
                </p>
              </Show>
            </fieldset>
          )}
        </Show>
        <Field label="Or type owner/name" id="link-repo-name">
          <Input id="link-repo-name" placeholder="acme/app" autocomplete="off" spellcheck={false} value={repo()} onInput={(e) => setRepo(e.currentTarget.value)} />
        </Field>
        <Field label="Short name in this project (optional)" id="link-repo-short" hint="Defaults to the repo’s name. Letters, numbers, dots, dashes.">
          <Input id="link-repo-short" autocomplete="off" spellcheck={false} value={name()} onInput={(e) => setName(e.currentTarget.value)} pattern="[A-Za-z0-9._\-]{1,64}" />
        </Field>
      </form>
    </Sheet>
  );
}

const TOGGLES: { key: keyof RepoSettings; label: string; hint: string }[] = [
  { key: 'branch_on_claim', label: 'Make a branch on claim', hint: 'Create the ticket’s branch when someone claims it' },
  { key: 'require_review', label: 'Need a review to merge', hint: 'An approval on the latest commit, by someone who didn’t do the work' },
  { key: 'require_up_to_date', label: 'Bring changes up to date first', hint: 'The queue merges the target branch in before merging' },
  { key: 'resolve_on_merge', label: 'Resolve the ticket on merge', hint: 'As fixed, when its Definition of Done passes' },
  { key: 'ci_checks_as_tests', label: 'Record CI checks as test runs', hint: 'Required checks on the change count as the ticket’s tests' },
  { key: 'archive_on_close', label: 'Archive the branch when the ticket closes', hint: 'Only when the ticket closes without a merged change' },
  { key: 'manage_branch_rules', label: 'Keep GitHub’s branch rules in step', hint: 'Dragonfly writes the default branch’s protection' },
  { key: 'agent_workflows', label: 'Let agents change CI workflows', hint: 'Agent credentials may edit files under .github/workflows' },
];

function SettingsSheet(props: { repo: Repo | null; onClose: () => void; onSaved: (r: Repo) => void; onArchived: () => void }) {
  const [edits, setEdits] = createSignal<Partial<RepoSettings>>({});
  const [checks, setChecks] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<null | 'save' | 'archive'>(null);
  const [confirm, setConfirm] = createSignal(false);
  const v = <K extends keyof RepoSettings>(k: K): RepoSettings[K] => (edits()[k] ?? props.repo!.settings[k]) as RepoSettings[K];
  const set = <K extends keyof RepoSettings>(k: K, val: RepoSettings[K]) => setEdits({ ...edits(), [k]: val });
  const checkText = () => checks() ?? props.repo!.settings.required_checks.join(', ');
  const close = () => {
    setEdits({});
    setChecks(null);
    setConfirm(false);
    props.onClose();
  };
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    const body: Partial<RepoSettings> = { ...edits() };
    if (checks() !== null)
      body.required_checks = checks()!
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
    if (!Object.keys(body).length) return close();
    setBusy('save');
    try {
      const r = await git.updateRepo(props.repo!.id, { settings: body });
      toast(`Saved settings for ${r.repo.name}`);
      setEdits({});
      setChecks(null);
      props.onSaved(r.repo);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(null);
    }
  };
  const archive = async () => {
    setBusy('archive');
    try {
      await git.updateRepo(props.repo!.id, { archived: true });
      toast(`Unlinked ${props.repo!.full_name}`);
      setConfirm(false);
      props.onArchived();
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(null);
    }
  };
  const methods = (): MergeMethod[] => props.repo?.capabilities.merge_methods ?? ['squash', 'merge', 'rebase'];
  return (
    <Sheet
      open={!!props.repo}
      onClose={close}
      title={props.repo ? `Settings for ${props.repo.full_name}` : 'Settings'}
      wide
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="repo-settings" variant="primary" busy={busy() === 'save'}>
            Save
          </Button>
        </>
      }
    >
      <Show when={props.repo}>
        <form id="repo-settings" class="flex flex-col gap-4" onSubmit={save}>
          <div class="grid gap-4 sm:grid-cols-2">
            <Field label="Branch name pattern" id="rs-pattern" hint="Needs {KEY} and {n}; {slug} adds a few words of the summary">
              <Input id="rs-pattern" value={v('branch_pattern')} onInput={(e) => set('branch_pattern', e.currentTarget.value)} spellcheck={false} class="font-mono" />
            </Field>
            <Field label="Merge method" id="rs-method">
              <Select
                id="rs-method"
                value={v('merge_method')}
                onChange={(e) => set('merge_method', e.currentTarget.value as MergeMethod)}
                options={methods().map((m) => ({ value: m, label: m === 'squash' ? 'Squash' : m === 'merge' ? 'Merge commit' : 'Rebase' }))}
              />
            </Field>
            <Field label="Required checks" id="rs-checks" hint="Comma-separated check names. Empty: every check reported must pass">
              <Input id="rs-checks" value={checkText()} onInput={(e) => setChecks(e.currentTarget.value)} placeholder="Every check" spellcheck={false} />
            </Field>
            <Field label="Wait for checks while merging (minutes)" id="rs-timeout">
              <Input
                id="rs-timeout"
                type="number"
                min="1"
                max="360"
                value={v('merge_check_timeout_minutes')}
                onInput={(e) => set('merge_check_timeout_minutes', Number(e.currentTarget.value) || 1)}
              />
            </Field>
          </div>
          <div class="flex flex-col divide-y divide-line rounded-xl ring-1 ring-line">
            <For each={TOGGLES}>
              {(t) => (
                <div class="flex items-center gap-3 px-3 py-2.5">
                  <span class="min-w-0 flex-1">
                    <label for={`rs-${t.key}`} class="block text-[15px]">
                      {t.label}
                    </label>
                    <span class="block text-xs text-ink-3">{t.hint}</span>
                  </span>
                  <input
                    id={`rs-${t.key}`}
                    type="checkbox"
                    class="size-5 shrink-0 accent-[var(--df-accent)]"
                    checked={v(t.key) as boolean}
                    onChange={(e) => set(t.key, e.currentTarget.checked as never)}
                  />
                </div>
              )}
            </For>
          </div>
          <div class="flex flex-wrap items-center gap-2 border-t border-line pt-4">
            <Show
              when={confirm()}
              fallback={
                <Button size="sm" variant="danger" onClick={() => setConfirm(true)}>
                  Unlink this repo…
                </Button>
              }
            >
              <span class="text-sm text-ink-2">Stop using {props.repo!.full_name} here? Nothing changes on GitHub.</span>
              <Button size="sm" variant="danger" busy={busy() === 'archive'} onClick={() => void archive()}>
                Unlink
              </Button>
              <Button size="sm" onClick={() => setConfirm(false)}>
                Keep it
              </Button>
            </Show>
          </div>
        </form>
      </Show>
    </Sheet>
  );
}

function RulesSheet(props: { repo: Repo | null; onClose: () => void }) {
  const [res, { mutate }] = createResource(() => props.repo?.id, (id) => git.branchRules(id, true));
  const rules = safe(res);
  const [busy, setBusy] = createSignal(false);
  const apply = async () => {
    setBusy(true);
    try {
      mutate(await git.branchRules(props.repo!.id, false));
      toast(`Branch rules applied to ${props.repo!.default_branch}`);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  const same = (r: BranchRulesResult) => JSON.stringify(r.current) === JSON.stringify(r.proposed);
  const List = (p: { r: BranchRulesResult['proposed'] }) => (
    <ul class="flex flex-col gap-1 text-sm">
      <li>{p.r.block_deletion ? 'Can’t be deleted' : 'Can be deleted'}</li>
      <li>{p.r.block_force_push ? 'No force pushes' : 'Force pushes allowed'}</li>
      <li>{p.r.require_change ? 'Changes only (no direct pushes)' : 'Direct pushes allowed'}</li>
      <li>
        Required checks: <span class="font-mono">{p.r.required_checks.join(', ') || 'none'}</span>
      </li>
    </ul>
  );
  return (
    <Sheet
      open={!!props.repo}
      onClose={props.onClose}
      title={props.repo ? `Branch rules for ${props.repo.default_branch}` : 'Branch rules'}
      footer={
        <>
          <Button onClick={props.onClose}>Close</Button>
          <Show when={rules()?.supported}>
            <Button variant="primary" busy={busy()} disabled={!rules() || same(rules()!)} onClick={() => void apply()}>
              {rules() && same(rules()!) ? 'Applied' : 'Apply on GitHub'}
            </Button>
          </Show>
        </>
      }
    >
      <Show when={rules.error}>
        <ErrorBox error={rules.error} />
      </Show>
      <Show when={rules()} fallback={<Show when={!rules.error}><p class="flex items-center gap-2 text-sm text-ink-3"><Spinner class="size-4" /> Reading GitHub’s rules…</p></Show>}>
        {(r) => (
          <div class="flex flex-col gap-4">
            <Show when={!r().supported}>
              <p class="rounded-xl bg-danger-soft px-3 py-2 text-sm">
                GitHub can’t protect branches of this repo on its current plan (private repos of a personal account need GitHub Pro). Dragonfly still flags direct pushes and
                early merges.
              </p>
            </Show>
            <div class="grid gap-4 sm:grid-cols-2">
              <section>
                <h3 class="mb-1.5 text-[13px] font-medium tracking-wide text-ink-3 uppercase">On GitHub now</h3>
                <Show when={r().current} fallback={<p class="text-sm text-ink-3">No rules</p>}>
                  {(cur) => <List r={cur()} />}
                </Show>
              </section>
              <section>
                <h3 class="mb-1.5 text-[13px] font-medium tracking-wide text-ink-3 uppercase">Dragonfly would set</h3>
                <List r={r().proposed} />
              </section>
            </div>
          </div>
        )}
      </Show>
    </Sheet>
  );
}
