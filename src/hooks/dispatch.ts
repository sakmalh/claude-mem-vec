#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, projectFromCwd } from '../config.ts';
import { readToken } from '../worker/token.ts';

/**
 * Hook entrypoint.
 *
 * Two hard rules, both learned from claude-mem's Chroma outage: never block the
 * prompt, and never print anything but the JSON contract on stdout. Every failure
 * path here exits 0 with empty context.
 */

const HOOK_BUDGET_MS = 3000;
const config = loadConfig();

interface HookInput {
  readonly prompt?: string;
  readonly cwd?: string;
  readonly hook_event_name?: string;
}

function emit(event: string, additionalContext: string): void {
  process.stdout.write(
    JSON.stringify({
      continue: true,
      suppressOutput: true,
      hookSpecificOutput: { hookEventName: event, additionalContext },
    }) + '\n',
  );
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

async function userPromptSubmit(input: HookInput): Promise<string> {
  const prompt = input.prompt ?? '';
  if (prompt.trim().length < 8) return '';

  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return '';

  const token = readToken(config.dataDir);
  if (token === null) { startWorker(); return ''; }

  const res = await fetch(
    `http://${config.workerHost}:${config.workerPort}/hints`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cmv-token': token },
      body: JSON.stringify({ prompt, project }),
      signal: AbortSignal.timeout(HOOK_BUDGET_MS),
    },
  );
  if (!res.ok) return '';
  const body = (await res.json()) as { block?: unknown };
  return typeof body.block === 'string' ? body.block : '';
}

async function main(): Promise<void> {
  const event = process.argv[2] ?? 'UserPromptSubmit';
  let context = '';
  try {
    const input = await readStdin();
    if (event === 'UserPromptSubmit') context = await userPromptSubmit(input);
  } catch {
    // Worker down, malformed input, timeout, cold model — all degrade to no
    // context. A memory system must never be the reason a prompt fails.
    context = '';
    startWorkerQuietly();
  }
  emit(event, context);
}

function startWorkerQuietly(): void {
  try { startWorker(); } catch { /* nothing further to try */ }
}

// Belt and braces: if anything escapes main, still emit a valid hook response.
main().catch(() => {
  emit(process.argv[2] ?? 'UserPromptSubmit', '');
  process.exit(0);
});
