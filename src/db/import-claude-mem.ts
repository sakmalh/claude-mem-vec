import { existsSync } from 'node:fs';
import type { Db } from './open.ts';
import { rowid } from './open.ts';
import type { EmbeddingProvider } from '../embed/index.ts';
import { redact } from '../safety/redact.ts';

export interface ImportStats {
  readonly sessions: number;
  readonly observations: number;
  readonly skipped: number;
  readonly redacted: number;
}

interface SourceRow {
  memory_session_id: string;
  project: string;
  type: string;
  title: string | null;
  subtitle: string | null;
  facts: string | null;
  narrative: string | null;
  concepts: string | null;
  files_read: string | null;
  files_modified: string | null;
  prompt_number: number | null;
  content_hash: string | null;
  generated_by_model: string | null;
  created_at: string | null;
  created_at_epoch: number | null;
}

/** What gets embedded. The narrative carries the meaning FTS5 alone cannot reach. */
export function observationEmbeddingText(r: {
  title: string | null;
  subtitle: string | null;
  facts: string | null;
  narrative: string | null;
}): string {
  const facts = ((): string => {
    try { return (JSON.parse(r.facts ?? '[]') as string[]).join(' '); } catch { return ''; }
  })();
  return [r.title, r.subtitle, facts, r.narrative].filter(Boolean).join('\n');
}

/**
 * Imports observations from a claude-mem SQLite database.
 *
 * Both sides are SQLite, so this is ATTACH plus INSERT..SELECT rather than an ETL
 * pass. Embeddings still have to be computed, which is the slow part.
 */
export async function importFromClaudeMem(
  db: Db,
  embedder: EmbeddingProvider,
  sourcePath: string,
  opts: { batchSize?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<ImportStats> {
  if (!existsSync(sourcePath)) throw new Error(`No claude-mem database at ${sourcePath}`);

  db.exec(`ATTACH DATABASE '${sourcePath.replace(/'/g, "''")}' AS cm`);
  try {
    const sessions = db
      .prepare(
        `SELECT DISTINCT s.memory_session_id AS id, s.project, s.custom_title AS title,
                s.started_at_epoch
           FROM cm.sdk_sessions s
          WHERE s.memory_session_id IS NOT NULL`,
      )
      .all() as Array<{ id: string; project: string; title: string | null; started_at_epoch: number }>;

    // claude-mem's sdk_sessions carries no cwd, so imported sessions have none.
    const insSession = db.prepare(
      `INSERT OR IGNORE INTO sessions(session_id, project, cwd, title, status, started_at_epoch)
       VALUES (?,?,NULL,?,'completed',?)`,
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const s of sessions) insSession.run(s.id, s.project, s.title, s.started_at_epoch);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }

    const rows = db
      .prepare(
        `SELECT o.memory_session_id, o.project, o.type, o.title, o.subtitle, o.facts,
                o.narrative, o.concepts, o.files_read, o.files_modified, o.prompt_number,
                o.content_hash, o.generated_by_model, o.created_at, o.created_at_epoch
           FROM cm.observations o
           JOIN sessions s ON s.session_id = o.memory_session_id
          ORDER BY o.id`,
      )
      .all() as unknown as SourceRow[];

    let imported = 0;
    let skipped = 0;
    let redactedCount = 0;
    const batchSize = opts.batchSize ?? 64;

    const insObs = db.prepare(
      `INSERT OR IGNORE INTO observations(
         session_id, project, cwd, type, title, subtitle, facts, narrative, concepts,
         files_read, files_modified, prompt_number, tool_use_id, content_hash,
         generated_by_model, embedding_text, embedding_model, created_at, created_at_epoch)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)`,
    );
    const insVec = db.prepare(
      'INSERT INTO observations_vec(observation_id, project, embedding) VALUES (?,?,?)',
    );

    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);

      // S4: imported rows were captured by another tool under its own rules, so they
      // are treated as untrusted input and re-scanned before they land here.
      const prepared = batch.map((r) => {
        const raw = observationEmbeddingText(r);
        const { text, redacted } = redact(raw);
        if (redacted.length > 0) redactedCount++;
        return { row: r, text };
      });

      const vectors = await embedder.embed(prepared.map((p) => p.text));

      db.exec('BEGIN IMMEDIATE');
      try {
        for (let k = 0; k < prepared.length; k++) {
          const { row: r, text } = prepared[k]!;
          const hash = r.content_hash ?? `imported-${i + k}`;
          insObs.run(
            r.memory_session_id, r.project, null, r.type, r.title ?? '(untitled)', r.subtitle,
            r.facts, r.narrative, r.concepts, r.files_read, r.files_modified,
            r.prompt_number, hash, r.generated_by_model, text, embedder.model,
            r.created_at ?? new Date().toISOString(), r.created_at_epoch ?? Date.now(),
          );
          const changed = Number(db.prepare('SELECT changes() AS c').get()!['c']);
          if (changed === 0) { skipped++; continue; }
          const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get()!['id']);
          insVec.run(rowid(id), r.project, vectors[k]!);
          imported++;
        }
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }

      opts.onProgress?.(Math.min(i + batchSize, rows.length), rows.length);
    }

    return { sessions: sessions.length, observations: imported, skipped, redacted: redactedCount };
  } finally {
    db.exec('DETACH DATABASE cm');
  }
}
