import type { Db } from '../db/open.ts';
import { assertEmbeddingModel, openDb, rowid, transaction } from '../db/open.ts';
import { toFtsQuery } from '../safety/fts.ts';
import { searchSkills } from '../search/hybrid.ts';
import {
  getSkill, getSkillById, listSkills, pushSkill, recordFetch, removeSkill, setEnabled,
  type SkillRow,
} from '../skills/registry.ts';
import type {
  ListFilter, ScoredId, SkillId, SkillStat, StorageBackend, StoredFile,
  UpsertSkillInput, UpsertSkillResult,
} from './backend.ts';

const asNumber = (id: SkillId): number => {
  const n = typeof id === 'number' ? id : Number(id);
  if (!Number.isInteger(n)) throw new Error(`Not a SQLite skill id: ${String(id)}`);
  return n;
};

/**
 * Thin adapter over the existing, tested SQLite functions. It deliberately adds no
 * logic of its own — the point of extracting the interface was to describe what the
 * working implementation already does, not to rewrite it.
 */
export class SqliteBackend implements StorageBackend {
  readonly kind = 'sqlite' as const;
  readonly nativeVectorSearch = true;

  readonly db: Db;

  constructor(dbOrPath: Db | string) {
    this.db = typeof dbOrPath === 'string' ? openDb(dbOrPath) : dbOrPath;
  }

  async init(embeddingModel: string): Promise<void> {
    assertEmbeddingModel(this.db, embeddingModel);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async upsertSkill(input: UpsertSkillInput): Promise<UpsertSkillResult> {
    const res = await pushSkill(
      this.db,
      { model: input.embeddingModel, dim: input.vector.length, embed: async () => [input.vector] },
      input.source,
      {
        scope: input.scope,
        project: input.project,
        tags: input.tags,
        source: input.origin,
        sourceType: input.sourceType,
        force: input.force,
      },
    );
    return res;
  }

  async getSkill(name: string, project?: string | null): Promise<SkillRow | null> {
    return getSkill(this.db, name, project ?? null);
  }

  async getSkillById(id: SkillId): Promise<SkillRow | null> {
    return getSkillById(this.db, asNumber(id));
  }

  async listSkills(filter: ListFilter = {}): Promise<SkillRow[]> {
    return listSkills(this.db, filter);
  }

  async removeSkill(id: SkillId): Promise<void> {
    removeSkill(this.db, asNumber(id));
  }

  async setEnabled(id: SkillId, enabled: boolean): Promise<void> {
    setEnabled(this.db, asNumber(id), enabled);
  }

  async recordFetch(id: SkillId): Promise<void> {
    recordFetch(this.db, asNumber(id));
  }

  async skillFiles(id: SkillId): Promise<StoredFile[]> {
    const rows = this.db
      .prepare('SELECT path, content, encoding, bytes FROM skill_files WHERE skill_id = ? ORDER BY path')
      .all(asNumber(id)) as Array<{ path: string; content: Uint8Array; encoding: string; bytes: number }>;
    return rows.map((r) => ({
      path: r.path,
      content: Buffer.from(r.content),
      encoding: r.encoding as 'utf8' | 'base64',
      bytes: Number(r.bytes),
    }));
  }

  async nearestSkillDistance(vector: Float32Array): Promise<number | null> {
    const row = this.db
      .prepare('SELECT distance FROM skills_vec WHERE embedding MATCH ? AND k = 1')
      .get(vector) as { distance: number } | undefined;
    return row ? Number(row.distance) : null;
  }

  async lexicalSkillRank(query: string, limit: number): Promise<ScoredId[]> {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const rows = this.db
      .prepare(
        `SELECT f.rowid AS id, f.rank AS rank FROM skills_fts f
           JOIN skills s ON s.id = f.rowid
          WHERE skills_fts MATCH ? AND s.enabled = 1
          ORDER BY f.rank LIMIT ?`,
      )
      .all(fts, limit) as Array<{ id: number; rank: number }>;
    // FTS5 rank is negative BM25; negate so larger is better, as the interface expects.
    return rows.map((r) => ({ id: Number(r.id), score: -Number(r.rank), distance: null }));
  }

  async vectorSkillRank(vector: Float32Array, limit: number): Promise<ScoredId[]> {
    return searchSkills(this.db, '', vector, { limit }).map((h) => ({
      id: h.id,
      score: h.score,
      distance: h.distance,
    }));
  }

  async skillStats(): Promise<SkillStat[]> {
    const rows = this.db
      .prepare('SELECT name, fetched_count, last_fetched_at FROM skills ORDER BY fetched_count DESC, name')
      .all() as Array<{ name: string; fetched_count: number; last_fetched_at: string | null }>;
    return rows.map((r) => ({
      name: r.name,
      fetched: Number(r.fetched_count),
      lastFetchedAt: r.last_fetched_at,
    }));
  }

  async replaceVector(id: SkillId, vector: Float32Array, embeddingModel: string): Promise<void> {
    const n = asNumber(id);
    transaction(this.db, () => {
      // vec0 has no upsert, and no foreign key to cascade the old row away.
      this.db.prepare('DELETE FROM skills_vec WHERE skill_id = ?').run(rowid(n));
      this.db.prepare('INSERT INTO skills_vec(skill_id, embedding) VALUES (?,?)').run(rowid(n), vector);
      this.db.prepare('UPDATE skills SET embedding_model = ? WHERE id = ?').run(embeddingModel, n);
      this.db
        .prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('embedding_model', ?)`)
        .run(embeddingModel);
    });
  }

  /** vec0 writes inside the same transaction as the row, so there is nothing to wait for. */
  async waitForVectorConsistency(): Promise<boolean> {
    return true;
  }
}
