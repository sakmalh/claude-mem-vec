import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendHintLog, buildEntry, readHintLog, logPath } from '../../src/skills/hint-log.ts';

const withDir = <T>(fn: (dir: string) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-log-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

const entry = (over: Partial<Parameters<typeof buildEntry>[0]> = {}) =>
  buildEntry({
    project: 'proj', prompt: 'a prompt', nearest: 0.5, threshold: 0.78,
    hints: [], nearMisses: [], ...over,
  });

test('records a fired decision with the skills that were injected', () =>
  withDir((dir) => {
    appendHintLog(dir, entry({
      hints: [{ name: 'alpha', description: 'd', score: 1, distance: 0.5, shadowsGlobal: false, untrusted: false }],
    }));
    const [e] = readHintLog(dir);
    assert.equal(e!.fired, true);
    assert.deepEqual(e!.hinted, ['alpha']);
  }));

// The point of the log: a miss must explain itself, or the threshold is untunable.
test('records near-misses when the gate stayed shut', () =>
  withDir((dir) => {
    appendHintLog(dir, entry({ nearest: 0.79, nearMisses: [{ name: 'beta', distance: 0.79 }] }));
    const [e] = readHintLog(dir);
    assert.equal(e!.fired, false);
    assert.equal(e!.nearMisses[0]!.name, 'beta');
    assert.equal(e!.nearMisses[0]!.distance, 0.79);
  }));

test('truncates prompt text and flattens newlines', () =>
  withDir((dir) => {
    appendHintLog(dir, entry({ prompt: 'x'.repeat(500) }));
    appendHintLog(dir, entry({ prompt: 'two\nlines\there' }));
    const entries = readHintLog(dir);
    assert.ok(entries[1]!.prompt.length <= 140, `got ${entries[1]!.prompt.length}`);
    assert.ok(!entries[0]!.prompt.includes('\n'));
  }));

test('returns most recent first, capped by limit', () =>
  withDir((dir) => {
    for (let i = 0; i < 10; i++) appendHintLog(dir, entry({ prompt: `p${i}` }));
    const entries = readHintLog(dir, 3);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]!.prompt, 'p9');
  }));

test('a malformed line does not break the read', () =>
  withDir((dir) => {
    appendHintLog(dir, entry({ prompt: 'good' }));
    writeFileSync(logPath(dir), 'not json at all\n', { flag: 'a' });
    appendHintLog(dir, entry({ prompt: 'also good' }));
    assert.equal(readHintLog(dir).length, 2);
  }));

test('reading a log that does not exist yields nothing', () =>
  withDir((dir) => assert.deepEqual(readHintLog(dir), [])));

// This runs inside the request the user is waiting on, so it must neither throw
// nor block. It deliberately does not mkdir: an unconditional mkdirSync on a
// pathological path can hang, which no try/catch would rescue.
test('logging is a no-op when the data directory is missing', () => {
  assert.doesNotThrow(() => appendHintLog(join(tmpdir(), 'cmv-does-not-exist-' + Date.now()), entry()));
});

test('logging does not throw when the log path is unwritable', () =>
  withDir((dir) => {
    // A directory where the log file should be: append fails, and must stay quiet.
    mkdirSync(logPath(dir));
    assert.doesNotThrow(() => appendHintLog(dir, entry()));
  }));

test('the log is written 0600 — it contains prompt text', () =>
  withDir((dir) => {
    appendHintLog(dir, entry());
    assert.equal(statSync(logPath(dir)).mode & 0o777, 0o600);
  }));
