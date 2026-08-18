import { pipeline } from '@huggingface/transformers';
import { DatabaseSync } from 'node:sqlite';
import { toFtsQuery } from '../src/safety/fts.ts';

const db = new DatabaseSync(process.env.CMV_EVAL_DB, { readOnly: true });
const rows = db.prepare('SELECT id, title, embedding_text FROM observations').all();
const byId = new Map(rows.map((r) => [Number(r.id), r]));

const CASES = [
  ['crash loading documents', /CRASH Loading|FieldDoesNotExist/i],
  ['version mismatch between services', /Version Mismatch|Pins Diverged/i],
  ['schema drift', /MongoInterviewApplicant|MongoUserAssessment|job_opening_id|FieldDoesNotExist|Incompatible/i],
  ['why did saving break', /\.save\(\)|Document Save|save calls/i],
];

const ex = await pipeline('feature-extraction', 'Xenova/gte-small');
const embed = async (texts) =>
  (await ex(texts, { pooling: 'mean', normalize: true })).tolist().map((v) => Float32Array.from(v));

// Index the corpus once.
const vecs = new Map();
for (let i = 0; i < rows.length; i += 64) {
  const chunk = rows.slice(i, i + 64);
  const out = await embed(chunk.map((r) => r.embedding_text || r.title));
  chunk.forEach((r, k) => vecs.set(Number(r.id), out[k]));
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

const ARM = 50;

function lexArm(query) {
  const q = toFtsQuery(query);
  if (!q) return [];
  return db
    .prepare(`SELECT rowid AS id, rank FROM observations_fts WHERE observations_fts MATCH ? ORDER BY rank LIMIT ?`)
    .all(q, ARM)
    .map((r, i) => ({ id: Number(r.id), rank: i + 1, bm25: -Number(r.rank) }));
}

function vecArm(qv) {
  const scored = [];
  for (const [id, v] of vecs) scored.push({ id, sim: dot(qv, v) });
  scored.sort((a, b) => b.sim - a.sim);
  return scored.slice(0, ARM).map((r, i) => ({ ...r, rank: i + 1, distance: 1 - r.sim }));
}

const STRATEGIES = {
  'lexical only (baseline)': (lex) => lex.map((l) => ({ id: l.id, s: 1 / (60 + l.rank) })),

  'RRF k=60 (current)': (lex, vec) => combine(lex, vec, (l, v) =>
    (l ? 1 / (60 + l.rank) : 0) + (v ? 1 / (60 + v.rank) : 0)),

  'RRF k=10': (lex, vec) => combine(lex, vec, (l, v) =>
    (l ? 1 / (10 + l.rank) : 0) + (v ? 1 / (10 + v.rank) : 0)),

  // Vector contribution scaled by how close the hit actually is, so a confident
  // vector arm can outweigh lexical noise and a vague one cannot.
  'RRF k=60, vec weighted by (1-dist)': (lex, vec) => combine(lex, vec, (l, v) =>
    (l ? 1 / (60 + l.rank) : 0) + (v ? Math.max(0, 1 - v.distance) * (1 / (60 + v.rank)) : 0)),

  'RRF k=10, vec weighted by (1-dist)': (lex, vec) => combine(lex, vec, (l, v) =>
    (l ? 1 / (10 + l.rank) : 0) + (v ? Math.max(0, 1 - v.distance) * (1 / (10 + v.rank)) : 0)),

  // Absolute-score fusion: no rank at all. Vector uses similarity directly;
  // lexical uses BM25 scaled against the best BM25 seen for this query.
  'score fusion (sim + norm BM25)': (lex, vec) => {
    const top = Math.max(...lex.map((l) => l.bm25), 1e-9);
    return combine(lex, vec, (l, v) =>
      (l ? 0.5 * (l.bm25 / top) : 0) + (v ? 0.5 * Math.max(0, v.sim) : 0));
  },
};

function combine(lex, vec, score) {
  const L = new Map(lex.map((l) => [l.id, l]));
  const V = new Map(vec.map((v) => [v.id, v]));
  const out = [];
  for (const id of new Set([...L.keys(), ...V.keys()])) {
    out.push({ id, s: score(L.get(id), V.get(id)) });
  }
  return out;
}

const results = {};
for (const name of Object.keys(STRATEGIES)) results[name] = [];

for (const [query, truth] of CASES) {
  const [qv] = await embed([query]);
  const lex = lexArm(query);
  const vec = vecArm(qv);

  for (const [name, fn] of Object.entries(STRATEGIES)) {
    const ranked = fn(lex, vec).sort((a, b) => b.s - a.s).slice(0, 5);
    const found = ranked.some((r) => truth.test(byId.get(r.id)?.title ?? ''));
    results[name].push(found);
  }
}

console.log('\nTruth in top-5?  (C=crash, V=version, S=schema drift, W=why saving broke)\n');
console.log('  strategy'.padEnd(42), 'C  V  S  W   total');
for (const [name, hits] of Object.entries(results)) {
  const marks = hits.map((h) => (h ? 'Y' : '.')).join('  ');
  console.log(`  ${name.padEnd(40)} ${marks}    ${hits.filter(Boolean).length}/4`);
}
