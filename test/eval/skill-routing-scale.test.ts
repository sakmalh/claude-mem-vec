import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SqliteBackend } from '../../src/storage/sqlite-backend.ts';
import { tempDb, type TempDb } from '../helpers/db.ts';
import { LocalEmbeddingProvider } from '../../src/embed/local.ts';
import { readSkillDir } from '../../src/skills/read.ts';
import { pushSkill } from '../../src/skills/registry.ts';
import { findHints } from '../../src/skills/hints.ts';

/**
 * The routing eval at registry scale.
 *
 * skill-routing.test.ts measures 19 skills, which is the size the arm split was
 * originally calibrated at. Ranking behaves differently once the registry holds
 * a hundred-plus skills drawn from unrelated authors — descriptions start
 * competing on incidental vocabulary — so the same question is asked again here.
 *
 * Corpus: a tree of cloned skill repositories (see docs/arm-roles.md). Skips
 * when it is absent, because it is not something a checkout can vendor.
 */
const CORPUS_ROOT = process.env['CMV_EVAL_CORPUS'] ?? join(homedir(), '.claude/cmv-sources');

/**
 * Named explicitly rather than globbed. The sources directory also holds a 6,400-skill
 * community catalogue, and sweeping it in silently changes what this eval measures —
 * which is a fixed, reproducible corpus, not whatever happens to be cloned locally.
 */
const CORPUS_REPOS = [
  'anthropics-skills',
  'obra-superpowers',
  'addyosmani-agent-skills',
  'mattpocock-skills',
  'kepano-obsidian-skills',
];
const haveCorpus = (): boolean =>
  existsSync(CORPUS_ROOT) && CORPUS_REPOS.some((r) => existsSync(join(CORPUS_ROOT, r)));
const embedder = new LocalEmbeddingProvider();
let t: TempDb;
let corpusSize = 0;

/** Every directory holding a SKILL.md, at any depth. */
function skillDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const abs = join(dir, e.name);
      if (!e.isDirectory()) continue;
      if (existsSync(join(abs, 'SKILL.md')) && statSync(join(abs, 'SKILL.md')).isFile()) out.push(abs);
      walk(abs);
    }
  };
  walk(root);
  return out;
}

before(async () => {
  if (!haveCorpus()) return;
  t = tempDb();
  const roots = CORPUS_REPOS.map((r) => join(CORPUS_ROOT, r)).filter((p) => existsSync(p));
  for (const dir of roots.flatMap(skillDirs)) {
    try {
      await pushSkill(t.db, embedder, readSkillDir(dir), { source: CORPUS_ROOT, force: true });
      corpusSize++;
    } catch {
      // A name collision between two repos is expected and is not what is measured here.
    }
  }
});

/**
 * Prompt -> the skills a human would accept as the right answer. Several are sets
 * because the corpus genuinely contains near-synonyms from different authors, and
 * penalising the ranker for picking one over the other measures nothing.
 */
const EXPECTED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['turn this scattered idea into fresh angles', ['idea-refine', 'brainstorming']],
  ['this bug only reproduces in production', ['systematic-debugging', 'diagnosing-bugs', 'debugging-and-error-recovery']],
  ['build a powerpoint deck from these notes', ['pptx']],
  ['extract the tables out of this pdf', ['pdf']],
  ['generate abstract generative art for the hero section', ['algorithmic-art']],
  ['set up a new mcp server from scratch', ['mcp-builder']],
  ['my git history is a mess before this merge', ['resolving-merge-conflicts', 'git-workflow-and-versioning']],
  ['write tests first then the implementation', ['tdd', 'test-driven-development']],
  ['add tracing so I can see what is slow in prod', ['observability-and-instrumentation']],
  ['break this epic into tickets', ['to-tickets', 'planning-and-task-breakdown']],
  ['run the app in a browser and check it works', ['webapp-testing', 'browser-testing-with-devtools']],
  ['write a new skill for my plugin', ['skill-creator', 'writing-skills']],
  ['pick a typeface and colour system for this ui', ['frontend-design', 'theme-factory', 'brand-guidelines']],
];

const NEGATIVES: readonly string[] = ['what is 2 + 2', 'add a trailing comma here'];

test('ranking holds up at registry scale', { skip: !haveCorpus() }, async () => {
  let top1 = 0, top3 = 0;
  const misses: string[] = [];

  for (const [prompt, want] of EXPECTED) {
    const hints = await findHints(new SqliteBackend(t.db), embedder, prompt);
    const names = hints.map((h) => h.name);
    if (names[0] !== undefined && want.includes(names[0])) top1++;
    if (names.some((n) => want.includes(n))) top3++;
    else misses.push(`${JSON.stringify(prompt)} -> got [${names.join(', ') || 'none'}], want ${want.join(' | ')}`);
  }

  console.log(`\n  corpus ${corpusSize} skills   top-1: ${top1}/${EXPECTED.length}   top-3: ${top3}/${EXPECTED.length}`);
  for (const m of misses) console.log(`  MISS  ${m}`);

  // Floors from the RRF measurement recorded in docs/arm-roles.md, one point of
  // slack each. BM25-only ranking scores below both at this size.
  assert.ok(top3 >= 9, `top-3 recall ${top3}/${EXPECTED.length} regressed (floor 9)`);
  assert.ok(top1 >= 7, `top-1 accuracy ${top1}/${EXPECTED.length} regressed (floor 7)`);
});

test('scale does not make the gate chatty', { skip: !haveCorpus() }, async () => {
  const noisy: string[] = [];
  for (const prompt of NEGATIVES) {
    const hints = await findHints(new SqliteBackend(t.db), embedder, prompt);
    if (hints.length > 0) noisy.push(`${JSON.stringify(prompt)} -> ${hints.map((h) => h.name).join(', ')}`);
  }
  assert.equal(noisy.length, 0, `false-positive hints:\n${noisy.join('\n')}`);
});
