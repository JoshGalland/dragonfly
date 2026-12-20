// Request schemas for agent runs (0.15.0): runner settings per project and globally, starting and stopping runs, and the
// runner protocol (register, lease, heartbeat, log, finish). Shared by the REST API and the MCP tools.
import { z } from 'zod';
import { LIVE_RUN_STATES, RUN_ADAPTERS, RUN_STATES, SEVERITIES, TICKET_TYPES } from '../enums.js';

const username = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/, 'a username');
const tagName = z.string().trim().min(1).max(50);
const glob = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\s\0]+$/, 'a path glob without spaces, e.g. .github/workflows/** or **/.env*')
  .refine((v) => !v.startsWith('/') && !v.split('/').includes('..'), 'a path relative to the repository root, without ..');
const host = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(\*\.)?[a-z0-9]([a-z0-9-]{0,62}\.)*[a-z0-9-]{1,63}(:\d{1,5})?$/, 'a host name such as registry.example.com, *.example.com or host:port');
const toolSpec = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_*:().\-\s/]+$/, 'a Claude Code tool rule such as Read, Bash(npm:*) or mcp__dragonfly__*');

/** Which issues a run may take. Every start is checked against it on the server, whoever starts the run. */
export const Eligibility = z.object({
  require_ready: z.boolean().optional().describe('Only Ready tickets: acceptance criteria present, no open blocker, not in feedback (default true)'),
  tags: z.array(tagName).max(50).optional().describe('Only tickets with any of these tags (empty: any)'),
  exclude_tags: z.array(tagName).max(50).optional().describe('Never tickets with any of these tags (default needs-human, runner-failed)'),
  types: z.array(z.enum(TICKET_TYPES)).max(TICKET_TYPES.length).optional().describe('Only these ticket types (empty: any)'),
  severities: z.array(z.enum(SEVERITIES)).max(SEVERITIES.length).optional().describe('Only these severities (empty: any)'),
  categories: z.array(z.string().trim().min(1).max(100)).max(50).optional().describe('Only these categories (empty: any)'),
  agent_reports_need_tag: tagName
    .nullable()
    .optional()
    .describe('Tickets reported by an agent are eligible only once a person adds this tag (default agent-ok); null: no extra rule'),
});

export const AssignerSettings = z.object({
  username: username.nullable().optional().describe('The agent user that dispatches runs; it must be in start_runs'),
  enabled: z.boolean().optional().describe('Run the assigner on a schedule'),
  every_minutes: z.number().int().min(5).max(1440).optional().describe('How often the assigner runs (default 30); it also runs when a run slot frees'),
  model: z.string().trim().max(100).nullable().optional(),
});

/** A project's runner settings (manager). Omitted keys are kept. */
export const UpdateRunnerSettings = z.object({
  enabled: z.boolean().optional().describe('Allow agent runs in this project (default false)'),
  adapters: z.array(z.enum(RUN_ADAPTERS)).min(1).max(RUN_ADAPTERS.length).optional().describe('Allowed adapters, the first is the default. fake is a test agent'),
  model: z.string().trim().max(100).nullable().optional().describe('Model for the adapter; null: its default'),
  pool: z.array(username).max(20).optional().describe('Agent users runs act as (developer on this project); one live run each'),
  start_runs: z.array(username).max(20).optional().describe('Agent users granted start_runs here, such as the project assigner. People with developer or above can always start runs'),
  assigner: AssignerSettings.optional(),
  eligible: Eligibility.optional(),
  max_concurrent: z.number().int().min(1).max(20).optional().describe('Live runs in this project at once (default 2)'),
  max_runs_per_day: z.number().int().min(1).max(500).optional().describe('Runs started per day, in the server time zone (default 5)'),
  max_minutes: z.number().int().min(5).max(600).optional().describe('Wall-clock limit per run (default 45)'),
  max_attempts: z.number().int().min(1).max(20).optional().describe('Runs per ticket before it needs a person (default 2)'),
  max_usd: z.number().min(0.1).max(1000).nullable().optional().describe('Optional dollar cap per run (Claude only); off by default'),
  never_touch: z.array(glob).max(100).optional().describe('Path globs a run must not change; a run whose diff touches one opens no change and waits on a person'),
  allowed_tools: z.array(toolSpec).max(100).nullable().optional().describe('Claude Code --allowedTools rules; null: the default set'),
  egress: z.array(host).max(50).optional().describe('Hosts added to the global egress allowlist for this project'),
  image: z.string().trim().max(200).regex(/^[a-z0-9][a-z0-9._\/:@-]*$/).nullable().optional().describe('Sandbox image for this project (built FROM dragonfly-sandbox); null: the runner default'),
});

/** Global runner settings (administrators). */
export const UpdateGlobalRunner = z.object({
  paused: z.boolean().optional().describe('Pause: no run is leased (live runs carry on unless stop_all)'),
  stop_all: z.boolean().optional().describe('With paused: also stop every live run'),
  max_concurrent: z.number().int().min(1).max(50).optional().describe('Work runs at once across every runner (default 2)'),
  time_zone: z.string().trim().max(64).optional().describe('IANA time zone for daily run counts, e.g. Australia/Sydney (default UTC)'),
  aud_per_usd: z.number().min(0.01).max(100).optional().describe('Exchange rate used to show run cost in AUD beside USD'),
});

export const StartRun = z.object({
  reason: z.string().trim().max(500).optional().describe('One line saying why this run, recorded with it (required for agents such as the assigner)'),
  adapter: z.enum(RUN_ADAPTERS).optional().describe("Default: the project's first allowed adapter"),
  model: z.string().trim().max(100).optional().describe("Model (or for the fake adapter its mode: auto, handoff, never-touch, sleep, silent, probe)"),
  minutes: z.number().int().min(1).max(600).optional().describe("Wall-clock limit; at most the project's max_minutes"),
});

export const StopRun = z.object({ note: z.string().trim().max(500).optional() });

export const RunsQuery = z.object({
  project: z.string().optional(),
  issue: z.string().optional().describe('Ticket key'),
  state: z.enum(RUN_STATES).optional(),
  live: z.boolean().optional().describe(`Only live runs (${LIVE_RUN_STATES.join(', ')})`),
  job: z.enum(['work', 'dispatch', 'scheduled']).optional(),
  schedule: z.coerce.number().int().optional().describe('Only runs started by this schedule (its id)'),
  limit: z.number().int().min(1).max(200).default(50),
  before: z.number().int().optional().describe('Page back: runs with an id below this'),
});

export const LogQuery = z.object({
  offset: z.number().int().min(0).default(0).describe('Byte offset to read from (next_offset of the previous page)'),
  limit: z.number().int().min(1).max(1024 * 1024).default(256 * 1024),
});

export const EligibleQuery = z.object({ project: z.string() });

// ---------------------------------------------------------------- runner protocol (runner scope)

export const RunnerRegister = z.object({
  name: username.optional().describe('Defaults to the runner user name'),
  version: z.string().max(40).optional(),
  adapters: z.array(z.enum(RUN_ADAPTERS)).max(RUN_ADAPTERS.length).default(['claude']),
  labels: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  max_concurrency: z.number().int().min(1).max(50).default(2),
  executor: z.enum(['docker', 'local']).default('docker'),
});

export const RunnerLease = z.object({});

const usage = z
  .object({
    cost_usd: z.number().min(0).max(100000).optional(),
    input_tokens: z.number().int().min(0).optional(),
    output_tokens: z.number().int().min(0).optional(),
    cache_read_tokens: z.number().int().min(0).optional(),
    cache_write_tokens: z.number().int().min(0).optional(),
    turns: z.number().int().min(0).optional(),
    tool_calls: z.number().int().min(0).optional(),
    egress_refused: z.number().int().min(0).optional(),
  })
  .strict();
export type Usage = z.infer<typeof usage>;

export const RunnerHeartbeat = z.object({
  state: z.enum(['starting', 'running']).optional(),
  phase: z.enum(['context', 'act', 'verify', 'finishing']).optional(),
  usage: usage.optional(),
});

export const RunnerLog = z.object({
  lines: z
    .array(z.object({ at: z.string().max(40).optional(), stream: z.enum(['runner', 'agent', 'stderr', 'egress']).default('agent'), text: z.string().max(64 * 1024) }))
    .max(2000),
});

export const RunnerFinish = z.object({
  state: z.enum(['succeeded', 'failed', 'cancelled', 'timed_out']),
  reason: z.string().max(60).optional().describe('exit_code, no_handoff, no_go_path, timed_out, cancelled, runner_error, sandbox_error'),
  detail: z.string().max(4000).optional(),
  exit_code: z.number().int().nullable().optional(),
  usage: usage.optional(),
  summary: z.string().max(20000).optional(),
  head_sha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().optional(),
  never_touch_hits: z.array(z.string().max(500)).max(200).optional(),
});

// ---------------------------------------------------------------- scheduled runs (DF-44)

const weekday = z.enum(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
const scheduleFields = {
  name: z.string().trim().min(1).max(80).describe('A name, unique in the project, e.g. "Nightly skills review"'),
  kind: z.string().trim().min(1).max(40).describe('The job kind: prompt (the schedule\'s own instructions) or a built-in kind'),
  prompt: z.string().max(20000).describe('Markdown instructions the session gets with the project context (kind prompt)'),
  time: z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a 24-hour time such as 03:00').describe('Time of day it is due, HH:MM'),
  time_zone: z.string().trim().min(1).max(64).describe("IANA time zone, e.g. Australia/Sydney (default: the runner time zone)"),
  days: z.array(weekday).min(1).max(7).describe('Days of the week it runs (default every day)'),
  enabled: z.boolean().describe('Off: no run is queued (default on)'),
  agent: username.nullable().describe('The agent user runs act as; null: a free user from the project pool'),
  adapter: z.enum(RUN_ADAPTERS).nullable().describe("null: the project's default adapter"),
  model: z.string().trim().max(100).nullable().describe("null: the project's model"),
  max_minutes: z.number().int().min(1).max(600).nullable().describe("Wall-clock limit per run, at most the project's max_minutes; null: the project's"),
  options: z.record(z.string(), z.unknown()).describe('Settings for a built-in job kind'),
};

export const CreateSchedule = z.object({
  name: scheduleFields.name,
  kind: scheduleFields.kind.default('prompt'),
  prompt: scheduleFields.prompt.default(''),
  time: scheduleFields.time,
  time_zone: scheduleFields.time_zone.optional(),
  days: scheduleFields.days.optional(),
  enabled: scheduleFields.enabled.default(true),
  agent: scheduleFields.agent.optional(),
  adapter: scheduleFields.adapter.optional(),
  model: scheduleFields.model.optional(),
  max_minutes: scheduleFields.max_minutes.optional(),
  options: scheduleFields.options.optional(),
});

/** Omitted keys are kept. Nothing is deleted: archive instead (archived: true), and unarchive with false. */
export const UpdateSchedule = z.object({
  name: scheduleFields.name.optional(),
  kind: scheduleFields.kind.optional(),
  prompt: scheduleFields.prompt.optional(),
  time: scheduleFields.time.optional(),
  time_zone: scheduleFields.time_zone.optional(),
  days: scheduleFields.days.optional(),
  enabled: scheduleFields.enabled.optional(),
  archived: z.boolean().optional().describe('Archive (hide and stop) or unarchive the schedule'),
  agent: scheduleFields.agent.optional(),
  adapter: scheduleFields.adapter.optional(),
  model: scheduleFields.model.optional(),
  max_minutes: scheduleFields.max_minutes.optional(),
  options: scheduleFields.options.optional(),
});

export const SchedulesQuery = z.object({ archived: z.boolean().optional().describe('Include archived schedules') });
