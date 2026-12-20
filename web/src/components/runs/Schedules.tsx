// The project's Agents tab → Scheduled runs (DF-44): each schedule with its time, days and time zone, whether it is on,
// when it is next due and how its last run went. Managers add, edit, turn on and off, and archive schedules; nothing is
// deleted.
import { For, Show, createResource, createSignal } from 'solid-js';
import { A } from '@solidjs/router';
import { CalendarClock, Pencil, Plus } from 'lucide-solid';
import { ApiError, WEEKDAYS, schedules, type JobKindInfo, type Project, type ProjectSchedules, type Schedule, type ScheduleInput, type Weekday } from '../../lib/api';
import { dateTime, label } from '../../lib/format';
import { runReasonText } from '../../lib/runs';
import { safe } from '../../lib/resource';
import { toast } from '../../lib/store';
import { Button, ErrorBox, Field, Group, Input, Select, Skeleton, TextArea, cx } from '../ui';
import { RunStateBadge } from './RunBits';

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? `. ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e));
const DAY_TEXT: Record<Weekday, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

/** "Every day", "Weekdays", or "Mon, Wed, Fri". */
export function daysText(days: readonly string[]): string {
  const set = new Set(days);
  if (WEEKDAYS.every((d) => set.has(d))) return 'Every day';
  if (set.size === 5 && ['mon', 'tue', 'wed', 'thu', 'fri'].every((d) => set.has(d))) return 'Weekdays';
  if (set.size === 2 && set.has('sat') && set.has('sun')) return 'Weekends';
  return WEEKDAYS.filter((d) => set.has(d)).map((d) => DAY_TEXT[d]).join(', ');
}

export function Schedules(props: { project: Project }) {
  const [res, { mutate, refetch }] = createResource(() => props.project.key, (k) => schedules.list(k));
  const data = safe(res);
  const [editing, setEditing] = createSignal<number | 'new' | null>(null);
  const replace = (s: Schedule) =>
    mutate((cur) => (cur ? { ...cur, schedules: s.archived ? cur.schedules.filter((x) => x.id !== s.id) : cur.schedules.some((x) => x.id === s.id) ? cur.schedules.map((x) => (x.id === s.id ? s : x)) : [...cur.schedules, s] } : cur));
  return (
    <Group
      title="Scheduled runs"
      class="mt-6"
      action={
        <Show when={data.latest?.can_edit && editing() !== 'new'}>
          <Button size="sm" variant="plain" icon={<Plus class="size-4" aria-hidden="true" />} onClick={() => setEditing('new')}>
            Add schedule
          </Button>
        </Show>
      }
      footer={
        <>
          A schedule queues an agent run at a time of day; the run has no ticket, reads the project and can post in its chat. It counts toward the project’s runs a day,
          and waits for Setup → Agent runs to be on. A run missed while the server was down starts when it comes back, if that is within{' '}
          {data.latest?.catch_up_hours ?? 6} hours.{' '}
          <A href={`/runs?project=${encodeURIComponent(props.project.key)}&job=scheduled`} class="text-accent-text hover:underline">
            Scheduled runs so far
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
      <Show when={data.latest} fallback={<Show when={!res.error}><div class="p-3"><Skeleton rows={2} /></div></Show>}>
        {(d) => (
          <>
            <Show when={editing() === 'new'}>
              <ScheduleForm
                d={d()}
                onCancel={() => setEditing(null)}
                onSaved={(s) => {
                  replace(s);
                  setEditing(null);
                  toast(`Schedule “${s.name}” added`);
                }}
              />
            </Show>
            <For each={d().schedules} fallback={<Show when={editing() !== 'new'}><p class="px-4 py-3 text-[15px] text-ink-3">{d().can_edit ? 'No scheduled runs yet. Add one to start a run every night, or on chosen days.' : 'No scheduled runs. Managers add them.'}</p></Show>}>
              {(s) => (
                <Show
                  when={editing() === s.id}
                  fallback={<ScheduleRow s={s} onEdit={() => setEditing(s.id)} onSaved={replace} />}
                >
                  <ScheduleForm
                    d={d()}
                    schedule={s}
                    onCancel={() => setEditing(null)}
                    onSaved={(next) => {
                      replace(next);
                      setEditing(null);
                      toast(next.archived ? `Schedule “${next.name}” archived` : `Schedule “${next.name}” saved`);
                      if (next.archived) void refetch();
                    }}
                  />
                </Show>
              )}
            </For>
          </>
        )}
      </Show>
    </Group>
  );
}

function ScheduleRow(props: { s: Schedule; onEdit: () => void; onSaved: (s: Schedule) => void }) {
  const s = () => props.s;
  const [busy, setBusy] = createSignal(false);
  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      const out = await schedules.update(s().id, { enabled: on });
      props.onSaved(out);
      toast(on ? `“${out.name}” is on` : `“${out.name}” is off`);
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const slot = () => s().last_slot;
  return (
    <div class="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-start sm:gap-4" data-schedule={s().id} data-testid="schedule-row">
      <CalendarClock class={cx('mt-0.5 hidden size-5 shrink-0 sm:block', s().enabled ? 'text-accent-text' : 'text-ink-3')} aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <p class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class="text-[15px] font-medium">{s().name}</span>
          <span class="rounded-full bg-fill px-2 py-0.5 text-[12px] text-ink-2">{label(s().kind)}</span>
          <Show when={!s().enabled}>
            <span class="rounded-full bg-zinc-100 px-2 py-0.5 text-[12px] text-zinc-600 dark:bg-zinc-400/15 dark:text-zinc-400">Off</span>
          </Show>
        </p>
        <p class="mt-0.5 text-[14px] text-ink-2">
          {daysText(s().days)} at <span class="tabular-nums">{s().time}</span> <span class="text-ink-3">({s().time_zone})</span>
          {s().agent ? ` · as ${s().agent}` : ' · as a pool user'}
        </p>
        <p class="mt-0.5 text-[13px] text-ink-3">
          <Show when={s().next_due_at} fallback={<span>Not scheduled while it is off</span>}>
            <span data-testid="schedule-next" title={`${s().next_due_local} ${s().time_zone}`}>
              Next {dateTime(s().next_due_at)}
            </span>
          </Show>
        </p>
        <Show when={s().last_run || slot()}>
          <p class="mt-1 flex flex-wrap items-center gap-1.5 text-[13px] text-ink-2">
            <span class="text-ink-3">Last</span>
            <Show
              when={s().last_run}
              fallback={<span>{slot()!.local_time}: {slot()!.outcome}{slot()!.reason ? ` (${runReasonText(slot()!.reason)})` : ''}</span>}
            >
              {(r) => (
                <>
                  <A href={`/runs/${r().id}`} class="font-mono text-accent-text hover:underline">
                    run {r().id}
                  </A>
                  <RunStateBadge state={r().state} />
                  <span class="text-ink-3">{dateTime(r().created_at)}</span>
                </>
              )}
            </Show>
            <Show when={slot() && slot()!.outcome !== 'queued'}>
              <span class="text-amber-700 dark:text-amber-300" title={slot()!.detail ?? ''}>
                · {slot()!.local_time} {slot()!.outcome}
                {slot()!.reason ? `: ${runReasonText(slot()!.reason)}` : ''}
              </span>
            </Show>
          </p>
        </Show>
      </div>
      <Show when={s().can_edit}>
        <div class="flex shrink-0 items-center gap-2">
          <label class="inline-flex items-center gap-2 text-[13px] text-ink-2">
            <input type="checkbox" class="size-5 accent-[var(--df-accent)]" checked={s().enabled} disabled={busy()} onChange={(e) => void toggle(e.currentTarget.checked)} aria-label={`${s().name} on`} />
            On
          </label>
          <Button size="sm" variant="plain" icon={<Pencil class="size-4" aria-hidden="true" />} onClick={() => props.onEdit()} aria-label={`Edit ${s().name}`}>
            Edit
          </Button>
        </div>
      </Show>
    </div>
  );
}

interface Draft {
  name: string;
  kind: string;
  prompt: string;
  time: string;
  time_zone: string;
  days: Weekday[];
  agent: string;
  minutes: string;
  enabled: boolean;
  /** The job kind's options (e.g. the curator's window_hours), as typed. */
  options: Record<string, string>;
}

function ScheduleForm(props: { d: ProjectSchedules; schedule?: Schedule; onCancel: () => void; onSaved: (s: Schedule) => void }) {
  const cur = props.schedule;
  const [draft, setDraft] = createSignal<Draft>({
    name: cur?.name ?? '',
    kind: cur?.kind ?? props.d.kinds[0]?.kind ?? 'prompt',
    prompt: cur?.prompt ?? '',
    time: cur?.time ?? '03:00',
    time_zone: cur?.time_zone ?? props.d.time_zone,
    days: cur?.days ? [...cur.days] : [...WEEKDAYS],
    agent: cur?.agent ?? '',
    minutes: cur?.max_minutes == null ? '' : String(cur.max_minutes),
    enabled: cur?.enabled ?? true,
    options: Object.fromEntries(Object.entries(cur?.options ?? {}).map(([k, v]) => [k, v == null ? '' : String(v)])),
  });
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((x) => ({ ...x, [k]: v }));
  const kind = (): JobKindInfo | undefined => props.d.kinds.find((k) => k.kind === draft().kind);
  const id = (f: string) => `sch-${cur?.id ?? 'new'}-${f}`;
  const body = (): ScheduleInput => {
    const d = draft();
    const minutes = d.minutes.trim() ? Number(d.minutes) : null;
    if (minutes !== null && !Number.isInteger(minutes)) throw new Error('Minutes must be a whole number, or blank for the project’s limit');
    const options: Record<string, unknown> = {};
    for (const o of kind()?.options ?? []) {
      const v = (d.options[o.key] ?? '').trim();
      if (!v) continue;
      const n = Number(v);
      if (!Number.isInteger(n)) throw new Error(`${o.label} must be a whole number`);
      options[o.key] = n;
    }
    return {
      options,
      name: d.name.trim(), kind: d.kind, prompt: d.prompt, time: d.time, time_zone: d.time_zone.trim(), days: WEEKDAYS.filter((x) => d.days.includes(x)),
      agent: d.agent.trim() || null, max_minutes: minutes, enabled: d.enabled,
    };
  };
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setError(null);
    setBusy('save');
    try {
      const b = body();
      props.onSaved(cur ? await schedules.update(cur.id, b) : await schedules.create(props.d.project, b));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const archive = async () => {
    if (!cur || !confirm(`Archive “${cur.name}”? It stops, and is hidden from this list. Its runs are kept.`)) return;
    setBusy('archive');
    try {
      props.onSaved(await schedules.update(cur.id, { archived: true }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const toggleDay = (d: Weekday, on: boolean) => set('days', on ? [...new Set([...draft().days, d])] : draft().days.filter((x) => x !== d));
  return (
    <form onSubmit={save} class="flex flex-col gap-4 bg-fill/30 px-4 py-4" aria-label={cur ? `Edit schedule ${cur.name}` : 'New schedule'}>
      <Show when={error()}>
        <ErrorBox error={error()} />
      </Show>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Name" id={id('name')}>
          <Input id={id('name')} value={draft().name} onInput={(e) => set('name', e.currentTarget.value)} placeholder="Nightly digest" required maxLength={80} />
        </Field>
        <Field label="Job" id={id('kind')} hint={kind()?.description}>
          <Select id={id('kind')} value={draft().kind} onChange={(e) => set('kind', e.currentTarget.value)} options={props.d.kinds.map((k) => ({ value: k.kind, label: k.label }))} />
        </Field>
      </div>
      <Show when={kind()?.needs_prompt !== false}>
        <Field label="Instructions" id={id('prompt')} hint="Markdown. The session gets these with the project’s working agreement and skills. It can read the project and post in its chat, nothing else.">
          <TextArea
            id={id('prompt')}
            value={draft().prompt}
            onInput={(e) => set('prompt', e.currentTarget.value)}
            placeholder="Read the tickets changed today and post a short digest in the project channel."
            class="min-h-28 font-mono text-[14px]"
          />
        </Field>
      </Show>
      <Show when={kind()?.options?.length}>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <For each={kind()!.options!}>
            {(o) => (
              <Field label={o.label} id={id(`opt-${o.key}`)} hint={`${o.hint}. Blank: ${o.default}.`}>
                <Input
                  id={id(`opt-${o.key}`)}
                  inputmode="numeric"
                  value={draft().options[o.key] ?? ''}
                  placeholder={String(o.default)}
                  onInput={(e) => set('options', { ...draft().options, [o.key]: e.currentTarget.value })}
                />
              </Field>
            )}
          </For>
        </div>
      </Show>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field label="Time of day" id={id('time')}>
          <Input id={id('time')} type="time" value={draft().time} onInput={(e) => set('time', e.currentTarget.value)} required />
        </Field>
        <Field label="Time zone" id={id('tz')} hint="An IANA name">
          <Input id={id('tz')} value={draft().time_zone} onInput={(e) => set('time_zone', e.currentTarget.value)} placeholder="Australia/Sydney" required />
        </Field>
        <Field label="Minutes a run" id={id('minutes')} hint="Blank: the project’s limit">
          <Input id={id('minutes')} inputmode="numeric" value={draft().minutes} onInput={(e) => set('minutes', e.currentTarget.value)} />
        </Field>
      </div>
      <fieldset class="flex flex-col gap-1.5">
        <legend class="mb-1.5 text-[13px] font-medium text-ink-2">Days</legend>
        <div class="flex flex-wrap gap-2">
          <For each={WEEKDAYS}>
            {(d) => (
              <label class={cx('inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[13px] ring-1', draft().days.includes(d) ? 'bg-accent-soft text-accent-text ring-transparent' : 'ring-line')}>
                <input type="checkbox" class="sr-only" checked={draft().days.includes(d)} onChange={(e) => toggleDay(d, e.currentTarget.checked)} />
                {DAY_TEXT[d]}
              </label>
            )}
          </For>
        </div>
      </fieldset>
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Act as" id={id('agent')} hint="An agent user with a role here. Blank: a free user from the project’s pool.">
          <Input id={id('agent')} value={draft().agent} onInput={(e) => set('agent', e.currentTarget.value)} placeholder="pool" />
        </Field>
        <label class="flex items-center gap-3 self-end pb-2">
          <input type="checkbox" class="size-5 accent-[var(--df-accent)]" checked={draft().enabled} onChange={(e) => set('enabled', e.currentTarget.checked)} />
          <span class="text-[15px]">On</span>
        </label>
      </div>
      <div class="flex flex-wrap justify-end gap-2">
        <Show when={cur}>
          <Button variant="danger" class="mr-auto" busy={busy() === 'archive'} onClick={() => void archive()}>
            Archive
          </Button>
        </Show>
        <Button onClick={() => props.onCancel()}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy() === 'save'}>
          {cur ? 'Save schedule' : 'Add schedule'}
        </Button>
      </div>
    </form>
  );
}
