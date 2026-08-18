import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from '../helpers/db.ts';
import {
  enqueue, claim, complete, fail, depth, reapStaleClaims,
  MAX_ATTEMPTS, STALE_CLAIM_MS, MAX_QUEUE_DEPTH,
} from '../../src/worker/queue.ts';

const base = { sessionId: 's1', kind: 'observation' as const, project: 'p' };

test('enqueue then claim returns the item and marks it processing', () => {
  const t = tempDb();
  try {
    assert.ok(enqueue(t.db, { ...base, toolUseId: 'tu-1', toolName: 'Read' }));
    const item = claim(t.db);
    assert.equal(item?.toolUseId, 'tu-1');
    assert.equal(item?.attempts, 1);
    assert.deepEqual(depth(t.db), { pending: 0, processing: 1, failed: 0 });
  } finally { t.close(); }
});

// A retried hook resends the same tool_use_id; the partial unique index absorbs it.
test('duplicate tool_use_id is rejected, null tool_use_id is exempt', () => {
  const t = tempDb();
  try {
    assert.ok(enqueue(t.db, { ...base, toolUseId: 'tu-1' }));
    assert.equal(enqueue(t.db, { ...base, toolUseId: 'tu-1' }), false, 'duplicate accepted');
    assert.ok(enqueue(t.db, { ...base, toolUseId: null }));
    assert.ok(enqueue(t.db, { ...base, toolUseId: null }), 'null must not collide with null');
    assert.equal(depth(t.db).pending, 3);
  } finally { t.close(); }
});

test('claim is FIFO and never hands the same row to two callers', () => {
  const t = tempDb();
  try {
    for (const id of ['a', 'b', 'c']) enqueue(t.db, { ...base, toolUseId: id });
    const seen = [claim(t.db), claim(t.db), claim(t.db)].map((i) => i?.toolUseId);
    assert.deepEqual(seen, ['a', 'b', 'c']);
    assert.equal(claim(t.db), null, 'queue should be drained');
    assert.equal(new Set(seen).size, 3, 'a row was claimed twice');
  } finally { t.close(); }
});

test('complete removes the item', () => {
  const t = tempDb();
  try {
    enqueue(t.db, { ...base, toolUseId: 'tu-1' });
    complete(t.db, claim(t.db)!.id);
    assert.deepEqual(depth(t.db), { pending: 0, processing: 0, failed: 0 });
  } finally { t.close(); }
});

test('fail retries until attempts are exhausted, then parks the item', () => {
  const t = tempDb();
  try {
    enqueue(t.db, { ...base, toolUseId: 'tu-1' });
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      const item = claim(t.db)!;
      assert.equal(fail(t.db, item.id, `attempt ${i}`), 'retry');
      assert.equal(depth(t.db).pending, 1, 'item should be requeued');
    }
    const last = claim(t.db)!;
    assert.equal(last.attempts, MAX_ATTEMPTS);
    assert.equal(fail(t.db, last.id, 'final'), 'failed');
    assert.deepEqual(depth(t.db), { pending: 0, processing: 0, failed: 1 });
    assert.equal(claim(t.db), null, 'a failed item must not be reclaimed');
  } finally { t.close(); }
});

/**
 * The silent-stall case: a worker dies mid-item. Without the reaper the row sits in
 * 'processing' forever — never retried, never reported.
 */
test('a stale processing claim is returned to the queue', () => {
  const t = tempDb();
  try {
    enqueue(t.db, { ...base, toolUseId: 'tu-1' });
    const item = claim(t.db)!;
    assert.equal(depth(t.db).processing, 1);

    // Nothing happens before the timeout.
    assert.equal(reapStaleClaims(t.db, Date.now()), 0);
    assert.equal(depth(t.db).processing, 1);

    const later = Date.now() + STALE_CLAIM_MS + 1000;
    assert.equal(reapStaleClaims(t.db, later), 1);
    assert.equal(depth(t.db).pending, 1, 'stranded item was not recovered');

    const again = claim(t.db, later)!;
    assert.equal(again.id, item.id);
    assert.equal(again.attempts, 2, 'attempts should carry across the crash');
  } finally { t.close(); }
});

test('a stale claim that already exhausted its attempts is parked, not looped', () => {
  const t = tempDb();
  try {
    enqueue(t.db, { ...base, toolUseId: 'tu-1' });
    let when = Date.now();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      claim(t.db, when);
      when += STALE_CLAIM_MS + 1000;
      reapStaleClaims(t.db, when);
    }
    assert.equal(depth(t.db).failed, 1, 'crashed item retried forever');
  } finally { t.close(); }
});

test('claim implicitly reaps, so a crashed worker self-heals', () => {
  const t = tempDb();
  try {
    enqueue(t.db, { ...base, toolUseId: 'tu-1' });
    claim(t.db);
    const recovered = claim(t.db, Date.now() + STALE_CLAIM_MS + 1000);
    assert.equal(recovered?.toolUseId, 'tu-1');
  } finally { t.close(); }
});

test('queue depth is bounded', () => {
  const t = tempDb();
  try {
    const ins = t.db.prepare(
      `INSERT INTO queue(session_id,kind,project,tool_use_id,created_at_epoch)
       VALUES ('s1','observation','p',?,?)`,
    );
    t.db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < MAX_QUEUE_DEPTH; i++) ins.run(`bulk-${i}`, i);
    t.db.exec('COMMIT');
    assert.equal(enqueue(t.db, { ...base, toolUseId: 'overflow' }), false, 'queue grew past its cap');
  } finally { t.close(); }
});
