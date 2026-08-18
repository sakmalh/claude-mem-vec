import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from '../helpers/db.ts';
import { fakeVector } from '../helpers/fake-embed.ts';
import { rowid } from '../../src/db/open.ts';
import { insertObservation, deleteObservation, deleteSession, findOrphanVectors } from '../../src/db/observations.ts';
import { searchObservations } from '../../src/search/hybrid.ts';

function seedOne(db: ReturnType<typeof tempDb>['db'], id: number, title: string) {
  db.prepare(`INSERT OR IGNORE INTO sessions(session_id,project,started_at_epoch) VALUES ('s','p',1)`).run();
  return insertObservation(db, {
    sessionId: 's', project: 'p', cwd: '/p', type: 'discovery',
    title, subtitle: 'sub', facts: [], narrative: `narrative for ${title}`,
    concepts: [], filesRead: [], filesModified: [], promptNumber: 1,
    toolUseId: `tu-${id}`, generatedByModel: 'test',
    embeddingText: title, embeddingModel: 'fake',
  }, fakeVector(title));
}

/**
 * vec0 virtual tables take no part in foreign keys, so a cascade that cleans up
 * observations silently leaves its vectors behind. Orphans then surface as search
 * hits pointing at rows that no longer exist.
 */
test('deleting an observation removes its vector and FTS rows', () => {
  const t = tempDb();
  try {
    const id = seedOne(t.db, 1, 'Mongo model incompatibility');
    assert.equal(t.db.prepare('SELECT count(*) c FROM observations_vec').get()!['c'], 1);
    assert.equal(t.db.prepare(`SELECT count(*) c FROM observations_fts WHERE observations_fts MATCH 'mongo'`).get()!['c'], 1);

    deleteObservation(t.db, id);

    assert.equal(t.db.prepare('SELECT count(*) c FROM observations').get()!['c'], 0);
    assert.equal(t.db.prepare('SELECT count(*) c FROM observations_vec').get()!['c'], 0, 'orphan vector left behind');
    assert.equal(t.db.prepare(`SELECT count(*) c FROM observations_fts WHERE observations_fts MATCH 'mongo'`).get()!['c'], 0);
  } finally { t.close(); }
});

test('search never returns a hit whose row is gone', () => {
  const t = tempDb();
  try {
    const keep = seedOne(t.db, 1, 'Keep this observation');
    const drop = seedOne(t.db, 2, 'Drop this observation');
    deleteObservation(t.db, drop);

    const hits = searchObservations(t.db, 'observation', fakeVector('Drop this observation'), { project: 'p' });
    assert.ok(hits.every((h) => h.id !== drop), 'deleted row surfaced in search');
    assert.ok(hits.some((h) => h.id === keep));
  } finally { t.close(); }
});

// Session cascade is the dangerous one: SQLite removes the observations for us, so
// nothing in our code sees the delete and the vectors would be stranded.
test('deleting a session cleans up its observations vectors too', () => {
  const t = tempDb();
  try {
    seedOne(t.db, 1, 'First observation');
    seedOne(t.db, 2, 'Second observation');
    assert.equal(t.db.prepare('SELECT count(*) c FROM observations_vec').get()!['c'], 2);

    deleteSession(t.db, 's');

    assert.equal(t.db.prepare('SELECT count(*) c FROM observations').get()!['c'], 0);
    assert.equal(t.db.prepare('SELECT count(*) c FROM observations_vec').get()!['c'], 0,
      'FK cascade removed rows but left vectors orphaned');
  } finally { t.close(); }
});

test('updating an observation keeps FTS in sync', () => {
  const t = tempDb();
  try {
    const id = seedOne(t.db, 1, 'Zeppelin');
    // Rewrite every indexed column, or the seed narrative keeps the old token alive
    // and the assertion passes for the wrong reason.
    t.db.prepare('UPDATE observations SET title = ?, subtitle = ?, narrative = ? WHERE id = ?')
      .run('Kumquat', 'sub', 'narrative for Kumquat', id);

    const count = (term: string): number =>
      Number(t.db.prepare(`SELECT count(*) c FROM observations_fts WHERE observations_fts MATCH ?`).get(term)!['c']);

    assert.equal(count('zeppelin'), 0, 'stale FTS entry survived the update');
    assert.equal(count('kumquat'), 1);
  } finally { t.close(); }
});

test('FTS index stays internally consistent after churn', () => {
  const t = tempDb();
  try {
    const ids = [1, 2, 3].map((n) => seedOne(t.db, n, `Observation number ${n}`));
    t.db.prepare('UPDATE observations SET title = ? WHERE id = ?').run('Rewritten', ids[1]!);
    deleteObservation(t.db, ids[2]!);

    // FTS5's own checker catches desynchronization a MATCH query would hide.
    assert.doesNotThrow(() =>
      t.db.exec(`INSERT INTO observations_fts(observations_fts) VALUES('integrity-check')`));
    assert.deepEqual(findOrphanVectors(t.db), []);
  } finally { t.close(); }
});

test('a vector of the wrong dimension is rejected, not silently stored', () => {
  const t = tempDb();
  try {
    t.db.prepare(`INSERT INTO sessions(session_id,project,started_at_epoch) VALUES ('s','p',1)`).run();
    assert.throws(
      () => t.db.prepare('INSERT INTO observations_vec(observation_id,project,embedding) VALUES (?,?,?)')
              .run(rowid(1), 'p', new Float32Array(128)),
      /dimension|expected|768|384|invalid/i,
    );
  } finally { t.close(); }
});
