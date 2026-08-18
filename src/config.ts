import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HINT_LIMIT, DEFAULT_MAX_DISTANCE } from './skills/hints.ts';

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
  readonly hintMaxDistance: number;
  readonly excludedProjects: readonly string[];
  /** When set, the registry lives in MongoDB instead of the local SQLite file. */
  readonly mongoUri: string | undefined;
  readonly mongoDbName: string;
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
    hintMaxDistance: Number(env['CMV_SKILL_HINT_THRESHOLD'] ?? DEFAULT_MAX_DISTANCE),
    excludedProjects: list(env['CMV_EXCLUDED_PROJECTS'], []),
    mongoUri: env['CMV_MONGODB_URI'],
    mongoDbName: env['CMV_MONGODB_DB'] ?? 'claude_mem_vec',
  };
}

/** Project identity is the basename of the working directory, as claude-mem does it. */
export const projectFromCwd = (cwd: string): string =>
  cwd.split(/[\\/]/).filter(Boolean).pop() ?? 'unknown';
