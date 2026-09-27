import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, statSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendFetchLog, fetchEntry, fetchLogPath, isModelLoad, readFetchLog } from '../../src/skills/hint-log.ts';

const withDir = <T>(fn: (dir: string) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-fetch-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('a load round-trips with its route', () =>
  withDir((dir) => {
    appendFetchLog(dir, fetchEntry({ project: 'p', name: 'pptx', via: 'pull' }));
    const [e] = readFetchLog(dir);
    assert.equal(e!.name, 'pptx');
    assert.equal(e!.project, 'p');
    assert.equal(e!.via, 'pull');
    assert.ok(!Number.isNaN(Date.parse(e!.at)), 'timestamp must parse');
  }));

// The log holds skill names next to project names; a shared machine should not read it.
test('the log is created owner-only', () =>
  withDir((dir) => {
    appendFetchLog(dir, fetchEntry({ project: 'p', name: 'x', via: 'mcp' }));
    assert.equal(statSync(fetchLogPath(dir)).mode & 0o777, 0o600);
  }));

test('a malformed line is skipped, and lines written before `via` existed still read', () =>
  withDir((dir) => {
    writeFileSync(fetchLogPath(dir), '{"at":"2026-08-19T04:38:11.690Z","project":"p","name":"old"}\n');
    appendFileSync(fetchLogPath(dir), 'not json\n');
    appendFetchLog(dir, fetchEntry({ project: 'p', name: 'new', via: 'show' }));
    const entries = readFetchLog(dir);
    assert.deepEqual(entries.map((e) => e.name), ['old', 'new']);
    assert.equal(entries[0]!.via, undefined);
    assert.ok(isModelLoad(entries[0]!), 'a pre-`via` line was an MCP load');
    assert.ok(!isModelLoad(entries[1]!), 'show is a person reading, not the model loading');
  }));

test('a missing data dir is a no-op, not an error', () => {
  const dir = join(tmpdir(), `cmv-absent-${process.pid}-${Date.now()}`);
  assert.doesNotThrow(() => appendFetchLog(dir, fetchEntry({ project: 'p', name: 'x', via: 'mcp' })));
  assert.deepEqual(readFetchLog(dir), []);
});
