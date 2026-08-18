import type { Scope, SkillRow, SourceType } from '../skills/registry.ts';
import type { SkillSource } from '../skills/read.ts';

/**
 * The seam between the registry and its store.
 *
 * Extracted from the working SQLite implementation rather than designed up front,
 * so the shapes below are the ones the callers already needed.
 *
 * Note what is *not* here: a `search` that fuses arms. Measurement showed the two
 * arms are good at different jobs, so a backend exposes them separately and the
 * caller composes them — the vector arm gates, the lexical arm ranks
 * (docs/arm-roles.md). A single fused `search` would force every backend to
 * reimplement a policy that belongs above them.
 */
export interface StorageBackend {
  readonly kind: 'sqlite' | 'mongo';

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

  skillFiles(id: SkillId): Promise<StoredFile[]>;

  /** Cosine distance to the closest enabled skill, or null when the store is empty. */
  nearestSkillDistance(vector: Float32Array): Promise<number | null>;

  /** BM25 order over name/description/tags. Empty when the query shares no terms. */
  lexicalSkillRank(query: string, limit: number): Promise<ScoredId[]>;

  /** Ascending cosine distance. Used to rank when lexical finds nothing. */
  vectorSkillRank(vector: Float32Array, limit: number): Promise<ScoredId[]>;

  /** Fetch counts, most-used first — which skills actually earn their keep. */
  skillStats(): Promise<SkillStat[]>;

  /**
   * Replaces a skill's stored vector without touching its content. Used by
   * reindex after an embedding-model change, where the text is unchanged but
   * every vector is invalid.
   */
  replaceVector(id: SkillId, vector: Float32Array, embeddingModel: string): Promise<void>;

  /**
   * Blocks until a just-written skill is visible to vector ranking.
   *
   * SQLite's vec0 is immediately consistent and this is a no-op. Atlas Search
   * indexes asynchronously — measured at roughly one second — so a skill pushed a
   * moment ago is briefly unfindable. Callers that write then immediately read
   * (the CLI, the test suite) must go through this; a plain hint lookup need not.
   */
  waitForVectorConsistency(id: SkillId, timeoutMs?: number): Promise<boolean>;
}

/** SQLite uses integer rowids, MongoDB uses ObjectId strings. */
export type SkillId = number | string;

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
  readonly vector: Float32Array;
  readonly embeddingModel: string;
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
