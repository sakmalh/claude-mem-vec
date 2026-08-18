import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from '../helpers/db.ts';
import { fakeVector } from '../helpers/fake-embed.ts';
import { rowid } from '../../src/db/open.ts';
import { searchObservations } from '../../src/search/hybrid.ts';

interface Seed { id: number; project: string; title: string; narrative: string; vecFor: string }

function seed(db: ReturnType<typeof tempDb>['db'], rows: readonly Seed[]): void {
  db.prepare(`INSERT OR IGNORE INTO sessions(session_id,project,started_at_epoch) VALUES ('s',?,1)`)
    .run(rows[0]!.project);
  for (const r of rows) {
    db.prepare(`INSERT OR IGNORE INTO sessions(session_id,project,started_at_epoch) VALUES (?,?,1)`)
      .run(`s-${r.project}`, r.project);
    db.prepare(
      `INSERT INTO observations(id,session_id,project,type,title,narrative,content_hash,
                                embedding_text,embedding_model,created_at,created_at_epoch)
       VALUES (?,?,?,'discovery',?,?,?,?,'fake','now',1)`,
    ).run(r.id, `s-${r.project}`, r.project, r.title, r.narrative, `h${r.id}`, r.title);
    db.prepare('INSERT INTO observations_vec(observation_id,project,embedding) VALUES (?,?,?)')
      .run(rowid(r.id), r.project, fakeVector(r.vecFor));
  }
}

const ROWS: readonly Seed[] = [
  { id: 1, project: 'backend', title: 'Mongo model incompatibility', narrative: 'FieldDoesNotExist on load', vecFor: 'alpha' },
  { id: 2, project: 'backend', title: 'Dependency version mismatch', narrative: 'pins diverged', vecFor: 'beta' },
  { id: 3, project: 'backend', title: 'Wellness status computation', narrative: 'shared function', vecFor: 'gamma' },
  { id: 4, project: 'other',   title: 'Unrelated project row',       narrative: 'different entirely', vecFor: 'alpha' },
];

test('fuses both arms and ranks a dual match first', () => {
  const t = tempDb();
  try {
    seed(t.db, ROWS);
    const hits = searchObservations(t.db, 'mongo incompatibility', fakeVector('alpha'), { project: 'backend' });
    assert.equal(hits[0]!.id, 1);
    assert.notEqual(hits[0]!.vecRank, null, 'vector arm should have matched');
    assert.notEqual(hits[0]!.lexRank, null, 'lexical arm should have matched');
  } finally { t.close(); }
});

test('vector-only match still ranks when lexical finds nothing', () => {
  const t = tempDb();
  try {
    seed(t.db, ROWS);
    const hits = searchObservations(t.db, 'zzzznomatchterm', fakeVector('beta'), { project: 'backend' });
    assert.ok(hits.length > 0);
    assert.equal(hits[0]!.id, 2);
    assert.equal(hits[0]!.lexRank, null);
  } finally { t.close(); }
});

test('lexical-only match still ranks with no query vector', () => {
  const t = tempDb();
  try {
    seed(t.db, ROWS);
    const hits = searchObservations(t.db, 'wellness', null, { project: 'backend' });
    assert.equal(hits[0]!.id, 3);
    assert.equal(hits[0]!.vecRank, null);
  } finally { t.close(); }
});

test('project scoping excludes other projects from both arms', () => {
  const t = tempDb();
  try {
    seed(t.db, ROWS);
    const hits = searchObservations(t.db, 'unrelated project', fakeVector('alpha'), { project: 'backend' });
    assert.ok(hits.every((h) => h.id !== 4), 'row from project "other" leaked');
  } finally { t.close(); }
});

test('empty registry and unmatched queries return [] rather than throwing', () => {
  const t = tempDb();
  try {
    assert.deepEqual(searchObservations(t.db, 'anything', fakeVector('x')), []);
    seed(t.db, ROWS);
    assert.deepEqual(searchObservations(t.db, '', null), []);
    assert.deepEqual(searchObservations(t.db, '*^:', null), []);
  } finally { t.close(); }
});

test('FTS5 operator injection returns results, never an exception', () => {
  const t = tempDb();
  try {
    seed(t.db, ROWS);
    for (const q of ['" OR x NEAR/2 *', 'a:b', '^foo', '"']) {
      assert.doesNotThrow(() => searchObservations(t.db, q, null, { project: 'backend' }), `query ${q}`);
    }
  } finally { t.close(); }
});

test('limit is clamped to a sane range', () => {
  const t = tempDb();
  try {
    seed(t.db, ROWS);
    assert.ok(searchObservations(t.db, 'mongo', null, { limit: 0 }).length <= 1);
    assert.ok(searchObservations(t.db, 'mongo', null, { limit: -5 }).length <= 1);
    assert.ok(searchObservations(t.db, 'mongo', null, { limit: 1e9 }).length <= 100);
  } finally { t.close(); }
});
