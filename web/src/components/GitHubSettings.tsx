import { Show, createSignal } from 'solid-js';
import { A } from '@solidjs/router';
import { api, enc, type Project } from '../lib/api';
import { toast } from '../lib/store';
import { Button, Group, Input, Row } from './ui';

/**
 * The project's GitHub repository for the Factory view (read-only use: what is ready to push, in a PR, merged and
 * shipped). Everyone sees it; managers set it. The token is server-wide and never shown here.
 */
export function GitHubSettings(props: { project: Project; manager: boolean; onChange: (p: Partial<Project>) => void }) {
  const gh = () => props.project.github ?? { repo: null, default_branch: null };
  const [repo, setRepo] = createSignal<string | null>(null);
  const [branch, setBranch] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const repoValue = () => repo() ?? gh().repo ?? '';
  const branchValue = () => branch() ?? gh().default_branch ?? '';
  const dirty = () => repoValue().trim() !== (gh().repo ?? '') || branchValue().trim() !== (gh().default_branch ?? '');
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const p = await api.patch<Project>(`/projects/${enc(props.project.key)}`, {
        github_repo: repoValue().trim() || null,
        github_default_branch: branchValue().trim() || null,
      });
      props.onChange({ github: p.github });
      setRepo(null);
      setBranch(null);
      toast(p.github?.repo ? `GitHub repository set to ${p.github.repo}` : 'GitHub repository removed');
    } catch (err) {
      toast(err instanceof Error ? `${err.message}${(err as any).hint ? `. ${(err as any).hint}` : ''}` : String(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group
      title="GitHub"
      footer={
        <>
          Read-only: the <A href={`/factory?project=${enc(props.project.key)}`} class="text-accent-text hover:underline">Factory view</A> uses it to show
          which fixes are ready to push, in a pull request, merged and shipped. Once a repository is linked under Repos, the Factory uses the first linked one instead and this setting is only a fallback. Private repositories need the server's GitHub token (set by the administrator) to include this repository.
        </>
      }
    >
      <Show
        when={props.manager}
        fallback={
          <>
            <Row label="Repository">{gh().repo ?? 'Not set'}</Row>
            <Row label="Release branch">{gh().default_branch ?? "The repository's default"}</Row>
          </>
        }
      >
        <form onSubmit={save} aria-label="GitHub repository" class="flex flex-col gap-2 px-4 py-3">
          <label for="gh-repo" class="text-[13px] text-ink-2">
            Repository (owner/name)
          </label>
          <Input id="gh-repo" placeholder="octo-org/app" autocomplete="off" spellcheck={false} value={repoValue()} onInput={(e) => setRepo(e.currentTarget.value)} />
          <label for="gh-branch" class="text-[13px] text-ink-2">
            Release branch (optional)
          </label>
          <Input id="gh-branch" placeholder="The repository's default branch" autocomplete="off" spellcheck={false} value={branchValue()} onInput={(e) => setBranch(e.currentTarget.value)} />
          <div class="flex justify-end">
            <Button type="submit" size="sm" variant="primary" busy={busy()} disabled={!dirty()}>
              Save
            </Button>
          </div>
        </form>
      </Show>
    </Group>
  );
}
