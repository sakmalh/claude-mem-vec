import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../src/db/open.ts';

const run = promisify(execFile);
const SRC = fileURLToPath(new URL('../../src', import.meta.url));

/**
 * A hook spawns the worker, and hooks can run concurrently, so several processes
 * may open a brand-new database at the same moment and all decide to migrate it.
 */
test('concurrent first-open migrates exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-mig-'));
  const dbPath = join(dir, 'memory.db');
  const opener = join(dir, 'open.mjs');

  writeFileSync(opener, `
import { openDb } from ${JSON.stringify(join(SRC, 'db/open.ts'))};
const db = openDb(${JSON.stringify(dbPath)});
const n = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table'").get().c;
process.stdout.write(String(n));
db.close();
`);

  try {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => run('node', [opener], { timeout: 60_000 })),
    );
    const failures = results.flatMap((r) =>
      r.status === 'rejected' ? [String((r.reason as { stderr?: string }).stderr ?? r.reason)] : []);
    assert.deepEqual(failures, [], `concurrent openDb failed:\n${failures.join('\n---\n')}`);

    const db = openDb(dbPath);
    try {
      const versions = db.prepare(`SELECT v FROM meta WHERE k='schema_version'`).all();
      assert.equal(versions.length, 1, 'schema_version duplicated');
      // A half-applied migration shows up as missing tables or a broken index.
      for (const t of ['observations', 'skills', 'queue', 'observations_vec', 'skills_fts']) {
        assert.ok(
          db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(t),
          `missing table after concurrent migration: ${t}`,
        );
      }
      assert.doesNotThrow(() => db.exec(`INSERT INTO observations_fts(observations_fts) VALUES('integrity-check')`));
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a database from a newer schema is refused, not silently used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-mig-'));
  try {
    const path = join(dir, 'memory.db');
    const db = openDb(path);
    db.prepare(`UPDATE meta SET v = '999' WHERE k = 'schema_version'`).run();
    db.close();
    assert.throws(() => openDb(path), /newer than this build/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reopening an existing database is a no-op', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-mig-'));
  try {
    const path = join(dir, 'memory.db');
    const a = openDb(path);
    const before = a.prepare("SELECT count(*) c FROM sqlite_master").get()!['c'];
    a.close();
    const b = openDb(path);
    assert.equal(b.prepare("SELECT count(*) c FROM sqlite_master").get()!['c'], before);
    b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
