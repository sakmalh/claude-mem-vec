import type { Db } from '../db/open.ts';
import { toFtsQuery } from '../safety/fts.ts';

/**
 * Reciprocal Rank Fusion constant. 60 is the value from the original Cormack et al.
 * paper and is deliberately shared with any future backend so scores stay comparable.
 */
const RRF_K = 60;

/** Candidates pulled from each arm before fusion. */
const ARM_LIMIT = 50;

/**
 * The skill vector arm searches chunks, several per skill, so it must over-fetch to
 * come back with ARM_LIMIT distinct skills. See skills/chunks.ts.
 */
export const VEC_ARM_LIMIT = ARM_LIMIT * 8;

export interface SearchHit {
  readonly id: number;
  readonly score: number;
  readonly vecRank: number | null;
  readonly lexRank: number | null;
  /** Cosine distance from the vector arm, when it matched. Relevance gating uses this. */
  readonly distance: number | null;
}

export interface SearchOptions {
  readonly project?: string | undefined;
  readonly limit?: number;
  /**
   * Relevance gate. When set, a hit must have a vector distance at or below this
   * value; lexical-only hits are dropped.
   *
   * Two reasons this has to be strict. KNN always returns k rows however far away
   * they are, so rank alone says nothing about relevance. And the lexical arm
   * matches almost every query, because common words appear in most descriptions —
   * measured at 5/5 hits for "what is 2 + 2". Letting a lexical hit bypass the gate
   * therefore reproduces exactly the false-positive-on-every-prompt failure.
   *
   * Leave unset for recall-oriented search, where a lexical-only win is desirable.
   */
  readonly maxDistance?: number;
}

const clampLimit = (n: number | undefined): number =>
  Math.min(Math.max(Math.trunc(n ?? 10), 1), 100);

/**
 * Observation search. The vector arm is partitioned by project; the lexical arm is
 * filtered after the fact because FTS5 has no partition concept.
 */
export function searchObservations(
  db: Db,
  queryText: string,
  queryVector: Float32Array | null | undefined,
  opts: SearchOptions = {},
): SearchHit[] {
  return fuse(db, {
    vecSql: `SELECT observation_id AS id, distance,
                    ROW_NUMBER() OVER (ORDER BY distance) AS rank
               FROM observations_vec
              WHERE embedding MATCH :qvec AND k = ${ARM_LIMIT}
                    ${opts.project ? 'AND project = :project' : ''}`,
    lexSql: `SELECT f.rowid AS id,
                    ROW_NUMBER() OVER (ORDER BY f.rank) AS rank
               FROM observations_fts f
               JOIN observations o ON o.id = f.rowid
              WHERE observations_fts MATCH :qtext
                    ${opts.project ? 'AND o.project = :project' : ''}
              LIMIT ${ARM_LIMIT}`,
    table: 'observations',
    queryText,
    queryVector,
    opts,
  });
}

/** Skill search. Disabled skills are excluded from ranking but stay fetchable by name. */
export function searchSkills(
  db: Db,
  queryText: string,
  queryVector: Float32Array | null | undefined,
  opts: SearchOptions = {},
): SearchHit[] {
  return fuse(db, {
    // A skill is scored by its closest chunk, not by an average: the whole point of
    // indexing sentences separately is that one matching trigger should count for as
    // much as if the description said nothing else.
    // MATERIALIZED is load-bearing: without it SQLite folds the aggregate into the
    // vec0 scan, and vec0 rejects any KNN query carrying more than a bare
    // `ORDER BY distance`.
    vecSql: `WITH knn AS MATERIALIZED (
               SELECT v.skill_id AS id, v.distance AS distance
                 FROM skills_vec v
                WHERE v.embedding MATCH :qvec AND k = ${VEC_ARM_LIMIT})
             SELECT id, min(distance) AS distance,
                    ROW_NUMBER() OVER (ORDER BY min(distance)) AS rank
               FROM knn GROUP BY id`,
    lexSql: `SELECT f.rowid AS id,
                    ROW_NUMBER() OVER (ORDER BY f.rank) AS rank
               FROM skills_fts f
              WHERE skills_fts MATCH :qtext
              LIMIT ${ARM_LIMIT}`,
    table: 'skills',
    extraFilter: 's.enabled = 1',
    queryText,
    queryVector,
    opts,
  });
}

/** The subset of node:sqlite's input union this module actually binds. */
type SqlParam = string | number | bigint | Float32Array;

interface FuseSpec {
  readonly vecSql: string;
  readonly lexSql: string;
  readonly table: string;
  readonly extraFilter?: string;
  readonly queryText: string;
  readonly queryVector: Float32Array | null | undefined;
  readonly opts: SearchOptions;
}

function fuse(db: Db, spec: FuseSpec): SearchHit[] {
  const { opts } = spec;
  const limit = clampLimit(opts.limit);
  const ftsQuery = toFtsQuery(spec.queryText);
  const hasVec = spec.queryVector != null;
  const hasLex = ftsQuery.length > 0;

  // Degrade rather than fail: a cold embedding model leaves lexical search working,
  // and a query of pure punctuation leaves the vector arm working.
  if (!hasVec && !hasLex) return [];

  const params: Record<string, SqlParam> = {};
  if (opts.project !== undefined) params['project'] = opts.project;
  if (hasVec) params['qvec'] = spec.queryVector;
  if (hasLex) params['qtext'] = ftsQuery;

  const ctes: string[] = [];
  if (hasVec) ctes.push(`vec AS (${spec.vecSql})`);
  if (hasLex) ctes.push(`lex AS (${spec.lexSql})`);

  const sql = `
    WITH ${ctes.join(', ')}
    SELECT s.id AS id,
           ${hasVec ? 'vec.rank' : 'NULL'} AS vec_rank,
           ${hasLex ? 'lex.rank' : 'NULL'} AS lex_rank,
           ${hasVec ? 'vec.distance' : 'NULL'} AS distance,
           ${hasVec ? `COALESCE(1.0/(${RRF_K}+vec.rank),0)` : '0'} +
           ${hasLex ? `COALESCE(1.0/(${RRF_K}+lex.rank),0)` : '0'} AS score
      FROM ${spec.table} s
      ${hasVec ? 'LEFT JOIN vec ON vec.id = s.id' : ''}
      ${hasLex ? 'LEFT JOIN lex ON lex.id = s.id' : ''}
     WHERE (${[hasVec ? 'vec.id IS NOT NULL' : null, hasLex ? 'lex.id IS NOT NULL' : null]
       .filter(Boolean)
       .join(' OR ')})
       ${spec.extraFilter ? `AND ${spec.extraFilter}` : ''}
     ORDER BY score DESC, s.id ASC
     LIMIT ${limit}`;

  const rows = db.prepare(sql).all(params) as Array<{
    id: number;
    vec_rank: number | null;
    lex_rank: number | null;
    distance: number | null;
    score: number;
  }>;

  const withinGate = (r: { distance: number | null }): boolean =>
    opts.maxDistance === undefined || (r.distance !== null && r.distance <= opts.maxDistance);

  return rows
    .filter(withinGate)
    .map((r) => ({
      id: Number(r.id),
      score: r.score,
      vecRank: r.vec_rank === null ? null : Number(r.vec_rank),
      lexRank: r.lex_rank === null ? null : Number(r.lex_rank),
      distance: r.distance,
    }));
}
