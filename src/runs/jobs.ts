// Scheduled job kinds (DF-44): what a scheduled run does, mapped from a schedule's kind to the brief its session gets
// and the named abilities its run token carries. `prompt` is built in: the schedule's own Markdown instructions plus
// the standard project context. Add a kind with registerJobKind (e.g. the nightly skills curator, `curate_skills`,
// which will add the ability `propose_skill_change` and a context builder that lists the skills to review).
//
// A scheduled run's token is capped at the viewer role on its project (it reads everything a viewer can) and always
// has the `chat` ability (it may post in its project's channels and ticket threads). It can't claim, report, note,
// change or tag tickets, start or stop runs, merge, or change settings. A kind's extra abilities are checked where
// the action lives, with runAbility(actor, name).
import type { Actor, Service } from '../service.js';
import { oneLine } from '../text.js';
import { CONTEXT_MAX } from './context.js';

type Row = Record<string, any>;

/** Every scheduled run's token has these. */
export const BASE_ABILITIES = ['chat'] as const;

export interface ScheduledPackInput {
  run: { id: number; minutes: number; agent: string };
  schedule: { id: number; name: string; kind: string; prompt: string; time: string; time_zone: string; options: Row };
  /** The slot it was queued for, in the schedule's local time (null when started some other way). */
  slot: string | null;
  /** The project as get_project returns it to the run's agent: working agreement, skills, members and so on. */
  project: Row;
  /** The run's agent user, for builders that read more (through the service, as this actor). */
  actor: Actor;
  /** The abilities the run's token has (BASE_ABILITIES plus the kind's). */
  abilities: string[];
  /** The server, for builders that gather their own data (the run's start time is svc's clock). */
  svc: Service;
}

/** A setting a job kind reads from its schedule's options, shown in the schedule editor (whole numbers only, for now). */
export interface JobOption {
  key: string;
  label: string;
  hint: string;
  type: 'integer';
  default: number;
  min: number;
  max: number;
}

export interface JobKind {
  kind: string;
  /** Shown in the schedule editor. */
  label: string;
  /** One line on what it does. */
  description: string;
  /** Whether the schedule must carry a prompt (instructions). */
  needs_prompt: boolean;
  /** Named abilities the run's token gets beyond BASE_ABILITIES. */
  abilities: string[];
  /** The brief (Markdown) the session is given. */
  context(i: ScheduledPackInput): string;
  /** Lines added to the fixed system prompt. */
  system?: string[];
  /** Settings it reads from the schedule's options. */
  options?: JobOption[];
}

const KINDS = new Map<string, JobKind>();

export function registerJobKind(k: JobKind) {
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(k.kind)) throw new Error(`job kind "${k.kind}": use lower_snake_case`);
  KINDS.set(k.kind, k);
}
export function jobKind(kind: string): JobKind | undefined {
  return KINDS.get(kind);
}
export function jobKinds(): JobKind[] {
  return [...KINDS.values()];
}

/** The abilities a scheduled run of this kind holds. */
export function abilitiesOf(kind: string | null | undefined): string[] {
  const k = kind ? KINDS.get(kind) : undefined;
  return [...new Set([...BASE_ABILITIES, ...(k?.abilities ?? [])])];
}

/** Whether the actor is a run token holding a named ability (people and ordinary tokens never do). */
export function runAbility(actor: Actor, name: string): boolean {
  return !!actor.run?.abilities?.includes(name);
}

// ---------------------------------------------------------------- the standard context

const block = (title: string, body: string | null | undefined) => (body && body.trim() ? `## ${title}\n\n${body.trim()}\n` : '');

/** What every scheduled run is told about itself, its project and what it may do. Kinds wrap their own part in it. */
export function scheduledPack(i: ScheduledPackInput, task: { title: string; body: string }): string {
  const p = i.project;
  const wa = p.working_agreement ?? {};
  const skills = (p.skills ?? []).map((s: Row) => `- \`${s.name}\`: ${oneLine(s.description)}`).join('\n');
  const extra = i.abilities.filter((a) => !(BASE_ABILITIES as readonly string[]).includes(a));
  const can = [
    `- Read anything in ${p.key} a viewer can: search_issues, get_issue, get_project, issue_timeline, list_runs, chat_read and the other read tools.`,
    `- Post in ${p.key}'s chat channels and ticket threads: chat_post (issue_thread gets or starts a ticket's thread). Workspace channels too.`,
    ...extra.map((a) => `- ${a.replace(/_/g, ' ')} (an ability this kind of run has).`),
    '- Nothing else: no claiming, reporting, notes, field or tag changes, runs, merges or settings. The server refuses them; do not try.',
  ].join('\n');
  const parts = [
    `# Scheduled run ${i.run.id}: ${i.schedule.name} (${p.key})\n`,
    `You are \`${i.run.agent}\`, started by the schedule "${i.schedule.name}" (${i.schedule.kind}, ${i.schedule.time} ${i.schedule.time_zone}${i.slot ? `; this is the ${i.slot} run` : ''}). This run has no ticket. You have ${i.run.minutes} minutes; the run is stopped at the limit.\n`,
    block(task.title, task.body),
    block('Project', [`**${p.key}: ${oneLine(p.name)}**`, p.description ? `\n${String(p.description).slice(0, 4000)}` : ''].join('\n')),
    block('Working agreement: instructions', wa.instructions),
    block('Working agreement: no-go areas', wa.no_go_areas),
    block('Skills', skills ? `${skills}\n\nLoad one with the \`get_skill\` tool when its description matches what you are doing.` : ''),
    block('What you can do', can),
    block('How to finish', 'When you are done, stop, and end with a few lines saying what you did and what you found. That message is kept with the run.'),
  ];
  const s = parts.filter(Boolean).join('\n');
  return Buffer.byteLength(s) <= CONTEXT_MAX ? s : Buffer.from(s).subarray(0, CONTEXT_MAX - 200).toString('utf8').replace(/�*$/, '') + '\n\n…(the brief was cut at 60 KB)\n';
}

registerJobKind({
  kind: 'prompt',
  label: 'Prompt',
  description: "The schedule's own instructions, with the project's context",
  needs_prompt: true,
  abilities: [],
  context: (i) => scheduledPack(i, { title: 'Instructions', body: i.schedule.prompt || '_No instructions were given: report that, and stop._' }),
});
