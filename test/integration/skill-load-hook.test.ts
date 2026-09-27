import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const HOOK = fileURLToPath(new URL('../../src/hooks/dispatch.ts', import.meta.url));
const TOKEN = 'a'.repeat(64);

/**
 * When Claude loads a skill with Claude Code's own Skill tool, the hook must tell the
 * worker so the load is counted — and must put nothing into context. The worker is a
 * stand-in that records what it was asked.
 */
async function withFakeWorker<T>(fn: (port: number, calls: { url: string; body: Record<string, unknown> }[]) => Promise<T>): Promise<T> {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      calls.push({ url: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ recorded: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try { return await fn(port, calls); } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function runHook(input: unknown, port: number): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-skillhook-'));
  writeFileSync(join(dir, 'worker.token'), TOKEN, { mode: 0o600 });
  try {
    const child = run('node', [HOOK, 'PostToolUse'], {
      env: { ...process.env, CMV_DATA_DIR: dir, CMV_WORKER_PORT: String(port) },
      timeout: 20_000,
    });
    child.child.stdin?.end(JSON.stringify(input));
    const { stdout } = await child;
    return (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const skillCall = (skill: string) => ({
  session_id: 'sess-1', cwd: '/tmp/proj', hook_event_name: 'PostToolUse',
  tool_name: 'Skill', tool_input: { skill }, tool_response: 'Successfully loaded skill',
});

test('a Skill tool call is reported to the worker as a load, with nothing added to context', () =>
  withFakeWorker(async (port, calls) => {
    const context = await runHook(skillCall('agent-architecture'), port);
    assert.equal(context, '');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, '/loaded');
    assert.equal(calls[0]!.body['name'], 'agent-architecture');
    assert.equal(calls[0]!.body['project'], 'proj');
  }));

test('a plugin-prefixed skill name is reported bare', () =>
  withFakeWorker(async (port, calls) => {
    await runHook(skillCall('claude-mem:mem-search'), port);
    assert.equal(calls[0]!.body['name'], 'mem-search');
  }));

test('a Skill call without a name, or a successful Bash call, reaches the worker with nothing', () =>
  withFakeWorker(async (port, calls) => {
    await runHook({ ...skillCall(''), tool_input: {} }, port);
    await runHook({
      session_id: 'sess-1', cwd: '/tmp/proj', hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command: 'ls' }, tool_response: { stdout: 'ok', stderr: '' },
    }, port);
    assert.equal(calls.length, 0);
  }));
