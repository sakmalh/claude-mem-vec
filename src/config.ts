import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ACTIVITY_HINT_LIMIT, DEFAULT_HINT_LIMIT, DEFAULT_HINT_MARGIN } from './skills/hints.ts';

const int = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const list = (v: string | undefined, fallback: readonly string[]): readonly string[] =>
  v === undefined ? fallback : v.split(',').map((s) => s.trim()).filter(Boolean);

/** Tools whose calls never yield a useful observation. Matches claude-mem's default. */
const DEFAULT_SKIP_TOOLS = [
  'ListMcpResourcesTool', 'SlashCommand', 'Skill', 'TodoWrite', 'AskUserQuestion',
];

export interface Config {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly model: string;
  readonly workerPort: number;
  readonly workerHost: string;
  readonly skipTools: readonly string[];
  readonly contextObservations: number;
  readonly hintLimit: number;
  /**
   * An explicit override from CMV_SKILL_HINT_THRESHOLD. Undefined means "let the gate
   * scale itself to the registry size", which is the right default — see
   * maxDistanceFor in skills/hints.ts.
   */
  readonly hintMaxDistance: number | undefined;
  /** How far an entry may trail the nearest skill. CMV_SKILL_HINT_MARGIN; see DEFAULT_HINT_MARGIN. */
  readonly hintMargin: number;

  /** Mid-turn hints allowed per session before the tool hook goes quiet for good. */
  readonly activityHintBudget: number;

  /** Skills named in a single mid-turn hint. */
  readonly activityHintLimit: number;
  readonly excludedProjects: readonly string[];
  /** Record every gate decision to hints.jsonl. Set CMV_HINT_LOG=off to disable. */
  readonly hintLog: boolean;
  /**
   * Demote skills by how often the log shows them shortlisted. Set CMV_HUB_DEMOTE=off
   * to rank on fusion alone — see hubShares in skills/hint-log.ts.
   */
  readonly hubDemote: boolean;
  /**
   * Show the injected shortlist to the user: the block stays in the transcript view
   * and a one-line status message names the skills. Set CMV_HINT_SHOW=1. Off by
   * default because the block is for the model, and the user has `cmv log`.
   */
  readonly hintShow: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env['CMV_DATA_DIR'] ?? join(homedir(), '.claude-mem-vec');
  return {
    dataDir,
    dbPath: env['CMV_DB_PATH'] ?? join(dataDir, 'memory.db'),
    // Haiku: this runs on every tool call, so the cost profile rules. Override with
    // CMV_MODEL (e.g. claude-opus-5) if you would rather pay for richer summaries.
    model: env['CMV_MODEL'] ?? 'claude-haiku-4-5',
    // 37711, because claude-mem holds 37700 and both may run side by side.
    workerPort: int(env['CMV_WORKER_PORT'], 37711),
    workerHost: '127.0.0.1',
    skipTools: list(env['CMV_SKIP_TOOLS'], DEFAULT_SKIP_TOOLS),
    contextObservations: int(env['CMV_CONTEXT_OBSERVATIONS'], 30),
    hintLimit: int(env['CMV_SKILL_HINT_LIMIT'], DEFAULT_HINT_LIMIT),
    hintMaxDistance: env['CMV_SKILL_HINT_THRESHOLD'] === undefined
      ? undefined
      : Number(env['CMV_SKILL_HINT_THRESHOLD']),
    hintMargin: env['CMV_SKILL_HINT_MARGIN'] === undefined
      ? DEFAULT_HINT_MARGIN
      : int(env['CMV_SKILL_HINT_MARGIN'], DEFAULT_HINT_MARGIN),
    // 0 disables mid-turn hinting entirely, which is the escape hatch for anyone who
    // finds any interruption worse than a missed skill.
    activityHintBudget: Number(env['CMV_ACTIVITY_HINT_BUDGET'] ?? 3),
    activityHintLimit: Number(env['CMV_ACTIVITY_HINT_LIMIT'] ?? DEFAULT_ACTIVITY_HINT_LIMIT),
    excludedProjects: list(env['CMV_EXCLUDED_PROJECTS'], []),
    hintLog: (env['CMV_HINT_LOG'] ?? 'on').toLowerCase() !== 'off',
    hubDemote: (env['CMV_HUB_DEMOTE'] ?? 'on').toLowerCase() !== 'off',
    hintShow: ['1', 'on', 'true'].includes((env['CMV_HINT_SHOW'] ?? '').toLowerCase()),
  };
}

/** Project identity is the basename of the working directory, as claude-mem does it. */
export const projectFromCwd = (cwd: string): string =>
  cwd.split(/[\\/]/).filter(Boolean).pop() ?? 'unknown';
