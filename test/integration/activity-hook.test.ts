import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const HOOK = fileURLToPath(new URL('../../src/hooks/dispatch.ts', import.meta.url));
const TOKEN = 'a'.repeat(64);

type Mode = 'echo' | 'hang' | 'error' | 'garbage' | 'slow';

/**
 * A stand-in for the worker that can misbehave on demand. The real worker is
 * exercised elsewhere; what matters here is what the hook does with whatever comes
 * back, including nothing.
 */
async function fakeWorker(mode: Mode): Promise<{ server: Server; port: number; bodies: unknown[]; close(): Promise<void> }> {
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      bodies.push(body);
      const reply = (status: number, text: string): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(text);
      };
      switch (mode) {
        case 'echo':
          return reply(200, JSON.stringify({
            block: `<echo>${String(body['toolResponse'] ?? body['prompt'] ?? '')}</echo>`,
          }));
        case 'hang': return; // never answers; the hook's own timeout must end this
        case 'slow': setTimeout(() => reply(200, JSON.stringify({ block: 'late' })), 4000); return;
        case 'error': return reply(500, JSON.stringify({ error: 'boom' }));
        case 'garbage': return reply(200, 'this is not json');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    server, port, bodies,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

type Event = 'UserPromptSubmit' | 'PostToolUse' | 'PostToolUseFailure';
interface HookOut { context: string; event: string; code: number; ms: number }

async function runHook(event: Event, input: unknown, port: number): Promise<HookOut> {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-ahook-'));
  writeFileSync(join(dir, 'worker.token'), TOKEN, { mode: 0o600 });
  const started = Date.now();
  try {
    const child = run('node', [HOOK, event], {
      env: { ...process.env, CMV_DATA_DIR: dir, CMV_WORKER_PORT: String(port) },
      timeout: 20_000,
    });
    child.child.stdin?.end(typeof input === 'string' ? input : JSON.stringify(input));
    const { stdout } = await child;
    const parsed = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    return {
      context: parsed.hookSpecificOutput.additionalContext,
      event: parsed.hookSpecificOutput.hookEventName,
      code: 0,
      ms: Date.now() - started,
    };
  } catch (err) {
    const e = err as { code?: number };
    return { context: '', event: '', code: e.code ?? 1, ms: Date.now() - started };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/*
 * The two payloads Claude Code actually sends, taken from its hook input schema:
 * a success goes to PostToolUse with `tool_response` (an object for Bash), a
 * failure goes to PostToolUseFailure with `error` (text beginning "Exit code N").
 */
const base = {
  session_id: 'sess-1',
  cwd: '/tmp/proj',
  tool_name: 'Bash',
  tool_use_id: 'toolu_01',
  tool_input: { command: 'pytest tests/', description: 'Run the python test suite' },
};

const bashFailure = {
  ...base,
  hook_event_name: 'PostToolUseFailure',
  error: 'Exit code 1\n============ test session starts ============\nE   AssertionError: expected 200 got 500\nFAILED tests/test_api.py::test_health\n',
  is_interrupt: false,
};

const bashSuccess = {
  ...base,
  hook_event_name: 'PostToolUse',
  tool_response: {
    stdout: 'all good: merge conflict docs mention error handling and failed attempts\n',
    stderr: '',
    interrupted: false,
    isImage: false,
  },
};

test('a failed command reaches the worker with its error text', async () => {
  const w = await fakeWorker('echo');
  try {
    const out = await runHook('PostToolUseFailure', bashFailure, w.port);
    assert.equal(out.code, 0);
    assert.equal(out.event, 'PostToolUseFailure', 'the reply must name the event it answers');
    const sent = w.bodies[0] as { toolResponse: string; toolName: string; sessionId: string };
    assert.equal(sent.toolName, 'Bash');
    assert.equal(sent.sessionId, 'sess-1');
    assert.match(sent.toolResponse, /AssertionError/);
    assert.match(out.context, /AssertionError/, 'and the block comes back as context');
  } finally {
    await w.close();
  }
});

test('a successful command never reaches the worker, whatever its output says', async () => {
  const w = await fakeWorker('echo');
  try {
    const out = await runHook('PostToolUse', bashSuccess, w.port);
    assert.equal(out.context, '');
    assert.equal(w.bodies.length, 0, 'the word "error" in stdout is not a failure');
  } finally {
    await w.close();
  }
});

test('an interrupted command is not a failure worth a hint', async () => {
  const w = await fakeWorker('echo');
  try {
    const out = await runHook('PostToolUseFailure', { ...bashFailure, is_interrupt: true }, w.port);
    assert.equal(out.context, '');
    assert.equal(w.bodies.length, 0);
  } finally {
    await w.close();
  }
});

test('a legacy string tool_response on PostToolUse still counts as a failure', async () => {
  const w = await fakeWorker('echo');
  try {
    await runHook('PostToolUse', { ...base, tool_response: 'Exit code 1\nFAILED: boom' }, w.port);
    assert.equal((w.bodies[0] as { toolResponse: string }).toolResponse, 'Exit code 1\nFAILED: boom');
  } finally {
    await w.close();
  }
});

test('only Bash reaches the worker', async () => {
  const w = await fakeWorker('echo');
  try {
    const out = await runHook('PostToolUseFailure', { ...bashFailure, tool_name: 'Write' }, w.port);
    assert.equal(out.context, '');
    assert.equal(w.bodies.length, 0);
  } finally {
    await w.close();
  }
});

test('machine-generated and one-word prompts never reach the worker', async () => {
  const w = await fakeWorker('echo');
  try {
    for (const prompt of [
      '<task-notification>\n<task-id>abc</task-id>\n<summary>Monitor event</summary>\n</task-notification>',
      '(Use `node --trace-warnings ...` to show where the warning was created)',
      'continue',
    ]) {
      const out = await runHook('UserPromptSubmit', { prompt, cwd: '/tmp/proj' }, w.port);
      assert.equal(out.context, '', JSON.stringify(prompt.slice(0, 30)));
    }
    assert.equal(w.bodies.length, 0);

    const human = await runHook('UserPromptSubmit', { prompt: 'turn this report into slides', cwd: '/tmp/proj' }, w.port);
    assert.match(human.context, /turn this report/);
  } finally {
    await w.close();
  }
});

/**
 * The property the whole hook design rests on: nothing the worker does can hurt the
 * prompt. Each mode here is a way the worker can fail mid-session, and each must
 * come back as empty context, exit 0, inside the budget.
 */
for (const mode of ['hang', 'slow', 'error', 'garbage'] as const) {
  test(`fails open when the worker ${mode}s: prompt path`, async () => {
    const w = await fakeWorker(mode);
    try {
      const out = await runHook('UserPromptSubmit', { prompt: 'turn this report into slides', cwd: '/tmp/proj' }, w.port);
      assert.equal(out.code, 0);
      assert.equal(out.context, '');
      assert.ok(out.ms < 8000, `took ${out.ms} ms; the prompt budget is 3 s plus startup`);
    } finally {
      await w.close();
    }
  });

  test(`fails open when the worker ${mode}s: failure path`, async () => {
    const w = await fakeWorker(mode);
    try {
      const out = await runHook('PostToolUseFailure', bashFailure, w.port);
      assert.equal(out.code, 0);
      assert.equal(out.context, '');
      assert.ok(out.ms < 6000, `took ${out.ms} ms; the tool budget is 1.5 s plus startup`);
    } finally {
      await w.close();
    }
  });
}

test('a worker that vanishes between calls costs nothing', async () => {
  const w = await fakeWorker('echo');
  const port = w.port;
  await w.close();
  const out = await runHook('PostToolUseFailure', bashFailure, port);
  assert.equal(out.code, 0);
  assert.equal(out.context, '');
});
