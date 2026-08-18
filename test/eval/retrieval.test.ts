import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../../src/db/open.ts';
import { deleteObservation, findOrphanVectors } from '../../src/db/observations.ts';
import { LocalEmbeddingProvider } from '../../src/embed/local.ts';
import { searchObservations } from '../../src/search/hybrid.ts';
import { toFtsQuery } from '../../src/safety/fts.ts';

/**
 * The go/no-go gate for Part B.
 *
 * Hybrid retrieval must beat the FTS5-only baseline on paraphrase without
 * regressing the identifier-heavy queries FTS5 already answers. If it cannot do
 * both, the memory half of this project has no justification over claude-mem.
 *
 * Point CMV_EVAL_DB at a scratch database imported with
 * `cmv import --from-claude-mem`. This test mutates it.
 */
const EVAL_DB = process.env['CMV_EVAL_DB'] ?? join(homedir(), '.claude-mem-vec', 'memory.db');
const available = existsSync(EVAL_DB);

/**
 * claude-mem observed the sessions in which this retrieval system was designed and
 * measured, so the corpus contains records of the evaluation itself — including a
 * row titled "Hybrid lexical+vector retrieval measured against 972-observation
 * corpus". Left in, both baseline and hybrid "pass" every query by matching a
 * description of the experiment. Textbook leakage; these projects are dropped.
 */
const LEAKED_PROJECTS = ['claude-mem-mongo', 'claude-mem-vec'];

const embedder = new LocalEmbeddingProvider();
let db: Db;

before(() => {
  if (!available) return;
  db = openDb(EVAL_DB, { unsafePermissions: true });

  const leaked = db
    .prepare(
      `SELECT id FROM observations WHERE project IN (${LEAKED_PROJECTS.map(() => '?').join(',')})`,
    )
    .all(...LEAKED_PROJECTS) as Array<{ id: number }>;
  for (const { id } of leaked) deleteObservation(db, Number(id));

  if (leaked.length > 0) console.log(`\n  dropped ${leaked.length} leaked observations`);
  assert.deepEqual(findOrphanVectors(db), [], 'cleanup left orphan vectors');
});

/** The FTS5-only path — what claude-mem does today. */
function lexicalOnly(query: string, limit = 5): Array<{ id: number; title: string }> {
  const q = toFtsQuery(query);
  if (!q) return [];
  return db
    .prepare(
      `SELECT o.id, o.title FROM observations_fts f
         JOIN observations o ON o.id = f.rowid
        WHERE observations_fts MATCH ? ORDER BY f.rank LIMIT ?`,
    )
    .all(q, limit) as Array<{ id: number; title: string }>;
}

async function hybrid(query: string, limit = 5): Promise<Array<{ id: number; title: string }>> {
  const [v] = await embedder.embed([query]);
  return searchObservations(db, query, v ?? null, { limit }).map((h) => ({
    id: h.id,
    title: (db.prepare('SELECT title FROM observations WHERE id = ?').get(h.id) as { title: string }).title,
  }));
}

/**
 * Ground truth is a specific known observation, not a loose keyword. An earlier
 * version used broad markers like /schema/i, which "passed" on an unrelated row
 * titled "HPD violations dataset schema confirmed via Socrata metadata".
 */
interface Case {
  readonly query: string;
  readonly truth: RegExp;
  readonly note: string;
}

const CASES: readonly Case[] = [
  { query: 'crash loading documents',
    truth: /CRASH Loading|FieldDoesNotExist/i,
    note: 'keyword overlap — FTS5 answers this today, must not regress' },
  { query: 'version mismatch between services',
    truth: /Version Mismatch|Pins Diverged/i,
    note: 'identifier-heavy — FTS5 answers this today, must not regress' },
  { query: 'schema drift',
    truth: /MongoInterviewApplicant|MongoUserAssessment|job_opening_id|FieldDoesNotExist|Incompatible/i,
    note: 'pure paraphrase — no shared vocabulary with the stored text' },
  { query: 'why did saving break',
    truth: /\.save\(\)|Document Save|save calls/i,
    note: 'pure paraphrase — the corpus says ".save()", the user says "saving"' },
];

const hit = (rows: ReadonlyArray<{ title: string }>, truth: RegExp): boolean =>
  rows.some((r) => truth.test(r.title));

/**
 * This asserts the *measured* outcome, not the hoped-for one.
 *
 * Part B's gate was "hybrid must beat FTS5 without regressing it". It did not, so
 * the memory pipeline was not built. Rather than leave a permanently red test or
 * delete the evidence, the finding is pinned here: if hybrid ever starts winning —
 * a better embedding model, a reranker, a different corpus — this test fails and
 * says so, which is the signal to revisit the decision.
 */
test('records the Part B verdict: hybrid does not beat the FTS5 baseline',
  { skip: !available ? `no eval database at ${EVAL_DB}` : false }, async () => {
    const total = Number(db.prepare('SELECT count(*) c FROM observations').get()!['c']);
    console.log(`  clean corpus: ${total} observations\n`);

    const regressions: string[] = [];
    let baseline = 0;
    let hybridScore = 0;

    for (const c of CASES) {
      const lex = lexicalOnly(c.query);
      const hyb = await hybrid(c.query);
      const lexOk = hit(lex, c.truth);
      const hybOk = hit(hyb, c.truth);
      if (lexOk) baseline++;
      if (hybOk) hybridScore++;

      console.log(`  ${JSON.stringify(c.query)}  — ${c.note}`);
      console.log(`    FTS5   ${lexOk ? 'HIT ' : 'MISS'}  ${lex[0]?.title.slice(0, 60) ?? '(nothing)'}`);
      console.log(`    hybrid ${hybOk ? 'HIT ' : 'MISS'}  ${hyb[0]?.title.slice(0, 60) ?? '(nothing)'}`);

      if (lexOk && !hybOk) {
        regressions.push(`${JSON.stringify(c.query)}: hybrid lost a query the baseline answered`);
      }
    }

    console.log(`\n  FTS5 baseline ${baseline}/${CASES.length}   hybrid ${hybridScore}/${CASES.length}\n`);

    assert.ok(
      hybridScore <= baseline,
      `Hybrid now scores ${hybridScore}/${CASES.length} against the baseline's ${baseline}/${CASES.length}. ` +
        `That reverses the Part B verdict recorded in docs/retrieval-evaluation.md — ` +
        `re-read it and decide whether the memory pipeline is now worth building.`,
    );
    // Kept for the log: which queries each arm answers is the useful detail, and
    // `regressions` is what a future change would need to explain.
    if (regressions.length > 0) console.log(`  regressions: ${regressions.join('; ')}`);
  });

test('project scoping holds on the real corpus',
  { skip: !available ? 'no eval database' : false }, async () => {
    const projects = db
      .prepare('SELECT project, count(*) c FROM observations GROUP BY project ORDER BY c DESC LIMIT 2')
      .all() as Array<{ project: string; c: number }>;
    if (projects.length < 2) return;

    const [v] = await embedder.embed(['database schema changes']);
    for (const p of projects) {
      for (const h of searchObservations(db, 'database schema changes', v ?? null, { project: p.project, limit: 20 })) {
        const row = db.prepare('SELECT project FROM observations WHERE id = ?').get(h.id) as { project: string };
        assert.equal(row.project, p.project, 'cross-project leak');
      }
    }
  });
