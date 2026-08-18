import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../src/db/open.ts';
import { findOrphanVectors } from '../../src/db/observations.ts';

const run = promisify(execFile);
const SRC = fileURLToPath(new URL('../../src', import.meta.url));

/**
 * Hooks are short-lived processes and the worker is long-lived, so the database
 * genuinely has multiple OS processes writing to it. WAL plus busy_timeout is the
 * claim; this test is the evidence.
 */
test('parallel writer processes lose no rows and raise no SQLITE_BUSY', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-conc-'));
  const dbPath = join(dir, 'memory.db');
  const writer = join(dir, 'writer.mjs');

  const WRITERS = 8;
  const PER_WRITER = 15;

  writeFileSync(writer, `
import { openDb } from ${JSON.stringify(join(SRC, 'db/open.ts'))};
import { insertObservation } from ${JSON.stringify(join(SRC, 'db/observations.ts'))};
const tag = process.argv[2];
const db = openDb(${JSON.stringify(dbPath)});
db.prepare("INSERT OR IGNORE INTO sessions(session_id,project,started_at_epoch) VALUES ('s','p',1)").run();
for (let i = 0; i < ${PER_WRITER}; i++) {
  const v = new Float32Array(384); v[i % 384] = 1;
  insertObservation(db, {
    sessionId: 's', project: 'p', cwd: '/p', type: 'discovery',
    title: \`row \${tag}-\${i}\`, subtitle: '', facts: [String(i)], narrative: 'n',
    concepts: [], filesRead: [], filesModified: [], promptNumber: i,
    toolUseId: \`tu-\${tag}-\${i}\`, generatedByModel: 't',
    embeddingText: \`row \${tag}-\${i}\`, embeddingModel: 'fake',
  }, v);
}
db.close();
`);

  try {
    // One process creates the schema first; concurrent migration is a separate concern.
    openDb(dbPath).close();

    const results = await Promise.allSettled(
      Array.from({ length: WRITERS }, (_, n) =>
        run('node', [writer, `w${n}`], { timeout: 60_000 })),
    );

    const failures = results.flatMap((r) =>
      r.status === 'rejected' ? [String((r.reason as { stderr?: string }).stderr ?? r.reason)] : []);
    assert.deepEqual(failures, [], `writer processes failed:\n${failures.join('\n---\n')}`);

    const db = openDb(dbPath);
    try {
      const rows = Number(db.prepare('SELECT count(*) c FROM observations').get()!['c']);
      const vecs = Number(db.prepare('SELECT count(*) c FROM observations_vec').get()!['c']);
      assert.equal(rows, WRITERS * PER_WRITER, 'rows were lost under concurrent writes');
      assert.equal(vecs, rows, 'vector count drifted from row count');
      assert.deepEqual(findOrphanVectors(db), []);
      assert.doesNotThrow(() =>
        db.exec(`INSERT INTO observations_fts(observations_fts) VALUES('integrity-check')`));
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
