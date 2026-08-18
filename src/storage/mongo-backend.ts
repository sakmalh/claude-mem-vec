import { Binary, MongoClient, ObjectId, type Collection, type Db as MongoDb } from 'mongodb';
import { LIMITS } from '../skills/limits.ts';
import { SkillBodyChangedError, skillChecksum, type SkillRow } from '../skills/registry.ts';
import type {
  ListFilter, ScoredId, SkillId, SkillStat, StorageBackend, StoredFile,
  UpsertSkillInput, UpsertSkillResult,
} from './backend.ts';

const VECTOR_INDEX = 'skills_vec';

interface SkillDoc {
  _id: ObjectId;
  name: string;
  description: string;
  body: string;
  scope: 'global' | 'project';
  project: string | null;
  tags: string[];
  version: number;
  checksum: string;
  source: string | null;
  source_type: 'local' | 'imported' | 'shared';
  enabled: boolean;
  embedding: Binary;
  embedding_model: string;
  files: Array<{ path: string; content: Binary; encoding: 'utf8' | 'base64'; bytes: number }>;
  versions: Array<{ version: number; body: string; checksum: string; created_at: Date }>;
  fetched_count: number;
  last_fetched_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const toRow = (d: SkillDoc): SkillRow => ({
  id: d._id.toHexString() as unknown as number,
  name: d.name,
  description: d.description,
  body: d.body,
  scope: d.scope,
  project: d.project,
  tags: d.tags,
  version: d.version,
  checksum: d.checksum,
  sourceType: d.source_type,
  enabled: d.enabled,
});

/**
 * MongoDB skill store, usable against Atlas or a plain mongod.
 *
 * Vectors are BSON Binary subtype 9 (float32): 1536 bytes for 384 dimensions where
 * an array of doubles would take roughly 3.1 KB, and the only form Atlas can
 * quantise. Verified present on driver 7.x via Binary.fromFloat32Array.
 *
 * The interface mirrors SqliteBackend rather than exposing a fused search, because
 * gating and ranking are separate jobs here too (docs/arm-roles.md).
 */
export class MongoBackend implements StorageBackend {
  readonly kind = 'mongo' as const;

  #client: MongoClient;
  #db: MongoDb;
  #skills: Collection<SkillDoc>;
  #native = false;

  constructor(uri: string, dbName = 'claude_mem_vec') {
    this.#client = new MongoClient(uri);
    this.#db = this.#client.db(dbName);
    this.#skills = this.#db.collection<SkillDoc>('skills');
  }

  /** True once a queryable $vectorSearch index exists; otherwise scoring is in-process. */
  get nativeVectorSearch(): boolean {
    return this.#native;
  }

  async init(embeddingModel: string): Promise<void> {
    await this.#client.connect();

    await this.#skills.createIndex(
      { name: 1, scope: 1, project: 1 },
      { unique: true, name: 'ux_name_scope_project' },
    );
    await this.#skills.createIndex(
      { name: 'text', description: 'text', tags: 'text' },
      { name: 'ix_text', weights: { name: 3, description: 2, tags: 1 } },
    );

    const meta = this.#db.collection<{ _id: string; value: string }>('meta');
    const existing = await meta.findOne({ _id: 'embedding_model' });
    if (!existing) {
      await meta.insertOne({ _id: 'embedding_model', value: embeddingModel });
    } else if (existing.value !== embeddingModel) {
      throw new Error(
        `Database was built with embedding model "${existing.value}" but "${embeddingModel}" is configured.`,
      );
    }

    this.#native = await this.#ensureVectorIndex();
  }

  /**
   * Atlas ships a search node; a plain mongod does not, and rejects the command.
   * Failure here is expected deployment variation, not an error — the brute-force
   * path covers it.
   */
  async #ensureVectorIndex(): Promise<boolean> {
    try {
      // createSearchIndex fails with NamespaceNotFound against a collection that
      // does not exist yet, which on a fresh database is the normal case.
      await this.#db.createCollection('skills').catch(() => undefined);

      const existing = await this.#skills.listSearchIndexes().toArray();
      if (!existing.some((i) => i.name === VECTOR_INDEX)) {
        await this.#skills.createSearchIndex({
          name: VECTOR_INDEX,
          type: 'vectorSearch',
          definition: {
            fields: [
              { type: 'vector', path: 'embedding', numDimensions: 384, similarity: 'cosine' },
              { type: 'filter', path: 'enabled' },
            ],
          },
        });
      }
      // Index builds are asynchronous; queries before it is queryable return nothing.
      for (let i = 0; i < 60; i++) {
        const indexes = (await this.#skills.listSearchIndexes().toArray()) as Array<
          { name: string; queryable?: boolean }
        >;
        if (indexes.find((x) => x.name === VECTOR_INDEX)?.queryable === true) return true;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return false;
    } catch (err) {
      // A plain mongod has no search node and rejects the command; that is expected
      // deployment variation. Say so once, because silently falling back to an O(n)
      // scan on a cluster that *should* have supported it is the worse failure.
      process.stderr.write(
        `claude-mem-vec: $vectorSearch unavailable, scoring vectors in-process ` +
          `(${err instanceof Error ? err.message.slice(0, 80) : String(err)})\n`,
      );
      return false;
    }
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async upsertSkill(input: UpsertSkillInput): Promise<UpsertSkillResult> {
    const { name, description } = input.source.frontmatter;
    const project = input.scope === 'project' ? input.project : null;
    const checksum = skillChecksum(input.source);
    const now = new Date();

    const existing = await this.#skills.findOne({ name, scope: input.scope, project });

    if (existing && existing.checksum === checksum) {
      return {
        id: existing._id.toHexString(),
        name,
        version: existing.version,
        status: 'unchanged',
        shadowsGlobal: false,
      };
    }
    // S1: a skill body is instructions, so it is never replaced without review.
    if (existing && existing.body !== input.source.body && !input.force) {
      throw new SkillBodyChangedError(name);
    }

    const version = existing ? existing.version + 1 : 1;
    const files = input.source.files.map((f) => ({
      path: f.path,
      content: new Binary(f.content),
      encoding: f.encoding,
      bytes: f.content.byteLength,
    }));
    const history = [
      ...(existing?.versions ?? []),
      { version, body: input.source.body, checksum, created_at: now },
    ].slice(-LIMITS.retainedVersions);

    const doc: Omit<SkillDoc, '_id'> = {
      name,
      description,
      body: input.source.body,
      scope: input.scope,
      project,
      tags: [...input.tags],
      version,
      checksum,
      source: input.origin,
      source_type: input.sourceType,
      enabled: existing?.enabled ?? true,
      embedding: Binary.fromFloat32Array(input.vector),
      embedding_model: input.embeddingModel,
      files,
      versions: history,
      fetched_count: existing?.fetched_count ?? 0,
      last_fetched_at: existing?.last_fetched_at ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    const res = await this.#skills.findOneAndUpdate(
      { name, scope: input.scope, project },
      { $set: doc },
      { upsert: true, returnDocument: 'after' },
    );
    const id = res!._id;

    const shadowsGlobal =
      input.scope === 'project' && (await this.#skills.countDocuments({ name, scope: 'global' })) > 0;

    return {
      id: id.toHexString(),
      name,
      version,
      status: existing ? 'updated' : 'created',
      shadowsGlobal,
    };
  }

  /** Project-scoped skills shadow global ones of the same name. */
  async getSkill(name: string, project?: string | null): Promise<SkillRow | null> {
    const candidates = await this.#skills
      .find({ name, $or: [{ scope: 'global' }, { scope: 'project', project: project ?? null }] })
      .toArray();
    if (candidates.length === 0) return null;
    const preferred =
      candidates.find((c) => c.scope === 'project') ?? candidates.find((c) => c.scope === 'global');
    return preferred ? toRow(preferred) : null;
  }

  async getSkillById(id: SkillId): Promise<SkillRow | null> {
    if (!ObjectId.isValid(String(id))) return null;
    const doc = await this.#skills.findOne({ _id: new ObjectId(String(id)) });
    return doc ? toRow(doc) : null;
  }

  async listSkills(filter: ListFilter = {}): Promise<SkillRow[]> {
    const q: Record<string, unknown> = {};
    if (filter.scope) q['scope'] = filter.scope;
    if (filter.project) q['project'] = filter.project;
    const docs = await this.#skills.find(q).sort({ name: 1 }).toArray();
    return docs.map(toRow);
  }

  async removeSkill(id: SkillId): Promise<void> {
    await this.#skills.deleteOne({ _id: new ObjectId(String(id)) });
  }

  /**
   * Disabling is treated as a safety operation, so it does not return until the
   * change is visible to ranking.
   *
   * Atlas Search reflects updates asynchronously (~1s). Returning early would leave
   * a window in which a skill the user just disabled is still hinted — the exact
   * situation where "I turned that off" needs to be true immediately. SQLite has no
   * such window, and this keeps the two backends behaving the same way.
   */
  async setEnabled(id: SkillId, enabled: boolean): Promise<void> {
    await this.#skills.updateOne({ _id: new ObjectId(String(id)) }, { $set: { enabled } });
    await this.#awaitIndexState(id, enabled, 15_000);
  }

  async recordFetch(id: SkillId): Promise<void> {
    await this.#skills.updateOne(
      { _id: new ObjectId(String(id)) },
      { $inc: { fetched_count: 1 }, $set: { last_fetched_at: new Date() } },
    );
  }

  async skillFiles(id: SkillId): Promise<StoredFile[]> {
    const doc = await this.#skills.findOne({ _id: new ObjectId(String(id)) });
    return (doc?.files ?? [])
      .map((f) => ({
        path: f.path,
        content: Buffer.from(f.content.buffer),
        encoding: f.encoding,
        bytes: f.bytes,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async nearestSkillDistance(vector: Float32Array): Promise<number | null> {
    const [top] = await this.vectorSkillRank(vector, 1);
    return top?.distance ?? null;
  }

  async lexicalSkillRank(query: string, limit: number): Promise<ScoredId[]> {
    if (!query.trim()) return [];
    const docs = await this.#skills
      .find(
        { $text: { $search: query }, enabled: true },
        { projection: { score: { $meta: 'textScore' } } },
      )
      .sort({ score: { $meta: 'textScore' } })
      .limit(limit)
      .toArray();
    return docs.map((d) => ({
      id: d._id.toHexString(),
      score: (d as unknown as { score: number }).score,
      distance: null,
    }));
  }

  async vectorSkillRank(vector: Float32Array, limit: number): Promise<ScoredId[]> {
    return this.#native ? this.#nativeRank(vector, limit) : this.#bruteForceRank(vector, limit);
  }

  async #nativeRank(vector: Float32Array, limit: number): Promise<ScoredId[]> {
    const docs = await this.#skills
      .aggregate<{ _id: ObjectId; score: number }>([
        {
          $vectorSearch: {
            index: VECTOR_INDEX,
            path: 'embedding',
            queryVector: Array.from(vector),
            numCandidates: Math.max(limit * 10, 100),
            limit,
            filter: { enabled: true },
          },
        },
        { $project: { _id: 1, score: { $meta: 'vectorSearchScore' } } },
      ])
      .toArray();
    // Atlas reports cosine similarity mapped to [0,1]; convert back to the cosine
    // distance the rest of the codebase (and the calibrated gate) speaks in.
    return docs.map((d) => ({
      id: d._id.toHexString(),
      score: d.score,
      distance: 1 - (2 * d.score - 1),
    }));
  }

  async skillStats(): Promise<SkillStat[]> {
    const docs = await this.#skills
      .find({}, { projection: { name: 1, fetched_count: 1, last_fetched_at: 1 } })
      .sort({ fetched_count: -1, name: 1 })
      .toArray();
    return docs.map((d) => ({
      name: d.name,
      fetched: d.fetched_count,
      lastFetchedAt: d.last_fetched_at ? d.last_fetched_at.toISOString() : null,
    }));
  }

  async replaceVector(id: SkillId, vector: Float32Array, embeddingModel: string): Promise<void> {
    await this.#skills.updateOne(
      { _id: new ObjectId(String(id)) },
      { $set: { embedding: Binary.fromFloat32Array(vector), embedding_model: embeddingModel } },
    );
    await this.#db
      .collection<{ _id: string; value: string }>('meta')
      .updateOne({ _id: 'embedding_model' }, { $set: { value: embeddingModel } }, { upsert: true });
    // Atlas reindexes asynchronously; callers that read straight after must wait.
    await this.#awaitIndexState(id, true, 15_000);
  }

  /**
   * Polls until a document's presence in the vector index matches `present`.
   *
   * Atlas Search indexes asynchronously — roughly a second on Atlas Local — for
   * inserts and updates alike. Brute-force scoring reads the collection directly
   * and is already consistent, so it short-circuits.
   */
  async #awaitIndexState(id: SkillId, present: boolean, timeoutMs: number): Promise<boolean> {
    if (!this.#native) return true;
    const target = String(id);
    const doc = await this.#skills.findOne({ _id: new ObjectId(target) });
    if (!doc) return !present;

    const probe = doc.embedding.toFloat32Array();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hits = await this.#nativeRank(probe, 50);
      if (hits.some((h) => String(h.id) === target) === present) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  async waitForVectorConsistency(id: SkillId, timeoutMs = 15_000): Promise<boolean> {
    return this.#awaitIndexState(id, true, timeoutMs);
  }

  /** Plain mongod has no $vectorSearch, so vectors are scored in-process. */
  async #bruteForceRank(vector: Float32Array, limit: number): Promise<ScoredId[]> {
    const docs = await this.#skills
      .find({ enabled: true }, { projection: { _id: 1, embedding: 1 } })
      .toArray();

    const scored = docs.map((d) => {
      const stored = d.embedding.toFloat32Array();
      // Both sides are L2-normalised at write time, so cosine is a dot product.
      let sim = 0;
      for (let i = 0; i < stored.length; i++) sim += stored[i]! * vector[i]!;
      return { id: d._id.toHexString(), score: sim, distance: 1 - sim };
    });
    scored.sort((a, b) => a.distance - b.distance);
    return scored.slice(0, limit);
  }
}
