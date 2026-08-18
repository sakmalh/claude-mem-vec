import type { Db } from '../db/open.ts';

export type QueueKind = 'observation' | 'summarize';

export interface QueueItem {
  readonly id: number;
  readonly sessionId: string;
  readonly kind: QueueKind;
  readonly toolName: string | null;
  readonly toolInput: string | null;
  readonly toolResponse: string | null;
  readonly toolUseId: string | null;
  readonly cwd: string | null;
  readonly project: string;
  readonly promptNumber: number | null;
  readonly attempts: number;
}

export interface EnqueueInput {
  readonly sessionId: string;
  readonly kind: QueueKind;
  readonly project: string;
  readonly cwd?: string | null;
  readonly toolName?: string | null;
  readonly toolInput?: string | null;
  readonly toolResponse?: string | null;
  readonly toolUseId?: string | null;
  readonly promptNumber?: number | null;
}

/** Give up after this many failures rather than retrying a poisoned item forever. */
export const MAX_ATTEMPTS = 3;

/** A claim older than this is assumed to belong to a worker that died. */
export const STALE_CLAIM_MS = 5 * 60 * 1000;

/** S8: one runaway session must not be able to grow the queue without bound. */
export const MAX_QUEUE_DEPTH = 5000;

/**
 * Returns false when the item was a duplicate or the queue is full. Retried hooks
 * resend the same tool_use_id, which the partial unique index absorbs.
 */
export function enqueue(db: Db, input: EnqueueInput): boolean {
  const depth = Number(
    db.prepare(`SELECT count(*) c FROM queue WHERE status != 'failed'`).get()!['c'],
  );
  if (depth >= MAX_QUEUE_DEPTH) return false;

  db.prepare(
    `INSERT OR IGNORE INTO queue(session_id, kind, tool_name, tool_input, tool_response,
                                 tool_use_id, cwd, project, prompt_number, created_at_epoch)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    input.sessionId, input.kind, input.toolName ?? null, input.toolInput ?? null,
    input.toolResponse ?? null, input.toolUseId ?? null, input.cwd ?? null,
    input.project, input.promptNumber ?? null, Date.now(),
  );
  return Number(db.prepare('SELECT changes() AS c').get()!['c']) > 0;
}

const toItem = (r: Record<string, unknown>): QueueItem => ({
  id: Number(r['id']),
  sessionId: String(r['session_id']),
  kind: r['kind'] as QueueKind,
  toolName: (r['tool_name'] as string | null) ?? null,
  toolInput: (r['tool_input'] as string | null) ?? null,
  toolResponse: (r['tool_response'] as string | null) ?? null,
  toolUseId: (r['tool_use_id'] as string | null) ?? null,
  cwd: (r['cwd'] as string | null) ?? null,
  project: String(r['project']),
  promptNumber: r['prompt_number'] === null ? null : Number(r['prompt_number']),
  attempts: Number(r['attempts']),
});

/**
 * Atomically take the oldest pending item.
 *
 * The UPDATE..RETURNING is a single statement, so two workers cannot claim the same
 * row; no external lock is involved.
 */
export function claim(db: Db, now = Date.now()): QueueItem | null {
  reapStaleClaims(db, now);

  const row = db
    .prepare(
      `UPDATE queue
          SET status = 'processing', attempts = attempts + 1, claimed_at_epoch = ?
        WHERE id = (SELECT id FROM queue WHERE status = 'pending'
                     ORDER BY created_at_epoch LIMIT 1)
        RETURNING *`,
    )
    .get(now) as Record<string, unknown> | undefined;

  return row ? toItem(row) : null;
}

/**
 * Returns crashed workers' claims to the queue.
 *
 * Without this an item claimed by a process that then died stays 'processing'
 * forever: never retried, never surfaced, and invisible in any error log.
 */
export function reapStaleClaims(db: Db, now = Date.now()): number {
  const cutoff = now - STALE_CLAIM_MS;
  db.prepare(
    `UPDATE queue
        SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
            last_error = 'reclaimed after stale processing claim'
      WHERE status = 'processing' AND claimed_at_epoch IS NOT NULL AND claimed_at_epoch < ?`,
  ).run(MAX_ATTEMPTS, cutoff);
  return Number(db.prepare('SELECT changes() AS c').get()!['c']);
}

export function complete(db: Db, id: number): void {
  db.prepare('DELETE FROM queue WHERE id = ?').run(id);
}

/** Requeues unless the item has exhausted its attempts, in which case it is parked. */
export function fail(db: Db, id: number, error: string): 'retry' | 'failed' {
  const row = db.prepare('SELECT attempts FROM queue WHERE id = ?').get(id) as
    | { attempts: number }
    | undefined;
  if (!row) return 'failed';

  const done = Number(row.attempts) >= MAX_ATTEMPTS;
  db.prepare(
    `UPDATE queue SET status = ?, last_error = ?, claimed_at_epoch = NULL WHERE id = ?`,
  ).run(done ? 'failed' : 'pending', error.slice(0, 500), id);
  return done ? 'failed' : 'retry';
}

export interface QueueDepth {
  readonly pending: number;
  readonly processing: number;
  readonly failed: number;
}

export function depth(db: Db): QueueDepth {
  const rows = db.prepare('SELECT status, count(*) c FROM queue GROUP BY status').all() as Array<{
    status: string;
    c: number;
  }>;
  const get = (s: string): number => Number(rows.find((r) => r.status === s)?.c ?? 0);
  return { pending: get('pending'), processing: get('processing'), failed: get('failed') };
}
