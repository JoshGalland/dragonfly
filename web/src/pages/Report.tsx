import { Show, createResource, createSignal } from 'solid-js';
import { useNavigate, useSearchParams } from '@solidjs/router';
import { ChevronLeft, FolderKanban } from 'lucide-solid';
import { api, enc, PRIORITIES, REPRODUCIBILITY, ROLE_LEVEL, SEVERITIES, TICKET_TYPES, type Project, type ReportResult } from '../lib/api';
import { store } from '../lib/store';
import { Button, EmptyState, ErrorBox, Field, Input, PageHeader, Select, TextArea, opts } from '../components/ui';
import { safe } from '../lib/resource';

const PLATFORMS = [
  { value: '', label: 'Not set' },
  { value: 'android', label: 'Android' },
  { value: 'ios', label: 'iOS' },
  { value: 'web', label: 'Web' },
  { value: 'desktop', label: 'Desktop' },
  { value: 'server', label: 'Server' },
  { value: 'other', label: 'Other' },
];

export function Report() {
  const navigate = useNavigate();
  const [params] = useSearchParams<{ project?: string }>();
  const reportable = () => (store.projects() ?? []).filter((p) => !p.archived && ROLE_LEVEL[p.your_role] >= ROLE_LEVEL.reporter);

  const [projectKey, setProjectKey] = createSignal(params.project ?? '');
  const key = () => projectKey() || reportable()[0]?.key || '';
  const [projectRes] = createResource(key, (k) => api.get<Project>(`/projects/${enc(k)}`));
  const project = safe(projectRes);

  const [f, setF] = createSignal<Record<string, string>>({ type: 'bug', severity: 'minor', priority: 'normal', reproducibility: 'have_not_tried' });
  const v = (k: string) => f()[k] ?? '';
  // Until someone picks a type, choosing severity "feature" makes it a feature (the server's default does the same).
  let typePicked = false;
  const set = (k: string) => (e: { currentTarget: { value: string } }) => {
    const value = e.currentTarget.value;
    if (k === 'type') typePicked = true;
    setF((x) => ({ ...x, [k]: value, ...(k === 'severity' && !typePicked ? { type: value === 'feature' ? 'feature' : 'bug' } : {}) }));
  };
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  // One idempotency key per form, so a retried submit never files the ticket twice.
  const idem = crypto.randomUUID();

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const env: Record<string, string> = {};
    for (const k of ['platform', 'os', 'app_version', 'device']) if (v(k).trim()) env[k] = v(k).trim();
    try {
      const r = await api.post<ReportResult>(
        '/issues',
        {
          project: key(),
          summary: v('summary').trim(),
          description: v('description'),
          steps: v('steps'),
          expected: v('expected'),
          actual: v('actual'),
          acceptance_criteria: v('acceptance_criteria'),
          type: v('type'),
          severity: v('severity'),
          priority: v('priority'),
          reproducibility: v('reproducibility'),
          category: v('category') || undefined,
          tags: v('tags').split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean),
          environment: Object.keys(env).length ? env : undefined,
          fingerprint: v('fingerprint').trim() || undefined,
        },
        { 'Idempotency-Key': idem },
      );
      void store.refetchProjects();
      navigate(`/issues/${r.issue.key}`, { state: { deduplicated: r.deduplicated, regression: r.regression } });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="animate-page">
      <PageHeader
        title="New ticket"
        back={
          <button type="button" onClick={() => history.back()} class="-ml-1.5 inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-[15px] text-accent-text hover:underline">
            <ChevronLeft class="size-5" aria-hidden="true" /> Back
          </button>
        }
      />
      <Show
        when={store.projects.state !== 'ready' || reportable().length}
        fallback={
          <EmptyState
            icon={<FolderKanban class="size-7" aria-hidden="true" />}
            title="No projects you can report to"
            body="You need the reporter role on a project. Ask a project manager or an admin to add you."
          />
        }
      >
        <form onSubmit={submit} class="mx-auto mt-5 flex max-w-2xl flex-col gap-5">
          <div class="flex flex-col gap-4 rounded-2xl bg-surface p-4 shadow-card ring-1 ring-line sm:p-5">
            <div class="grid gap-4 sm:grid-cols-[180px_1fr]">
              <Field label="Project" id="r-project">
                <Select
                  id="r-project"
                  value={key()}
                  onChange={(e) => setProjectKey(e.currentTarget.value)}
                  options={reportable().map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))}
                />
              </Field>
              <Field label="Summary" id="r-summary">
                <Input id="r-summary" value={v('summary')} onInput={set('summary')} required minLength={3} maxLength={255} placeholder="App crashes when a BLE peer disconnects mid-send" />
              </Field>
            </div>
            <Field label="Description" id="r-desc" hint="Markdown supported">
              <TextArea id="r-desc" value={v('description')} onInput={set('description')} placeholder="What happened, and how often?" />
            </Field>
            <Field label="Steps to reproduce" id="r-steps">
              <TextArea id="r-steps" value={v('steps')} onInput={set('steps')} placeholder={'1. Open a chat\n2. Turn off Bluetooth on the other phone\n3. Send a message'} />
            </Field>
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Expected" id="r-exp">
                <TextArea id="r-exp" value={v('expected')} onInput={set('expected')} class="min-h-20" />
              </Field>
              <Field label="Actual" id="r-act">
                <TextArea id="r-act" value={v('actual')} onInput={set('actual')} class="min-h-20" />
              </Field>
            </div>
            <Field label="Acceptance criteria" id="r-acc" hint="Optional. What must be true for this to be done, as a checklist. Needed before the ticket is Ready.">
              <TextArea id="r-acc" value={v('acceptance_criteria')} onInput={set('acceptance_criteria')} placeholder={'- [ ] Messages send while Bluetooth is off\n- [ ] The other phone shows them when it reconnects'} class="min-h-20" />
            </Field>
          </div>

          <div class="grid grid-cols-2 gap-4 rounded-2xl bg-surface p-4 shadow-card ring-1 ring-line sm:grid-cols-3 sm:p-5">
            <Field label="Type" id="r-type">
              <Select id="r-type" value={v('type')} onChange={set('type')} options={opts(TICKET_TYPES)} />
            </Field>
            <Field label="Severity" id="r-sev">
              <Select id="r-sev" value={v('severity')} onChange={set('severity')} options={opts(SEVERITIES)} />
            </Field>
            <Field label="Priority" id="r-pri">
              <Select id="r-pri" value={v('priority')} onChange={set('priority')} options={opts(PRIORITIES)} />
            </Field>
            <Field label="Reproducible" id="r-rep">
              <Select id="r-rep" value={v('reproducibility')} onChange={set('reproducibility')} options={opts(REPRODUCIBILITY)} />
            </Field>
            <Field label="Category" id="r-cat">
              <Select id="r-cat" value={v('category')} onChange={set('category')} options={opts(project()?.categories ?? [], 'None')} />
            </Field>
            <Field label="Tags" id="r-tags" hint="Comma-separated">
              <Input id="r-tags" value={v('tags')} onInput={set('tags')} placeholder="ble, android" />
            </Field>
            <Field label="Fingerprint" id="r-fp" class="col-span-2 sm:col-span-3" hint="Optional crash signature. A match adds an occurrence to the existing ticket instead of filing a duplicate.">
              <Input id="r-fp" value={v('fingerprint')} onInput={set('fingerprint')} class="font-mono" spellcheck={false} placeholder="ble-disconnect-npe" />
            </Field>
          </div>

          <fieldset class="grid grid-cols-2 gap-4 rounded-2xl bg-surface p-4 shadow-card ring-1 ring-line sm:grid-cols-4 sm:p-5">
            <legend class="sr-only">Environment</legend>
            <p class="col-span-2 -mb-1 text-[13px] font-semibold tracking-wide text-ink-3 uppercase sm:col-span-4">Environment</p>
            <Field label="Platform" id="r-platform">
              <Select id="r-platform" value={v('platform')} onChange={set('platform')} options={PLATFORMS} />
            </Field>
            <Field label="OS version" id="r-os">
              <Input id="r-os" value={v('os')} onInput={set('os')} placeholder="16" />
            </Field>
            <Field label="App version" id="r-app">
              <Input id="r-app" value={v('app_version')} onInput={set('app_version')} placeholder="0.3.1" />
            </Field>
            <Field label="Device" id="r-device">
              <Input id="r-device" value={v('device')} onInput={set('device')} placeholder="Pixel 8" />
            </Field>
          </fieldset>

          <Show when={error()}>
            <ErrorBox error={error()} />
          </Show>
          <div class="flex justify-end gap-2">
            <Button onClick={() => history.back()}>Cancel</Button>
            <Button type="submit" variant="primary" busy={busy()} disabled={!key() || v('summary').trim().length < 3}>
              Create ticket
            </Button>
          </div>
        </form>
      </Show>
    </div>
  );
}
