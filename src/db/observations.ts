import { createHash } from 'node:crypto';
import type { Db } from './open.ts';
import { rowid } from './open.ts';

export interface ObservationInput {
  readonly sessionId: string;
  readonly project: string;
  readonly cwd: string;
  readonly type: string;
  readonly title: string;
  readonly subtitle: string;
  readonly facts: readonly string[];
  readonly narrative: string;
  readonly concepts: readonly string[];
  readonly filesRead: readonly string[];
  readonly filesModified: readonly string[];
  readonly promptNumber: number;
  readonly toolUseId: string | null;
  readonly generatedByModel: string;
  readonly embeddingText: string;
  readonly embeddingModel: string;
}

export const contentHash = (o: ObservationInput): string =>
  createHash('sha256')
    .update(o.title).update(' ')
    .update(o.subtitle).update(' ')
    .update(o.facts.join(' '))
    .digest('hex')
    .slice(0, 16);

/**
 * Writes the row, its FTS entry (via trigger) and its vector in one transaction.
 * Returns the existing id when an identical observation is already stored.
 */
export function insertObservation(db: Db, o: ObservationInput, vector: Float32Array): number {
  const hash = contentHash(o);
  const existing = db
    .prepare('SELECT id FROM observations WHERE project = ? AND content_hash = ?')
    .get(o.project, hash) as { id: number } | undefined;
  if (existing) return Number(existing.id);

  const now = new Date();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO observations(session_id,project,cwd,type,title,subtitle,facts,narrative,
                                concepts,files_read,files_modified,prompt_number,tool_use_id,
                                content_hash,generated_by_model,embedding_text,embedding_model,
                                created_at,created_at_epoch)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      o.sessionId, o.project, o.cwd, o.type, o.title, o.subtitle,
      JSON.stringify(o.facts), o.narrative, JSON.stringify(o.concepts),
      JSON.stringify(o.filesRead), JSON.stringify(o.filesModified),
      o.promptNumber, o.toolUseId, hash, o.generatedByModel,
      o.embeddingText, o.embeddingModel, now.toISOString(), now.getTime(),
    );
    const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get()!['id']);
    db.prepare('INSERT INTO observations_vec(observation_id,project,embedding) VALUES (?,?,?)')
      .run(rowid(id), o.project, vector);
    db.exec('COMMIT');
    return id;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * vec0 tables have no foreign keys, so every delete path must clear the vector by
 * hand. An orphaned vector is not inert: it keeps matching queries and returns an
 * id whose row no longer exists.
 */
export function deleteObservation(db: Db, id: number): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM observations_vec WHERE observation_id = ?').run(rowid(id));
    db.prepare('DELETE FROM observations WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Deleting a session cascades to its observations in SQLite, which means no
 * application code sees those deletes. The vectors must therefore be collected
 * before the cascade fires.
 */
export function deleteSession(db: Db, sessionId: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const ids = db
      .prepare('SELECT id FROM observations WHERE session_id = ?')
      .all(sessionId) as Array<{ id: number }>;
    const delVec = db.prepare('DELETE FROM observations_vec WHERE observation_id = ?');
    for (const { id } of ids) delVec.run(rowid(Number(id)));
    db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Detects vectors whose observation is gone — the failure this module exists to prevent. */
export function findOrphanVectors(db: Db): number[] {
  const rows = db
    .prepare(
      `SELECT v.observation_id AS id FROM observations_vec v
        WHERE NOT EXISTS (SELECT 1 FROM observations o WHERE o.id = v.observation_id)`,
    )
    .all() as Array<{ id: number }>;
  return rows.map((r) => Number(r.id));
}
