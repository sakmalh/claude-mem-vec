#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, projectFromCwd } from '../config.ts';
import { readToken } from '../worker/token.ts';
import { skipPrompt } from '../skills/prompt-filter.ts';

/**
 * Hook entrypoint.
 *
 * Two hard rules, both learned from claude-mem's Chroma outage: never block the
 * prompt, and never print anything but the JSON contract on stdout. Every failure
 * path here exits 0 with empty context.
 */

const HOOK_BUDGET_MS = 3000;

/** Tighter than the prompt budget: this one sits between a tool and the next step. */
const ACTIVITY_BUDGET_MS = 1500;

/** How much of a tool's output is worth shipping. Errors are at the end. */
const MAX_RESPONSE_CHARS = 2000;

/**
 * Only Bash reaches the worker, and only a *failing* Bash produces a query — file
 * writes carry no separable signal (docs/mid-turn-hints.md). Filtered here as well
 * as in the worker so every other tool costs one Set lookup, not a round trip.
 */
const ACTIVITY_TOOLS = new Set(['Bash']);
const config = loadConfig();

interface HookInput {
  readonly prompt?: string;
  readonly cwd?: string;
  readonly hook_event_name?: string;
  readonly session_id?: string;
  readonly tool_name?: string;
  readonly tool_input?: Record<string, unknown>;
  /** PostToolUse only: the successful result. An object for Bash. */
  readonly tool_response?: unknown;
  /** PostToolUseFailure only: what went wrong, as text. */
  readonly error?: unknown;
  readonly is_interrupt?: unknown;
}

/** What a hook handler hands back: the block for the model, and the names for the user. */
interface HookResult {
  readonly context: string;
  readonly hinted: readonly string[];
}
const NOTHING: HookResult = { context: '', hinted: [] };

/**
 * The block is suppressed from the transcript by default — it is addressed to the
 * model. With CMV_HINT_SHOW the user sees it too, plus a `systemMessage`, which is
 * the one hook-output field Claude Code shows to the person rather than the model.
 * That is what answers "I don't see the skills": /context lists harness-registered
 * skills, and registry skills are deliberately not that (docs/security.md, S1).
 */
function emit(event: string, result: HookResult): void {
  const out: Record<string, unknown> = {
    continue: true,
    suppressOutput: !config.hintShow,
    hookSpecificOutput: { hookEventName: event, additionalContext: result.context },
  };
  if (config.hintShow && result.hinted.length > 0) {
    out['systemMessage'] = `cmv shortlist: ${result.hinted.join(', ')}`;
  }
  process.stdout.write(JSON.stringify(out) + '\n');
}

/** The worker returns the rendered block and the hints behind it; keep both. */
function fromWorker(body: { block?: unknown; hints?: unknown }): HookResult {
  const context = typeof body.block === 'string' ? body.block : '';
  const hinted = Array.isArray(body.hints)
    ? body.hints.flatMap((h) => (h && typeof h === 'object' && typeof (h as { name?: unknown }).name === 'string'
      ? [(h as { name: string }).name] : []))
    : [];
  return { context, hinted };
}

async function readStdin(): Promise<HookInput> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as HookInput;
}

/**
 * Detached so the hook can return immediately; the next prompt finds it warm.
 *
 * The worker lives in a different place depending on how this file is running:
 * `src/hooks/dispatch.ts` sits beside `src/worker/server.ts`, while the bundled
 * `dist/hooks.js` sits beside `dist/worker.js`. Deriving the path from this
 * file's own extension keeps both working — hardcoding the source layout meant
 * the bundled hook silently spawned a path that did not exist, so the worker
 * never started and every prompt got an empty block with no error.
 */
function workerEntry(here: string): string {
  return here.endsWith('dist')
    ? join(here, 'worker.js')
    : join(here, '..', 'worker', 'server.ts');
}

function startWorker(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const child = spawn(process.execPath, [workerEntry(here)], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
}

async function userPromptSubmit(input: HookInput): Promise<HookResult> {
  const prompt = input.prompt ?? '';
  if (prompt.trim().length < 8) return NOTHING;
  // Task notifications and pasted logs are not prompts. Rejected here so they never
  // cost a round trip, and again in the worker so the log stays honest either way.
  if (skipPrompt(prompt)) return NOTHING;

  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return NOTHING;

  const token = readToken(config.dataDir);
  if (token === null) { startWorker(); return NOTHING; }

  const res = await fetch(
    `http://${config.workerHost}:${config.workerPort}/hints`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cmv-token': token },
      body: JSON.stringify({ prompt, project }),
      signal: AbortSignal.timeout(HOOK_BUDGET_MS),
    },
  );
  if (!res.ok) return NOTHING;
  return fromWorker((await res.json()) as { block?: unknown; hints?: unknown });
}

/**
 * Mid-turn hinting, off the tool loop rather than the prompt.
 *
 * Runs on every tool call, so the cheap rejections happen here rather than over the
 * wire: navigation tools never reach the worker at all. The budget is deliberately
 * *shorter* than the prompt hook's — a slow hint mid-turn delays real work, and a
 * missed one costs nothing.
 */
async function postToolUse(event: string, input: HookInput): Promise<HookResult> {
  if (!input.session_id || !ACTIVITY_TOOLS.has(input.tool_name ?? '')) return NOTHING;

  // Decided before the round trip: a success has nothing to say, and this hook
  // runs on every Bash call.
  const failure = failureText(event, input);
  if (failure === '') return NOTHING;

  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return NOTHING;

  const token = readToken(config.dataDir);
  if (token === null) return NOTHING;

  const res = await fetch(
    `http://${config.workerHost}:${config.workerPort}/activity`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cmv-token': token },
      body: JSON.stringify({
        sessionId: input.session_id,
        project,
        toolName: input.tool_name,
        toolInput: input.tool_input,
        // Only the tail matters (errors land last) and the body cap is 256 KB.
        toolResponse: failure.slice(-MAX_RESPONSE_CHARS),
      }),
      signal: AbortSignal.timeout(ACTIVITY_BUDGET_MS),
    },
  );
  if (!res.ok) return NOTHING;
  return fromWorker((await res.json()) as { block?: unknown; hints?: unknown });
}

/**
 * The skill name Claude Code's Skill tool was invoked with, bare of a plugin prefix
 * (`claude-mem:mem-search` → `mem-search`), because a registry copy of a plugin skill
 * is pushed under the bare name.
 */
function invokedSkillName(input: HookInput): string | null {
  const raw = input.tool_input?.['skill'];
  if (typeof raw !== 'string') return null;
  const bare = raw.trim().split(':').pop()?.trim() ?? '';
  return bare === '' ? null : bare;
}

/**
 * Claude loaded a skill through its own Skill tool. Tell the worker, which records a
 * load if the name is in the registry; nothing comes back into context. The first
 * live test of the rewritten block ended exactly here — `agent-architecture` lives
 * in ~/.claude/skills as well as the registry, Claude took the native door, and the
 * conversion log saw nothing.
 */
async function skillLoaded(input: HookInput): Promise<HookResult> {
  const name = invokedSkillName(input);
  if (name === null) return NOTHING;
  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return NOTHING;
  const token = readToken(config.dataDir);
  if (token === null) return NOTHING;
  await fetch(
    `http://${config.workerHost}:${config.workerPort}/loaded`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cmv-token': token },
      body: JSON.stringify({ name, project }),
      signal: AbortSignal.timeout(ACTIVITY_BUDGET_MS),
    },
  );
  return NOTHING;
}

/**
 * The failure text a tool event carries, or '' when the event is not a failure.
 *
 * Claude Code splits the two outcomes into two events. `PostToolUse` fires only
 * after a tool *succeeds* and carries `tool_response` — for Bash, an object with
 * stdout and stderr. `PostToolUseFailure` fires when it fails and carries `error`,
 * a string that for Bash begins "Exit code N" followed by the output.
 *
 * The first version listened on PostToolUse alone and read `tool_response` as a
 * string. It never saw a failure, because failures never arrive there, and it
 * ignored successes, because those are objects — so it was silent for two weeks
 * of real use while its unit tests, which fed strings straight to activityQuery,
 * stayed green. Reading stdout/stderr out of the success object was tried as a fix
 * and produced the opposite defect within minutes: a hint for a command that had
 * merely printed the word "error".
 *
 * So: a failure event yields its error text; a success event yields nothing,
 * whatever its output says. The legacy string branch stays for any harness that
 * still reports failures through PostToolUse.
 */
function failureText(event: string, input: HookInput): string {
  if (event === 'PostToolUseFailure') {
    // The user's own interrupt is not a failure a skill can help with.
    if (input.is_interrupt === true) return '';
    return typeof input.error === 'string' ? input.error : '';
  }
  return typeof input.tool_response === 'string' ? input.tool_response : '';
}

async function main(): Promise<void> {
  const event = process.argv[2] ?? 'UserPromptSubmit';
  let result = NOTHING;
  try {
    const input = await readStdin();
    if (event === 'UserPromptSubmit') result = await userPromptSubmit(input);
    else if (event === 'PostToolUse' && input.tool_name === 'Skill') result = await skillLoaded(input);
    else if (event === 'PostToolUse' || event === 'PostToolUseFailure') result = await postToolUse(event, input);
  } catch {
    // Worker down, malformed input, timeout, cold model — all degrade to no
    // context. A memory system must never be the reason a prompt fails.
    result = NOTHING;
    // Only the prompt path revives the worker. A tool call firing dozens of times a
    // turn must not each try to spawn one.
    if (event === 'UserPromptSubmit') startWorkerQuietly();
  }
  emit(event, result);
}

function startWorkerQuietly(): void {
  try { startWorker(); } catch { /* nothing further to try */ }
}

// Belt and braces: if anything escapes main, still emit a valid hook response.
main().catch(() => {
  emit(process.argv[2] ?? 'UserPromptSubmit', NOTHING);
  process.exit(0);
});
