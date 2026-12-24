// One skill change proposal (DF-45): why (reason and evidence), what (a readable diff of description, instructions and
// files against the skill as it is now) and, for a person who may write the skill, Approve, Edit then approve, and
// Reject (a reason is required). When the skill changed since the proposal, approving shows the current text first and
// applies over it only when the person says so (current_revision).
import { For, Show, createResource, createSignal } from 'solid-js';
import { A, useParams } from '@solidjs/router';
import { Check, ChevronLeft, PencilLine, TriangleAlert, Undo2, X } from 'lucide-solid';
import { ApiError, FUNCTION_NAME } from '../lib/api';
import { ago, dateTime } from '../lib/format';
import { now, toast } from '../lib/store';
import { safe } from '../lib/resource';
import { waiting } from '../lib/waiting';
import { KIND_TEXT, proposals, type ApproveInput, type SkillProposalDetail } from '../lib/proposals';
import { Markdown } from '../components/Markdown';
import { DiffFile } from '../components/git/GitBits';
import { KindBadge } from '../components/proposals/ProposalBits';
import { Button, ErrorBox, Field, Group, Input, PageHeader, Row, Skeleton, TextArea } from '../components/ui';
import { SkillAudience } from './Skills';

const STATE_TEXT: Record<string, string> = { open: 'Open', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn', superseded: 'Superseded' };
const splitFunctions = (v: string) => [...new Set(v.toLowerCase().split(',').map((x) => x.trim()).filter(Boolean))];

/** The diff of one text (description, instructions or a file), in the change page's diff viewer. */
function TextDiffView(props: { path: string; status: 'added' | 'removed' | 'modified'; additions: number; deletions: number; patch: string }) {
  return <DiffFile file={{ path: props.path, previous_path: null, status: props.status, additions: props.additions, deletions: props.deletions, patch: props.patch, sha: null }} />;
}

export function SkillProposalView() {
  const params = useParams<{ id: string }>();
  const [res, { mutate, refetch }] = createResource(() => params.id, (id) => proposals.get(id));
  const p = safe(res);
  const [mode, setMode] = createSignal<'view' | 'edit' | 'reject'>('view');
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const [reason, setReason] = createSignal('');
  const [note, setNote] = createSignal('');
  // Edit then approve: the proposed text, editable.
  const [desc, setDesc] = createSignal('');
  const [body, setBody] = createSignal('');
  const [audience, setAudience] = createSignal('');
  const [alwaysLoad, setAlwaysLoad] = createSignal(false);
  const startEdit = () => {
    const d = p()!;
    setDesc(d.proposed.description);
    setBody(d.proposed.body);
    setAudience(d.proposed.audience.join(', '));
    setAlwaysLoad(d.proposed.always_load);
    setError(null);
    setMode('edit');
  };
  const audienceError = () => {
    const bad = splitFunctions(audience()).filter((f) => !FUNCTION_NAME.test(f));
    return bad.length ? `Not a function name: ${bad.join(', ')}` : undefined;
  };
  const done = (d: SkillProposalDetail, text: string) => {
    mutate(d);
    setMode('view');
    toast(text);
    void waiting.refresh();
  };
  /** The skill itself changed since this was proposed; and those a merge archives that did. */
  const moved = (d: SkillProposalDetail) => d.stale && !!d.current && d.current.revision !== d.base_revision;
  const mergedMoved = (d: SkillProposalDetail) => (d.state === 'open' ? d.merge_from.filter((m) => m.body !== undefined) : []);
  const approve = async (edited: boolean) => {
    const d = p()!;
    setBusy(edited ? 'edit' : 'approve');
    setError(null);
    try {
      const input: ApproveInput = { ...(note().trim() ? { note: note().trim() } : {}) };
      if (moved(d)) input.current_revision = d.current!.revision;
      const merged = mergedMoved(d);
      if (merged.length) input.merge_revisions = Object.fromEntries(merged.map((m) => [m.id, m.current_revision]));
      if (edited) Object.assign(input, { description: desc().trim(), body: body(), audience: splitFunctions(audience()), always_load: alwaysLoad() });
      const out = await proposals.approve(d.id, input);
      done(out, out.applied?.length ? `Approved: ${out.applied.map((a) => `${a.name} revision ${a.revision}`).join(', ')}` : 'Approved (nothing needed changing)');
    } catch (e) {
      setError(e);
      if (e instanceof ApiError && e.code === 'SKILL_CHANGED') void refetch();
    } finally {
      setBusy(null);
    }
  };
  const reject = async (e: Event) => {
    e.preventDefault();
    setBusy('reject');
    setError(null);
    try {
      done(await proposals.reject(p()!.id, reason().trim()), 'Rejected: the reason goes to the proposer and to later curator runs');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const withdraw = async () => {
    setBusy('withdraw');
    try {
      done(await proposals.withdraw(p()!.id), 'Withdrawn');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const skillHref = (d: SkillProposalDetail) => (d.applied?.[0] ? `/skills/${d.applied[0].skill_id}` : d.skill ? `/skills/${d.skill.id}` : null);
  return (
    <div class="animate-page">
      <PageHeader
        back={
          <A href="/waiting" class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> Waiting on you
          </A>
        }
        title={
          <span class="flex min-w-0 items-center gap-2">
            <span class="truncate font-mono">{p()?.name ?? 'Proposal'}</span>
          </span>
        }
        subtitle={
          p() ? (
            <>
              {KIND_TEXT[p()!.kind]} · {p()!.scope === 'global' ? 'global skill' : `${p()!.project} skill`} · #{p()!.id} by {p()!.proposed_by} {ago(p()!.proposed_at, now())}
            </>
          ) : (
            ' '
          )
        }
      />
      <div class="mt-5 flex max-w-3xl flex-col gap-6">
        <Show when={p.error}>
          <ErrorBox error={p.error} />
        </Show>
        <Show when={p()} fallback={<Show when={!p.error}><Skeleton rows={5} /></Show>}>
          {(d) => (
            <>
              <Group title="Proposal">
                <Row label="Kind">
                  <KindBadge kind={d().kind} />
                </Row>
                <Row label="Skill">
                  <Show when={skillHref(d())} fallback={<span class="font-mono">{d().name}</span>}>
                    <A href={skillHref(d())!} class="font-mono text-accent-text hover:underline">
                      {d().name}
                    </A>
                  </Show>
                  <Show when={d().base_revision}> · based on revision {d().base_revision}</Show>
                </Row>
                <Show when={d().merge_from.length}>
                  <Row label="Archives">
                    <For each={d().merge_from}>
                      {(m, i) => (
                        <>
                          {i() ? ', ' : ''}
                          <A href={`/skills/${m.id}`} class="font-mono text-accent-text hover:underline">
                            {m.name}
                          </A>
                        </>
                      )}
                    </For>
                  </Row>
                </Show>
                <Row label="Proposed by">
                  {d().proposed_by}
                  <Show when={d().from_run}>
                    {' '}
                    (<A href={`/runs/${d().from_run!.id}`} class="text-accent-text hover:underline">{d().from_run!.schedule?.name ?? `run ${d().from_run!.id}`}</A>)
                  </Show>{' '}
                  <span class="text-ink-3" title={dateTime(d().proposed_at)}>{ago(d().proposed_at, now())}</span>
                </Row>
                <Row label="State">
                  {STATE_TEXT[d().state]}
                  <Show when={d().decided_by && d().state !== 'superseded'}> by {d().decided_by}</Show>
                  <Show when={d().superseded_by}>
                    {' '}
                    by <A href={`/skills/proposals/${d().superseded_by}`} class="text-accent-text hover:underline">#{d().superseded_by}</A>
                  </Show>
                </Row>
                <Show when={d().decision_note}>
                  <p class="px-4 py-3 text-[15px] text-ink-2">
                    <span class="text-ink-3">{d().state === 'rejected' ? 'Reason: ' : 'Note: '}</span>
                    {d().decision_note}
                  </p>
                </Show>
              </Group>
              <Group title="Why">
                <Markdown text={d().reason} class="px-4 py-3" />
                <div class="flex flex-wrap items-center gap-1.5 px-4 py-3 text-sm">
                  <span class="text-ink-3">Evidence</span>
                  <For each={d().evidence}>
                    {(k) => (
                      <A href={`/issues/${k}`} class="rounded-md bg-fill px-1.5 py-0.5 font-mono text-[13px] text-ink-2 hover:text-accent-text hover:underline">
                        {k}
                      </A>
                    )}
                  </For>
                </div>
              </Group>

              <For each={mergedMoved(d())}>
                {(m) => (
                  <div role="status" class="flex gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-[15px] text-amber-900 dark:bg-amber-400/15 dark:text-amber-200" data-testid="merged-moved">
                    <TriangleAlert class="mt-0.5 size-5 shrink-0" aria-hidden="true" />
                    <div class="min-w-0 flex-1">
                      <p class="font-medium">{m.name}, which this archives, changed since this was proposed</p>
                      <p class="mt-0.5 text-sm">
                        It was at revision {m.revision} and is at revision {m.current_revision} now. Agents stop getting its text, so check that the merged text says what they still need.
                      </p>
                      <p class="mt-2 text-sm">{m.description}</p>
                      <pre class="mt-2 max-h-80 overflow-auto rounded-xl bg-surface/70 p-3 text-[13px] whitespace-pre-wrap text-ink">{m.body}</pre>
                    </div>
                  </div>
                )}
              </For>
              <Show when={moved(d())}>
                <div role="status" class="flex gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-[15px] text-amber-900 dark:bg-amber-400/15 dark:text-amber-200">
                  <TriangleAlert class="mt-0.5 size-5 shrink-0" aria-hidden="true" />
                  <div class="min-w-0 flex-1">
                    <p class="font-medium">The skill changed since this was proposed</p>
                    <p class="mt-0.5 text-sm">
                      It was at revision {d().base_revision} and is at revision {d().current!.revision} now. The diff below is against the current text; approving applies the proposed
                      fields over it.
                    </p>
                    <details class="mt-2 text-sm">
                      <summary class="cursor-pointer">Current text</summary>
                      <p class="mt-2">{d().current!.description}</p>
                      <pre class="mt-2 max-h-80 overflow-auto rounded-xl bg-surface/70 p-3 text-[13px] whitespace-pre-wrap text-ink">{d().current!.body}</pre>
                    </details>
                  </div>
                </div>
              </Show>

              <Group title="Changes">
                <div class="flex flex-col gap-3 p-3">
                  <Show when={d().kind === 'archive' || d().merge_from.length}>
                    <p class="px-1 text-[15px] text-ink-2">
                      {d().kind === 'archive' ? `Archives ${d().name}: agents stop getting it. Nothing is deleted; it can be restored.` : `Archives ${d().merge_from.map((m) => m.name).join(', ')} into ${d().name}.`}
                    </p>
                  </Show>
                  <Show when={d().diff.audience || d().diff.always_load}>
                    <div class="flex flex-col gap-2 rounded-xl bg-fill/60 px-3 py-2.5 text-sm">
                      <Show when={d().diff.audience}>
                        {(a) => (
                          <div class="flex flex-wrap items-center gap-2">
                            <span class="text-ink-3">For</span>
                            <SkillAudience audience={a().from} alwaysLoad={false} class="justify-start" />
                            <span aria-label="becomes">→</span>
                            <SkillAudience audience={a().to} alwaysLoad={false} class="justify-start" />
                          </div>
                        )}
                      </Show>
                      <Show when={d().diff.always_load}>
                        {(a) => <span>{a().to ? 'Becomes always load (a brief read at the start of every session)' : 'No longer always load'}</span>}
                      </Show>
                    </div>
                  </Show>
                  <Show when={d().diff.description}>
                    {(t) => <TextDiffView path="Description" status={d().current ? 'modified' : 'added'} additions={t().additions} deletions={t().deletions} patch={t().patch} />}
                  </Show>
                  <Show when={d().diff.body}>
                    {(t) => <TextDiffView path="Instructions (SKILL.md)" status={d().current ? 'modified' : 'added'} additions={t().additions} deletions={t().deletions} patch={t().patch} />}
                  </Show>
                  <For each={d().diff.files}>{(f) => <TextDiffView path={f.path} status={f.status} additions={f.additions} deletions={f.deletions} patch={f.patch} />}</For>
                  <Show when={d().kind !== 'archive' && !d().diff.description && !d().diff.body && !d().diff.files.length && !d().diff.audience && !d().diff.always_load}>
                    <p class="px-1 text-[15px] text-ink-3">No differences from the skill as it is now.</p>
                  </Show>
                </div>
              </Group>

              <Show when={error()}>
                <ErrorBox error={error()} />
              </Show>

              <Show when={d().can_decide}>
                <Show when={mode() === 'edit'}>
                  <Group title="Edit, then approve">
                    <div class="flex flex-col gap-4 px-4 py-4">
                      <Field label="Description" id="pp-desc">
                        <Input id="pp-desc" value={desc()} onInput={(e) => setDesc(e.currentTarget.value.replace(/[\r\n]+/g, ' '))} maxLength={1024} required />
                      </Field>
                      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <Field label="For" id="pp-aud" hint="Functions, comma-separated. Empty: everyone." error={audienceError()}>
                          <Input id="pp-aud" value={audience()} onInput={(e) => setAudience(e.currentTarget.value)} placeholder="Everyone" autocomplete="off" />
                        </Field>
                        <label class="flex items-center gap-3 self-center px-1" for="pp-always">
                          <input id="pp-always" type="checkbox" class="size-5 accent-[var(--df-accent)]" checked={alwaysLoad()} onChange={(e) => setAlwaysLoad(e.currentTarget.checked)} />
                          <span class="text-[15px]">Always load</span>
                        </label>
                      </div>
                      <Field label="Instructions (Markdown)" id="pp-body" hint={d().files_proposed.length ? 'Proposed file changes are applied as proposed.' : undefined}>
                        <TextArea id="pp-body" value={body()} onInput={(e) => setBody(e.currentTarget.value)} class="min-h-72 font-mono text-[14px]" />
                      </Field>
                      <div class="flex flex-wrap justify-end gap-2">
                        <Button onClick={() => setMode('view')}>Cancel</Button>
                        <Button variant="primary" busy={busy() === 'edit'} disabled={!desc().trim() || !!audienceError()} icon={<Check class="size-4" aria-hidden="true" />} onClick={() => void approve(true)}>
                          {d().stale ? 'Apply over the current text' : 'Approve with my edits'}
                        </Button>
                      </div>
                    </div>
                  </Group>
                </Show>
                <Show when={mode() === 'reject'}>
                  <Group title="Reject">
                    <form class="flex flex-col gap-3 px-4 py-4" onSubmit={reject} aria-label="Reject the proposal">
                      <Field label="Reason" id="pp-reason" hint="Required. The proposer sees it, and later curator runs are told so they don't propose it again.">
                        <TextArea id="pp-reason" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} class="min-h-24" required />
                      </Field>
                      <div class="flex flex-wrap justify-end gap-2">
                        <Button onClick={() => setMode('view')}>Cancel</Button>
                        <Button type="submit" variant="danger" busy={busy() === 'reject'} disabled={!reason().trim()} icon={<X class="size-4" aria-hidden="true" />}>
                          Reject
                        </Button>
                      </div>
                    </form>
                  </Group>
                </Show>
                <Show when={mode() === 'view'}>
                  <Group title="Decide">
                    <div class="flex flex-col gap-3 px-4 py-4">
                      <Field label="Note for the proposer (optional)" id="pp-note">
                        <Input id="pp-note" value={note()} onInput={(e) => setNote(e.currentTarget.value)} maxLength={5000} />
                      </Field>
                      <div class="flex flex-wrap items-center justify-end gap-2">
                        <Button variant="danger" onClick={() => setMode('reject')} icon={<X class="size-4" aria-hidden="true" />}>
                          Reject
                        </Button>
                        <Show when={d().kind !== 'archive'}>
                          <Button onClick={startEdit} icon={<PencilLine class="size-4" aria-hidden="true" />}>
                            Edit then approve
                          </Button>
                        </Show>
                        <Button variant="primary" busy={busy() === 'approve'} onClick={() => void approve(false)} icon={<Check class="size-4" aria-hidden="true" />}>
                          {d().stale ? 'Approve over the current text' : 'Approve'}
                        </Button>
                      </div>
                    </div>
                  </Group>
                </Show>
              </Show>
              <Show when={d().can_withdraw && !d().can_decide}>
                <div class="flex justify-end">
                  <Button busy={busy() === 'withdraw'} onClick={() => void withdraw()} icon={<Undo2 class="size-4" aria-hidden="true" />}>
                    Withdraw my proposal
                  </Button>
                </div>
              </Show>
              <Show when={d().state === 'open' && !d().can_decide}>
                <p class="px-1 text-sm text-ink-3">
                  {d().scope === 'global' ? 'An administrator decides this proposal.' : `A ${d().project} manager decides this proposal.`} Agents never do.
                </p>
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
