import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from '../helpers/db.ts';
import { fakeVector } from '../helpers/fake-embed.ts';
import { insertObservation } from '../../src/db/observations.ts';
import { searchObservations } from '../../src/search/hybrid.ts';

function add(db: ReturnType<typeof tempDb>['db'], title: string, narrative: string, vecFor: string): number {
  db.prepare(`INSERT OR IGNORE INTO sessions(session_id,project,started_at_epoch) VALUES ('s','p',1)`).run();
  return insertObservation(db, {
    sessionId: 's', project: 'p', cwd: '/p', type: 'discovery',
    title, subtitle: '', facts: [], narrative, concepts: [],
    filesRead: [], filesModified: [], promptNumber: 1, toolUseId: null,
    generatedByModel: 't', embeddingText: title, embeddingModel: 'fake',
  }, fakeVector(vecFor));
}

/**
 * RRF gives 1/(60+rank) per arm. A row matched by both arms must therefore outrank
 * a row matched by one, even when the single-arm row ranks first in its own arm.
 */
test('a dual-arm match outranks a stronger single-arm match', () => {
  const t = tempDb();
  try {
    const both = add(t.db, 'quokka retrieval', 'quokka narrative', 'target');
    const vecOnly = add(t.db, 'unrelated wording', 'nothing shared', 'target');
    add(t.db, 'quokka elsewhere', 'quokka again', 'far-away-vector');

    const hits = searchObservations(t.db, 'quokka', fakeVector('target'), { project: 'p' });
    const rank = (id: number): number => hits.findIndex((h) => h.id === id);

    assert.equal(hits[0]!.id, both, 'row matched by both arms should win');
    assert.ok(rank(both) < rank(vecOnly));
    assert.notEqual(hits[0]!.vecRank, null);
    assert.notEqual(hits[0]!.lexRank, null);
  } finally { t.close(); }
});

test('scores are monotonically non-increasing', () => {
  const t = tempDb();
  try {
    for (let i = 0; i < 12; i++) add(t.db, `record ${i} alpha`, `narrative alpha ${i}`, `v${i}`);
    const hits = searchObservations(t.db, 'alpha record', fakeVector('v3'), { project: 'p', limit: 10 });
    assert.ok(hits.length > 1);
    for (let i = 1; i < hits.length; i++) {
      assert.ok(hits[i - 1]!.score >= hits[i]!.score, `score rose at position ${i}`);
    }
  } finally { t.close(); }
});

test('score matches the RRF formula for a known pair of ranks', () => {
  const t = tempDb();
  try {
    add(t.db, 'singular beacon', 'beacon narrative', 'v1');
    const [hit] = searchObservations(t.db, 'beacon', fakeVector('v1'), { project: 'p' });
    // Sole match in both arms, so rank 1 in each.
    const expected = 1 / 61 + 1 / 61;
    assert.ok(Math.abs(hit!.score - expected) < 1e-9, `got ${hit!.score}, want ${expected}`);
  } finally { t.close(); }
});

test('maxDistance gates out far vector hits and drops lexical-only rows', () => {
  const t = tempDb();
  try {
    add(t.db, 'gated candidate', 'lexical only match here', 'far');
    // Without a gate the lexical arm alone returns the row.
    assert.equal(searchObservations(t.db, 'lexical', null, { project: 'p' }).length, 1);
    // With a gate, a row lacking a close vector hit must not survive.
    assert.equal(
      searchObservations(t.db, 'lexical', fakeVector('completely-different'), {
        project: 'p', maxDistance: 0.1,
      }).length,
      0,
    );
  } finally { t.close(); }
});

test('deduplicates: one row appears once even when both arms match it', () => {
  const t = tempDb();
  try {
    const id = add(t.db, 'unique subject', 'unique subject narrative', 'v1');
    const hits = searchObservations(t.db, 'unique subject', fakeVector('v1'), { project: 'p' });
    assert.equal(hits.filter((h) => h.id === id).length, 1);
  } finally { t.close(); }
});
