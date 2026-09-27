import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const HOOK = fileURLToPath(new URL('../../src/hooks/dispatch.ts', import.meta.url));

/**
 * The hook contract: exit 0, and stdout that parses as JSON. Everything here runs
 * with no worker listening, which is the state that broke claude-mem — its vector
 * layer failed silently for days rather than degrading cleanly.
 */
async function runHook(stdin: string, extraEnv: Record<string, string> = {}): Promise<{ stdout: string; code: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-hook-'));
  try {
    const child = run('node', [HOOK, 'UserPromptSubmit'], {
      env: {
        ...process.env,
        CMV_DATA_DIR: dir,
        // A port nothing is listening on: the failure path under test.
        CMV_WORKER_PORT: '39999',
        ...extraEnv,
      },
      timeout: 20_000,
    });
    child.child.stdin?.end(stdin);
    const { stdout } = await child;
    return { stdout, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; code?: number };
    return { stdout: e.stdout ?? '', code: e.code ?? 1 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASES: ReadonlyArray<readonly [string, string]> = [
  ['valid input, worker down', '{"prompt":"turn this report into slides","cwd":"/tmp/p"}'],
  ['malformed JSON', 'this is not json at all'],
  ['empty stdin', ''],
  ['missing prompt field', '{"cwd":"/tmp/p"}'],
  ['null prompt', '{"prompt":null,"cwd":"/tmp/p"}'],
  ['huge prompt', JSON.stringify({ prompt: 'x'.repeat(200_000), cwd: '/tmp/p' })],
];

for (const [label, stdin] of CASES) {
  test(`fails open: ${label}`, async () => {
    const { stdout, code } = await runHook(stdin);
    assert.equal(code, 0, 'hook must exit 0 so the prompt is never blocked');

    // node:sqlite prints an experimental warning; if it ever reaches stdout the
    // JSON contract is broken and Claude Code sees garbage.
    const parsed = JSON.parse(stdout) as {
      continue: boolean;
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    assert.equal(parsed.continue, true);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.equal(typeof parsed.hookSpecificOutput.additionalContext, 'string');
  });
}

test('returns within the hook budget when the worker is unreachable', async () => {
  const started = Date.now();
  await runHook('{"prompt":"turn this report into slides","cwd":"/tmp/p"}');
  // Process startup dominates; the point is that it does not hang on the socket.
  assert.ok(Date.now() - started < 15_000, `hook took ${Date.now() - started} ms`);
});

test('the block is hidden from the transcript by default, shown with CMV_HINT_SHOW', async () => {
  const stdin = '{"prompt":"turn this report into slides","cwd":"/tmp/p"}';
  const hidden = JSON.parse((await runHook(stdin)).stdout) as { suppressOutput: boolean; systemMessage?: string };
  assert.equal(hidden.suppressOutput, true);
  assert.equal(hidden.systemMessage, undefined);

  const shown = JSON.parse((await runHook(stdin, { CMV_HINT_SHOW: '1' })).stdout) as { suppressOutput: boolean; systemMessage?: string };
  assert.equal(shown.suppressOutput, false);
  // Worker down, so nothing was offered — and an empty shortlist must not announce itself.
  assert.equal(shown.systemMessage, undefined);
});
