import type { Scope, SkillRow, SourceType } from '../skills/registry.ts';
import type { EmbeddingProvider } from '../embed/index.ts';
import type { SkillSource } from '../skills/read.ts';

/**
 * The seam between the registry and its store.
 *
 * One implementation, deliberately. It survives as an interface because it keeps
 * every SQL statement inside src/db and src/storage, and lets findHints and the
 * duplicate check be tested against a contract rather than a schema. A second
 * backend (MongoDB) was built against it and then removed — SQLite does the job
 * with no server, so the second store was cost without benefit.
 *
 * Note what is *not* here: a `search` that fuses the two arms. Measurement showed
 * each arm is good at a different job, so the store exposes them separately and
 * the caller composes them — the vector arm gates, the lexical arm ranks
 * (docs/arm-roles.md).
 */
export interface StorageBackend {
  readonly kind: 'sqlite';

  /** True when the store can rank vectors itself; false means brute force in-process. */
  readonly nativeVectorSearch: boolean;

  init(embeddingModel: string): Promise<void>;
  close(): Promise<void>;

  upsertSkill(input: UpsertSkillInput): Promise<UpsertSkillResult>;
  getSkill(name: string, project?: string | null): Promise<SkillRow | null>;
  getSkillById(id: SkillId): Promise<SkillRow | null>;
  listSkills(filter?: ListFilter): Promise<SkillRow[]>;
  removeSkill(id: SkillId): Promise<void>;
  setEnabled(id: SkillId, enabled: boolean): Promise<void>;
  recordFetch(id: SkillId): Promise<void>;

  /** Small write-once key/value store beside the skills: markers, not configuration. */
  getMeta(key: string): Promise<string | null>;
  setMetaIfAbsent(key: string, value: string): Promise<void>;

  skillFiles(id: SkillId): Promise<StoredFile[]>;

  /** How many skills the gate is choosing between. Sets the scale-aware threshold. */
  enabledSkillCount(): Promise<number>;

  /** Cosine distance to the closest enabled skill, or null when the store is empty. */
  nearestSkillDistance(vector: Float32Array): Promise<number | null>;

  /** BM25 order over name/description/tags. Empty when the query shares no terms. */
  lexicalSkillRank(query: string, limit: number): Promise<ScoredId[]>;

  /** Ascending cosine distance. Used to rank when lexical finds nothing. */
  vectorSkillRank(vector: Float32Array, limit: number): Promise<ScoredId[]>;

  /**
   * Reciprocal-rank fusion of both arms. Ranks better than either arm alone once
   * the registry outgrows a couple of dozen skills (docs/arm-roles.md).
   */
  fusedSkillRank(query: string, vector: Float32Array, limit: number): Promise<ScoredId[]>;

  /** Fetch counts, most-used first — which skills actually earn their keep. */
  skillStats(): Promise<SkillStat[]>;

  /**
   * Replaces every vector a skill is indexed by, without touching its content. Used
   * by reindex after an embedding-model change, where the text is unchanged but every
   * vector is invalid. A skill has one vector per chunk — see skills/chunks.ts.
   */
  replaceVectors(id: SkillId, vectors: readonly Float32Array[], embeddingModel: string): Promise<void>;
}

/** SQLite rowid. Kept as a named type so callers do not assume a numeric shape. */
export type SkillId = number;

export interface ScoredId {
  readonly id: SkillId;
  readonly score: number;
  readonly distance: number | null;
}

export interface SkillStat {
  readonly name: string;
  readonly fetched: number;
  readonly lastFetchedAt: string | null;
}

export interface StoredFile {
  readonly path: string;
  readonly content: Buffer;
  readonly encoding: 'utf8' | 'base64';
  readonly bytes: number;
}

export interface ListFilter {
  readonly scope?: Scope;
  readonly project?: string;
}

export interface UpsertSkillInput {
  readonly source: SkillSource;
  /**
   * The provider itself rather than a precomputed vector: a skill is indexed by
   * several chunks whose count depends on its description, so the caller cannot know
   * how many vectors to hand over. See skills/chunks.ts.
   */
  readonly embedder: EmbeddingProvider;
  readonly scope: Scope;
  readonly project: string | null;
  readonly tags: readonly string[];
  readonly origin: string | null;
  readonly sourceType: SourceType;
  readonly force: boolean;
}

export interface UpsertSkillResult {
  readonly id: SkillId;
  readonly name: string;
  readonly version: number;
  readonly status: 'created' | 'updated' | 'unchanged';
  readonly shadowsGlobal: boolean;
}
