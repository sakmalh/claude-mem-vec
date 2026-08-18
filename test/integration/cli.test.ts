import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

interface Result { code: number; stdout: string; stderr: string }

/**
 * Error paths only. These never reach the embedding model, so the suite stays fast;
 * routing quality is covered in test/eval.
 */
async function cmv(dataDir: string, ...args: string[]): Promise<Result> {
  try {
    const { stdout, stderr } = await run('node', [CLI, ...args], {
      env: { ...process.env, CMV_DATA_DIR: dataDir },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-cli-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('filesystem problems produce a readable message, not a raw errno', () =>
  withDir(async (dir) => {
    const missing = await cmv(dir, 'skills', 'push', '/nonexistent/path');
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no such directory/);
    assert.doesNotMatch(missing.stderr, /ENOENT|scandir/, 'raw Node errno leaked to the user');

    const file = join(dir, 'a-file.txt');
    writeFileSync(file, 'x');
    const notDir = await cmv(dir, 'skills', 'push', file);
    assert.equal(notDir.code, 1);
    assert.match(notDir.stderr, /not a directory/);
    assert.doesNotMatch(notDir.stderr, /ENOTDIR/);
  }));

test('commands needing an argument fail loudly instead of silently', () =>
  withDir(async (dir) => {
    for (const sub of ['search', 'why']) {
      const r = await cmv(dir, 'skills', sub);
      assert.equal(r.code, 1, `${sub} should fail`);
      assert.match(r.stderr, /usage:/, `${sub} produced no guidance`);
    }
  }));

test('unknown commands exit non-zero so a caller can detect them', () =>
  withDir(async (dir) => {
    const sub = await cmv(dir, 'skills', 'frobnicate');
    assert.equal(sub.code, 2);
    assert.match(sub.stderr, /unknown subcommand/);

    const group = await cmv(dir, 'frobnicate');
    assert.equal(group.code, 2);
    assert.match(group.stderr, /unknown command/);
  }));

test('bare invocation prints usage and succeeds', () =>
  withDir(async (dir) => {
    const r = await cmv(dir, );
    assert.equal(r.code, 0);
    assert.match(r.stdout, /cmv — claude-mem-vec/);
  }));

test('a directory with no SKILL.md is reported, not silently ignored', () =>
  withDir(async (dir) => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    const r = await cmv(dir, 'skills', 'push', empty);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no SKILL\.md/);
  }));

test('reports its version on both flag spellings', () =>
  withDir(async (dir) => {
    for (const flag of ['--version', '-v']) {
      const r = await cmv(dir, flag);
      assert.equal(r.code, 0, flag);
      assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/, `${flag} should print just the version`);
    }
  }));

test('help is available and does not read as an error', () =>
  withDir(async (dir) => {
    for (const flag of ['--help', '-h']) {
      const r = await cmv(dir, flag);
      assert.equal(r.code, 0, flag);
      assert.match(r.stdout, /cmv — claude-mem-vec/);
    }
  }));

test('doctor reports on a fresh install without throwing', () =>
  withDir(async (dir) => {
    const r = await cmv(dir, 'doctor');
    assert.equal(r.code, 0, 'doctor must survive an unconfigured install');
    assert.match(r.stdout, /database\s+reachable/);
    assert.match(r.stdout, /worker/);
  }));

test('listing an empty registry says so', () =>
  withDir(async (dir) => {
    const r = await cmv(dir, 'skills', 'list');
    assert.equal(r.code, 0);
    assert.match(r.stdout, /registry is empty/);
  }));
