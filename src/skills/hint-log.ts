import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Hint } from './hints.ts';

/**
 * Append-only record of every gate decision.
 *
 * Without it the hint path is completely unobservable: the injected block is
 * suppressed from the transcript, so a user cannot tell a skill was offered and
 * ignored from one that was never offered at all — and cannot tune the threshold,
 * because the near-misses that argue for moving it leave no trace.
 *
 * JSONL rather than a table: it is append-only, survives a crash mid-write, and
 * can be read with tail or jq when the CLI is inconvenient.
 */
export interface HintLogEntry {
  readonly at: string;
  readonly project: string;
  /** Truncated: this is user prompt text, and the log is a diagnostic, not an archive. */
  readonly prompt: string;
  /** Cosine distance to the nearest skill — what the gate actually reads. */
  readonly nearest: number | null;
  readonly threshold: number;
  readonly fired: boolean;
  readonly hinted: readonly string[];
  /** Nearest few skills even when the gate stayed shut, so misses are diagnosable. */
  readonly nearMisses: readonly { name: string; distance: number }[];
}

const PROMPT_CHARS = 140;
const MAX_BYTES = 2 * 1024 * 1024;

export const logPath = (dataDir: string): string => join(dataDir, 'hints.jsonl');

/**
 * Never throws. A diagnostic that can break the prompt path is worse than no
 * diagnostic, and this runs inside the request the user is waiting on.
 */
export function appendHintLog(dataDir: string, entry: HintLogEntry): void {
  try {
    // No mkdir here. The worker already creates dataDir when it writes its token,
    // and an unconditional mkdirSync on a pathological path can *hang* rather than
    // throw — which try/catch does not save you from, on the request path.
    if (!existsSync(dataDir)) return;
    const path = logPath(dataDir);

    // One rotation, not a series: the old file is a snapshot for context, and
    // unbounded history of prompt text is not something to accumulate silently.
    if (existsSync(path) && statSync(path).size > MAX_BYTES) {
      renameSync(path, `${path}.1`);
    }
    appendFileSync(path, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Disk full, read-only home, permissions — none of that should cost a prompt.
  }
}

export function buildEntry(args: {
  project: string;
  prompt: string;
  nearest: number | null;
  threshold: number;
  hints: readonly Hint[];
  nearMisses: readonly { name: string; distance: number }[];
}): HintLogEntry {
  return {
    at: new Date().toISOString(),
    project: args.project,
    prompt: args.prompt.replace(/\s+/g, ' ').trim().slice(0, PROMPT_CHARS),
    nearest: args.nearest === null ? null : Number(args.nearest.toFixed(4)),
    threshold: args.threshold,
    fired: args.hints.length > 0,
    hinted: args.hints.map((h) => h.name),
    nearMisses: args.nearMisses.map((m) => ({
      name: m.name,
      distance: Number(m.distance.toFixed(4)),
    })),
  };
}

/** Most recent first. Malformed lines are skipped rather than failing the read. */
export function readHintLog(dataDir: string, limit = 20): HintLogEntry[] {
  const path = logPath(dataDir);
  if (!existsSync(path)) return [];

  const out: HintLogEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as HintLogEntry);
    } catch {
      continue;
    }
  }
  return out.slice(-limit).reverse();
}
