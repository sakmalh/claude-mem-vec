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

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      continue;
    }
  }
  return out;
}

/** Most recent first. Malformed lines are skipped rather than failing the read. */
export function readHintLog(dataDir: string, limit = 20): HintLogEntry[] {
  return readJsonl<HintLogEntry>(logPath(dataDir)).slice(-limit).reverse();
}

/** Mid-turn entries are logged with the tool name prefixed; prompt entries are not. */
export const isPromptEntry = (e: HintLogEntry): boolean => !e.prompt.startsWith('[tool:');

/**
 * Fewer fired prompts than this and the fire share of a skill is noise: three fires
 * in ten says nothing about a skill that would settle at one in twenty.
 */
export const HUB_MIN_SAMPLE = 30;

/** No skill is weighted below this. Demotion is meant to reorder, not to hide. */
const HUB_FLOOR = 0.1;

export interface HubShare {
  readonly name: string;
  /** Fired prompt-time shortlists this skill appeared in. */
  readonly fires: number;
  /** As a fraction of all fired shortlists. */
  readonly share: number;
  /** The rank weight the ranker applies: 1 − share, floored. */
  readonly weight: number;
}

/**
 * How often each skill has been shortlisted, as a share of all shortlists.
 *
 * Seven skills appeared in 94% of the real log's shortlists — academy-guide alone in
 * half of them. Their descriptions are about Claude, agents, skills and plans, which
 * is what every prompt in a Claude Code session is also about, so they sit near
 * everything in embedding space and take slots from skills that would only match a
 * few prompts. Those few are the ones worth surfacing.
 *
 * This is inverse document frequency with the log as the corpus: a skill in half
 * the shortlists weighs half. It needs no new model and no threshold change, and it
 * is self-correcting — demoted skills stop appearing, their share drifts down over
 * the log's window, and they climb back if they are genuinely the best match.
 */
export function hubShares(entries: readonly HintLogEntry[]): HubShare[] {
  const fired = entries.filter((e) => isPromptEntry(e) && e.fired);
  const counts = new Map<string, number>();
  for (const e of fired) for (const name of e.hinted) counts.set(name, (counts.get(name) ?? 0) + 1);

  const total = fired.length;
  return [...counts]
    .map(([name, fires]) => {
      const share = fires / total;
      const weight = total < HUB_MIN_SAMPLE ? 1 : Math.max(HUB_FLOOR, 1 - share);
      return { name, fires, share, weight };
    })
    .sort((a, b) => b.fires - a.fires || a.name.localeCompare(b.name));
}

/** The map the ranker consumes. Only skills that weigh less than 1 are included. */
export function hubWeights(entries: readonly HintLogEntry[]): Map<string, number> {
  return new Map(hubShares(entries).filter((h) => h.weight < 1).map((h) => [h.name, h.weight]));
}

/** Reads and weighs the log in one call, for the worker and the CLI. */
export function hubWeightsFromLog(dataDir: string): Map<string, number> {
  return hubWeights(readJsonl<HintLogEntry>(logPath(dataDir)));
}

/* ---------------------------------------------------------------------------------
 * Loads, and whether a hint preceded them.
 *
 * The fire rate says how often the gate opened. It says nothing about whether the
 * model did anything with the block — and in the first two weeks of the real log it
 * did so three times in 124. That number is the only one that measures value, so
 * every load is recorded next to the decisions, and `cmv log` reports the join.
 * ------------------------------------------------------------------------------- */

/**
 * How a skill body left the registry. `mcp`, `pull` and `skill` (Claude Code's own
 * Skill tool, for a name that is also in the registry) are the model loading it;
 * `show` is a person reading it at the terminal, logged for completeness but kept
 * out of the conversion headline.
 */
export type FetchVia = 'mcp' | 'show' | 'pull' | 'skill';

export interface FetchLogEntry {
  readonly at: string;
  readonly project: string;
  readonly name: string;
  /** Absent on lines written before the field existed; those were all MCP loads. */
  readonly via?: FetchVia;
}

export const fetchLogPath = (dataDir: string): string => join(dataDir, 'fetches.jsonl');

/**
 * The `meta` key holding the moment load logging began. Shortlists before it have no
 * loads to be matched against, so conversion counts from here — otherwise the rate
 * is loads from one era over shortlists from a longer one, which is how a single
 * load once read as "2 of 165".
 */
export const FETCH_LOG_SINCE_KEY = 'fetch_log_since';

/** One builder for the three call sites (MCP get_skill, `skills pull`, `skills show`). */
export function fetchEntry(args: { project: string; name: string; via: FetchVia }): FetchLogEntry {
  return { at: new Date().toISOString(), project: args.project, name: args.name, via: args.via };
}

/** A load the model made, as opposed to a person reading the body at the terminal. */
export const isModelLoad = (f: FetchLogEntry): boolean => f.via === undefined || f.via !== 'show';

/**
 * Never throws, for the same reason appendHintLog never throws. No rotation, unlike
 * hints.jsonl: a line per load is ~90 bytes and loads are rare by construction.
 */
export function appendFetchLog(dataDir: string, entry: FetchLogEntry): void {
  try {
    if (!existsSync(dataDir)) return;
    appendFileSync(fetchLogPath(dataDir), JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Diagnostic only.
  }
}

export function readFetchLog(dataDir: string): FetchLogEntry[] {
  return readJsonl<FetchLogEntry>(fetchLogPath(dataDir));
}

/** A load this long after a shortlist that named the skill is credited to it. */
export const CONVERSION_WINDOW_MS = 30 * 60 * 1000;

export interface Conversion {
  /** Where counting starts, or null when no load-capable process has run yet. */
  readonly since: string | null;
  /** Prompt-time shortlists that fired, at or after `since`. */
  readonly shortlists: number;
  /**
   * Of those, how many were followed by a load of a skill they named, in the window.
   * One load can convert several overlapping shortlists, so this is not the headline;
   * it is what produced "2 of 165" from a single load.
   */
  readonly converted: number;
  /** Model loads (mcp, pull) at or after `since`. `show` is counted in byVia only. */
  readonly loads: number;
  /** Of those, how many were named by a shortlist in the preceding window. The headline. */
  readonly hintedFirst: number;
  /** Every load by route, `show` included. */
  readonly byVia: Readonly<Record<string, number>>;
  /**
   * Of the hinted-first loads, how many had a crediting shortlist from the same
   * project. Diagnostic only: MCP loads carry the server process's cwd, which is not
   * verified to equal the session's, so a strict join could zero the rate silently.
   */
  readonly projectMatched: number;
}

export interface ConversionOptions {
  readonly since?: string | null;
  readonly windowMs?: number;
}

/**
 * Joins shortlists to loads by name and time. Both directions matter: a shortlist
 * that led to a load is the hint working, and a load that no shortlist preceded is
 * the model finding the skill some other way — which says the hint was not needed.
 */
export function conversion(
  hints: readonly HintLogEntry[],
  fetches: readonly FetchLogEntry[],
  opts: ConversionOptions = {},
): Conversion {
  const windowMs = opts.windowMs ?? CONVERSION_WINDOW_MS;
  const since = opts.since ?? null;
  const at = (s: string): number => Date.parse(s);
  const inRange = (s: string): boolean => since === null || at(s) >= at(since);

  const shortlists = hints.filter((e) => isPromptEntry(e) && e.fired && inRange(e.at));
  const counted = fetches.filter((f) => inRange(f.at));
  const loads = counted.filter(isModelLoad);

  const credits = (s: HintLogEntry, f: FetchLogEntry): boolean =>
    s.hinted.includes(f.name) && at(f.at) >= at(s.at) && at(f.at) - at(s.at) <= windowMs;

  const converted = shortlists.filter((s) => loads.some((f) => credits(s, f))).length;

  const hinted = loads.filter((f) => shortlists.some((s) => credits(s, f)));
  const projectMatched = hinted.filter((f) =>
    f.project !== 'unknown' && shortlists.some((s) => credits(s, f) && s.project === f.project)).length;

  const byVia: Record<string, number> = {};
  for (const f of counted) {
    const via = f.via ?? 'mcp';
    byVia[via] = (byVia[via] ?? 0) + 1;
  }

  return {
    since, shortlists: shortlists.length, converted, loads: loads.length,
    hintedFirst: hinted.length, byVia, projectMatched,
  };
}
