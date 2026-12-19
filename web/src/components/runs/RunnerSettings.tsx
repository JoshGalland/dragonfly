// The project's Setup → Agent runs: whether runs are on, who they act as, who may start them, the assigner, which
// issues are eligible, limits and never-touch paths. Managers edit; everyone else sees a summary.
import { For, Show, createEffect, createResource, createSignal, on, type JSX } from 'solid-js';
import { A } from '@solidjs/router';
import { Bot, TriangleAlert } from 'lucide-solid';
import { ApiError, RUN_ADAPTERS, SEVERITIES, TICKET_TYPES, runs, type Project, type ProjectRunner, type RunnerPerson, type RunnerSettings as Settings, type RunnerSettingsPatch } from '../../lib/api';
import { label, plural } from '../../lib/format';
import { safe } from '../../lib/resource';
import { toast } from '../../lib/store';
import { Button, ErrorBox, Field, Group, Input, Row, Skeleton, TextArea, cx } from '../ui';

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));
const commas = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
const lines = (v: string) => v.split('\n').map((x) => x.trim()).filter(Boolean);

interface Draft {
  enabled: boolean;
  adapters: string[];
  defaultAdapter: string;
  model: string;
  pool: string;
  start_runs: string;
  a_username: string;
  a_enabled: boolean;
  a_every: string;
  a_model: string;
  require_ready: boolean;
  tags: string;
  exclude_tags: string;
  categories: string;
  types: string[];
  severities: string[];
  agent_tag: string;
  max_concurrent: string;
  max_runs_per_day: string;
  max_minutes: string;
  max_attempts: string;
  max_usd: string;
  never_touch: string;
  allowed_tools: string;
  egress: string;
  image: string;
}

function toDraft(s: Settings): Draft {
  return {
    enabled: s.enabled,
    adapters: [...s.adapters],
    defaultAdapter: s.adapters[0] ?? 'claude',
    model: s.model ?? '',
    pool: s.pool.join(', '),
    start_runs: s.start_runs.join(', '),
    a_username: s.assigner.username ?? '',
    a_enabled: s.assigner.enabled,
    a_every: String(s.assigner.every_minutes),
    a_model: s.assigner.model ?? '',
    require_ready: s.eligible.require_ready,
    tags: s.eligible.tags.join(', '),
    exclude_tags: s.eligible.exclude_tags.join(', '),
    categories: s.eligible.categories.join(', '),
    types: [...(s.eligible.types ?? [])],
    severities: [...s.eligible.severities],
    agent_tag: s.eligible.agent_reports_need_tag ?? '',
    max_concurrent: String(s.max_concurrent),
    max_runs_per_day: String(s.max_runs_per_day),
    max_minutes: String(s.max_minutes),
    max_attempts: String(s.max_attempts),
    max_usd: s.max_usd == null ? '' : String(s.max_usd),
    never_touch: s.never_touch.join('\n'),
    allowed_tools: (s.allowed_tools ?? []).join('\n'),
    egress: s.egress.join('\n'),
    image: s.image ?? '',
  };
}

/** The settings a draft stands for; throws with a message when a number isn't one. */
function fromDraft(d: Draft): Settings {
  const int = (v: string, what: string) => {
    const n = Number(v);
    if (!v.trim() || !Number.isInteger(n)) throw new Error(`${what} must be a whole number`);
    return n;
  };
  const usd = d.max_usd.trim() ? Number(d.max_usd) : null;
  if (usd !== null && !Number.isFinite(usd)) throw new Error('The dollar cap must be a number, or blank for none');
  const others = RUN_ADAPTERS.filter((a) => a !== d.defaultAdapter && d.adapters.includes(a));
  const tools = lines(d.allowed_tools);
  return {
    enabled: d.enabled,
    adapters: [d.defaultAdapter, ...others],
    model: d.model.trim() || null,
    pool: commas(d.pool),
    start_runs: commas(d.start_runs),
    assigner: { username: d.a_username.trim() || null, enabled: d.a_enabled, every_minutes: int(d.a_every, 'Assigner minutes'), model: d.a_model.trim() || null },
    eligible: {
      require_ready: d.require_ready,
      tags: commas(d.tags),
      exclude_tags: commas(d.exclude_tags),
      types: TICKET_TYPES.filter((t) => d.types.includes(t)),
      severities: SEVERITIES.filter((s) => d.severities.includes(s)),
      categories: commas(d.categories),
      agent_reports_need_tag: d.agent_tag.trim() || null,
    },
    max_concurrent: int(d.max_concurrent, 'Runs at once'),
    max_runs_per_day: int(d.max_runs_per_day, 'Runs a day'),
    max_minutes: int(d.max_minutes, 'Minutes a run'),
    max_attempts: int(d.max_attempts, 'Tries per ticket'),
    max_usd: usd,
    never_touch: lines(d.never_touch),
    allowed_tools: tools.length ? tools : null,
    egress: lines(d.egress),
    image: d.image.trim() || null,
  };
}

/** Only the keys that changed (the server keeps the rest). */
function diff(before: Settings, after: Settings): RunnerSettingsPatch {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(after) as (keyof Settings)[]) {
    if (JSON.stringify(after[k]) !== JSON.stringify(before[k])) out[k] = after[k];
  }
  return out as RunnerSettingsPatch;
}

export function RunnerSettings(props: { project: Project }) {
  const [res, { mutate }] = createResource(() => props.project.key, (k) => runs.project(k));
  const data = safe(res);
  return (
    <Group
      title="Agent runs"
      footer={
        <>
          Runs act as agent users from the pool, in a sandbox, and never merge.{' '}
          <A href={`/runs?project=${encodeURIComponent(props.project.key)}`} class="text-accent-text hover:underline">
            See this project’s runs
          </A>
          .
        </>
      }
    >
      <Show when={res.error}>
        <div class="px-4 py-3">
          <ErrorBox error={res.error} />
        </div>
      </Show>
      <Show when={data.latest} fallback={<Show when={!res.error}><div class="p-3"><Skeleton rows={3} /></div></Show>}>
        {(d) => (
          <>
            <Show when={d().warnings.length}>
              <div class="flex gap-2 bg-amber-50 px-4 py-2.5 text-[14px] text-amber-900 dark:bg-amber-400/10 dark:text-amber-200" data-testid="runner-warnings">
                <TriangleAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <ul class="flex flex-col gap-0.5">
                  <For each={d().warnings}>{(w) => <li>{w}</li>}</For>
                </ul>
              </div>
            </Show>
            <Show when={d().can_edit} fallback={<Summary d={d()} />}>
              <Editor d={d()} onSaved={(x) => mutate(x)} />
            </Show>
          </>
        )}
      </Show>
    </Group>
  );
}

function People(props: { people: RunnerPerson[]; empty: string }) {
  return (
    <Show when={props.people.length} fallback={<span class="text-ink-3">{props.empty}</span>}>
      <span class="inline-flex flex-wrap justify-end gap-1.5">
        <For each={props.people}>
          {(p) => (
            <span
              class={cx(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[13px]',
                !p.exists || p.kind !== 'agent' ? 'bg-amber-50 text-amber-900 dark:bg-amber-400/15 dark:text-amber-200' : 'bg-fill text-ink-2',
              )}
              title={!p.exists ? 'No such user' : `${p.kind ?? ''}${p.role ? `, ${p.role}` : ', no role on this project'}${p.busy ? ', on a run now' : ''}`}
            >
              <Show when={p.kind === 'agent'}>
                <Bot class="size-3" aria-hidden="true" />
              </Show>
              {p.username}
              <span class="text-ink-3">{!p.exists ? 'missing' : p.role ?? 'no role'}</span>
              <Show when={p.busy}>
                <span class="size-1.5 rounded-full bg-accent" aria-label="on a run now" />
              </Show>
            </span>
          )}
        </For>
      </span>
    </Show>
  );
}

function Summary(props: { d: ProjectRunner }) {
  const s = () => props.d.settings;
  const list = (v: string[], none = 'Any') => (v.length ? v.join(', ') : none);
  return (
    <>
      <Row label="Agent runs">{s().enabled ? 'On' : 'Off'}</Row>
      <Row label="Agents">{s().adapters.join(', ')}{s().model ? ` · ${s().model}` : ''}</Row>
      <Row label="Pool">
        <People people={props.d.pool} empty="Nobody yet" />
      </Row>
      <Row label="Agents that may start runs">
        <People people={props.d.start_runs} empty="None (people with developer or above can)" />
      </Row>
      <Row label="Assigner">
        {s().assigner.username ? `${s().assigner.username}, ${s().assigner.enabled ? `every ${s().assigner.every_minutes} min` : 'off'}` : 'None'}
      </Row>
      <Row label="Only Ready tickets">{s().eligible.require_ready ? 'Yes' : 'No'}</Row>
      <Row label="Tags">{list(s().eligible.tags)}</Row>
      <Row label="Never with tags">{list(s().eligible.exclude_tags, 'None')}</Row>
      <Row label="Types">{list((s().eligible.types ?? []).map(label))}</Row>
      <Row label="Severities">{list(s().eligible.severities.map(label))}</Row>
      <Row label="Categories">{list(s().eligible.categories)}</Row>
      <Row label="Agent reports need tag">{s().eligible.agent_reports_need_tag ?? 'No extra rule'}</Row>
      <Row label="Limits">
        {s().max_concurrent} at once · {s().max_runs_per_day} a day ({props.d.today} today) · {s().max_minutes} min a run · {plural(s().max_attempts, 'try', 'tries')} per ticket
        {s().max_usd != null ? ` · US$${s().max_usd} cap` : ''}
      </Row>
      <Row label="Never-touch paths">{s().never_touch.length ? plural(s().never_touch.length, 'path') : 'None'}</Row>
      <Show when={s().never_touch.length}>
        <pre class="px-4 py-2 font-mono text-[12.5px] whitespace-pre-wrap text-ink-2">{s().never_touch.join('\n')}</pre>
      </Show>
      <Row label="Extra network hosts">{list(s().egress, 'None')}</Row>
      <Row label="Allowed tools">{s().allowed_tools ? plural(s().allowed_tools!.length, 'rule') : 'Default set'}</Row>
      <Show when={s().image}>
        <Row label="Sandbox image">
          <span class="font-mono text-[13px]">{s().image}</span>
        </Row>
      </Show>
      <p class="px-4 py-2.5 text-xs text-ink-3">Managers change these.</p>
    </>
  );
}

function Section(props: { title: string; hint?: string; children: JSX.Element }) {
  return (
    <fieldset class="flex flex-col gap-3 px-4 py-3">
      <legend class="contents">
        <span class="block text-[15px] font-semibold">{props.title}</span>
      </legend>
      <Show when={props.hint}>
        <p class="-mt-2 text-xs text-ink-3">{props.hint}</p>
      </Show>
      {props.children}
    </fieldset>
  );
}

function Check(props: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; id: string }) {
  return (
    <div class="flex items-start gap-3">
      <input id={props.id} type="checkbox" class="mt-0.5 size-5 shrink-0 accent-[var(--df-accent)]" checked={props.checked} onChange={(e) => props.onChange(e.currentTarget.checked)} />
      <label for={props.id} class="min-w-0 flex-1">
        <span class="block text-[15px]">{props.label}</span>
        <Show when={props.hint}>
          <span class="block text-xs text-ink-3">{props.hint}</span>
        </Show>
      </label>
    </div>
  );
}

function Editor(props: { d: ProjectRunner; onSaved: (d: ProjectRunner) => void }) {
  const [draft, setDraft] = createSignal<Draft>(toDraft(props.d.settings));
  const [busy, setBusy] = createSignal<string | null>(null);
  createEffect(on(() => props.d.settings, (s) => setDraft(toDraft(s)), { defer: true }));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const d = () => draft();
  const pending = (): RunnerSettingsPatch | null => {
    try {
      return diff(props.d.settings, fromDraft(d()));
    } catch {
      return null;
    }
  };
  const dirty = () => {
    const p = pending();
    return p === null || Object.keys(p).length > 0;
  };
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    let patch: RunnerSettingsPatch;
    try {
      patch = diff(props.d.settings, fromDraft(d()));
    } catch (err) {
      toast(errText(err), 'error');
      return;
    }
    if (!Object.keys(patch).length) return;
    setBusy('save');
    try {
      const out = await runs.updateProject(props.d.project, patch);
      props.onSaved(out);
      toast(out.warnings.length ? `Agent run settings saved, with ${plural(out.warnings.length, 'warning')}` : 'Agent run settings saved');
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(null);
    }
  };
  const dispatch = async () => {
    setBusy('dispatch');
    try {
      const out = await runs.dispatch(props.d.project);
      toast(`Assigner started: run ${out.run.id}`);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(null);
    }
  };
  const toggleAdapter = (a: string, on: boolean) => {
    const next = on ? [...new Set([...d().adapters, a])] : d().adapters.filter((x) => x !== a);
    if (!next.length) return;
    setDraft((x) => ({ ...x, adapters: next, defaultAdapter: next.includes(x.defaultAdapter) ? x.defaultAdapter : next[0]! }));
  };
  const s = () => props.d.settings;

  return (
    <form onSubmit={save} aria-label="Agent run settings" class="divide-y divide-line">
      <Section title="Runs">
        <Check
          id="rs-enabled"
          label="Allow agent runs in this project"
          hint="People with developer or above, and agents granted below, can start runs on eligible tickets."
          checked={d().enabled}
          onChange={(v) => set('enabled', v)}
        />
        <div class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-ink-2">Agents allowed</span>
          <div class="flex flex-wrap gap-x-5 gap-y-2">
            <For each={RUN_ADAPTERS}>
              {(a) => (
                <label class="flex items-center gap-2 text-[15px]">
                  <input type="checkbox" class="size-4.5 accent-[var(--df-accent)]" checked={d().adapters.includes(a)} onChange={(e) => toggleAdapter(a, e.currentTarget.checked)} />
                  {a}
                  <Show when={a === 'fake'}>
                    <span class="text-xs text-ink-3">(test agent)</span>
                  </Show>
                </label>
              )}
            </For>
          </div>
          <Show when={d().adapters.length > 1}>
            <label class="flex items-center gap-2 text-[14px] text-ink-2">
              Default
              <select
                class="h-8 rounded-lg bg-fill px-2 text-[14px] text-ink"
                value={d().defaultAdapter}
                onChange={(e) => set('defaultAdapter', e.currentTarget.value)}
              >
                <For each={d().adapters}>{(a) => <option value={a} selected={a === d().defaultAdapter}>{a}</option>}</For>
              </select>
            </label>
          </Show>
        </div>
        <Field label="Model" id="rs-model" hint="Blank: the agent’s default model.">
          <Input id="rs-model" value={d().model} onInput={(e) => set('model', e.currentTarget.value)} placeholder="Default" />
        </Field>
      </Section>

      <Section title="Who runs act as and who starts them">
        <Field label="Pool: agent users runs act as" id="rs-pool" hint="Comma-separated usernames. Each needs the developer role here, and works on one run at a time.">
          <Input id="rs-pool" value={d().pool} onInput={(e) => set('pool', e.currentTarget.value)} placeholder="run-claude-1, run-claude-2" />
        </Field>
        <Show when={props.d.pool.length}>
          <div class="-mt-1 flex justify-start">
            <People people={props.d.pool} empty="" />
          </div>
        </Show>
        <Field
          label="Agents that may start runs"
          id="rs-start"
          hint="Comma-separated agent usernames (such as the assigner), with the updater role. People with developer or above can always start runs."
        >
          <Input id="rs-start" value={d().start_runs} onInput={(e) => set('start_runs', e.currentTarget.value)} placeholder="yt-assigner" />
        </Field>
        <Show when={props.d.start_runs.length}>
          <div class="-mt-1 flex justify-start">
            <People people={props.d.start_runs} empty="" />
          </div>
        </Show>
      </Section>

      <Section title="Assigner" hint="An agent that picks eligible tickets and starts runs, giving a reason for each. It is added to the agents that may start runs.">
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Assigner username" id="rs-a-user">
            <Input id="rs-a-user" value={d().a_username} onInput={(e) => set('a_username', e.currentTarget.value)} placeholder="None" />
          </Field>
          <Field label="Every (minutes)" id="rs-a-every" hint="5 to 1440; it also runs when a run slot frees.">
            <Input id="rs-a-every" type="number" min="5" max="1440" inputmode="numeric" value={d().a_every} onInput={(e) => set('a_every', e.currentTarget.value)} />
          </Field>
        </div>
        <Field label="Assigner model" id="rs-a-model" hint="Blank: the default.">
          <Input id="rs-a-model" value={d().a_model} onInput={(e) => set('a_model', e.currentTarget.value)} placeholder="Default" />
        </Field>
        <Check id="rs-a-on" label="Run the assigner on its schedule" checked={d().a_enabled} onChange={(v) => set('a_enabled', v)} />
        <Show when={s().assigner.username}>
          <div>
            <Button size="sm" busy={busy() === 'dispatch'} onClick={() => void dispatch()} icon={<Bot class="size-4" aria-hidden="true" />}>
              Run the assigner now
            </Button>
          </div>
        </Show>
      </Section>

      <Section title="Which tickets runs take" hint="The server checks these on every start, whoever starts the run.">
        <Check
          id="rs-ready"
          label="Only Ready tickets"
          hint="Acceptance criteria present, no open blocker, not waiting on a person."
          checked={d().require_ready}
          onChange={(v) => set('require_ready', v)}
        />
        <Field label="Only tickets with any of these tags" id="rs-tags" hint="Comma-separated; blank: any tags.">
          <Input id="rs-tags" value={d().tags} onInput={(e) => set('tags', e.currentTarget.value)} placeholder="Any" />
        </Field>
        <Field label="Never tickets with these tags" id="rs-xtags" hint="Comma-separated, e.g. needs-human, runner-failed.">
          <Input id="rs-xtags" value={d().exclude_tags} onInput={(e) => set('exclude_tags', e.currentTarget.value)} placeholder="None" />
        </Field>
        <Field label="Only these categories" id="rs-cats" hint="Comma-separated; blank: any category.">
          <Input id="rs-cats" value={d().categories} onInput={(e) => set('categories', e.currentTarget.value)} placeholder="Any" />
        </Field>
        <div class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-ink-2">Only these types (none ticked: any)</span>
          <div class="flex flex-wrap gap-x-4 gap-y-2">
            <For each={TICKET_TYPES}>
              {(t) => (
                <label class="flex items-center gap-1.5 text-[14px]">
                  <input
                    type="checkbox"
                    class="size-4 accent-[var(--df-accent)]"
                    checked={d().types.includes(t)}
                    onChange={(e) => set('types', e.currentTarget.checked ? [...d().types, t] : d().types.filter((x) => x !== t))}
                  />
                  {label(t)}
                </label>
              )}
            </For>
          </div>
        </div>
        <div class="flex flex-col gap-1.5">
          <span class="text-[13px] font-medium text-ink-2">Only these severities (none ticked: any)</span>
          <div class="flex flex-wrap gap-x-4 gap-y-2">
            <For each={SEVERITIES}>
              {(sv) => (
                <label class="flex items-center gap-1.5 text-[14px]">
                  <input
                    type="checkbox"
                    class="size-4 accent-[var(--df-accent)]"
                    checked={d().severities.includes(sv)}
                    onChange={(e) => set('severities', e.currentTarget.checked ? [...d().severities, sv] : d().severities.filter((x) => x !== sv))}
                  />
                  {label(sv)}
                </label>
              )}
            </For>
          </div>
        </div>
        <Field label="Tickets reported by an agent need this tag" id="rs-agenttag" hint="A person adds it before a run may take the ticket. Blank: no extra rule.">
          <Input id="rs-agenttag" value={d().agent_tag} onInput={(e) => set('agent_tag', e.currentTarget.value)} placeholder="No extra rule" />
        </Field>
      </Section>

      <Section title="Limits" hint={`${props.d.today} run(s) started today.`}>
        <div class="grid grid-cols-2 gap-3">
          <Field label="Runs at once" id="rs-conc">
            <Input id="rs-conc" type="number" min="1" max="20" inputmode="numeric" value={d().max_concurrent} onInput={(e) => set('max_concurrent', e.currentTarget.value)} />
          </Field>
          <Field label="Runs a day" id="rs-day">
            <Input id="rs-day" type="number" min="1" max="500" inputmode="numeric" value={d().max_runs_per_day} onInput={(e) => set('max_runs_per_day', e.currentTarget.value)} />
          </Field>
          <Field label="Minutes a run" id="rs-min">
            <Input id="rs-min" type="number" min="5" max="600" inputmode="numeric" value={d().max_minutes} onInput={(e) => set('max_minutes', e.currentTarget.value)} />
          </Field>
          <Field label="Tries per ticket" id="rs-tries" hint="Then a person looks.">
            <Input id="rs-tries" type="number" min="1" max="20" inputmode="numeric" value={d().max_attempts} onInput={(e) => set('max_attempts', e.currentTarget.value)} />
          </Field>
        </div>
        <Field label="Dollar cap per run (US$)" id="rs-usd" hint="Claude only. Blank: no cap; cost is still recorded and shown in A$.">
          <Input id="rs-usd" type="number" min="0.1" max="1000" step="0.1" inputmode="decimal" value={d().max_usd} onInput={(e) => set('max_usd', e.currentTarget.value)} placeholder="No cap" />
        </Field>
      </Section>

      <Section title="Safety">
        <Field
          label="Never-touch paths"
          id="rs-never"
          hint="One path glob per line, relative to the repository root (e.g. .github/workflows/**, **/.env*). A run that changes one opens no change and waits on a person."
        >
          <TextArea id="rs-never" class="font-mono text-[13px]!" value={d().never_touch} onInput={(e) => set('never_touch', e.currentTarget.value)} placeholder=".github/workflows/**" />
        </Field>
        <Field label="Extra network hosts" id="rs-egress" hint="One host per line, added to the global allowlist for this project's runs (e.g. registry.example.com, *.example.com).">
          <TextArea id="rs-egress" class="min-h-16! font-mono text-[13px]!" value={d().egress} onInput={(e) => set('egress', e.currentTarget.value)} placeholder="None" />
        </Field>
        <Field label="Allowed tools" id="rs-tools" hint="One Claude Code rule per line, such as Read or Bash(npm:*). Blank: the default set.">
          <TextArea id="rs-tools" class="min-h-16! font-mono text-[13px]!" value={d().allowed_tools} onInput={(e) => set('allowed_tools', e.currentTarget.value)} placeholder="Default set" />
        </Field>
        <Field label="Sandbox image" id="rs-image" hint="Built FROM dragonfly-sandbox. Blank: the runner’s default.">
          <Input id="rs-image" class="font-mono" value={d().image} onInput={(e) => set('image', e.currentTarget.value)} placeholder="Default" />
        </Field>
      </Section>

      <div class="flex items-center justify-end gap-2 px-4 py-3">
        <Show when={dirty()}>
          <Button size="sm" onClick={() => setDraft(toDraft(props.d.settings))}>
            Discard
          </Button>
        </Show>
        <Button type="submit" size="sm" variant="primary" busy={busy() === 'save'} disabled={!dirty()}>
          Save agent run settings
        </Button>
      </div>
    </form>
  );
}
