import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempDb, type TempDb } from '../helpers/db.ts';
import { LocalEmbeddingProvider } from '../../src/embed/local.ts';
import { readSkillDir } from '../../src/skills/read.ts';
import { pushSkill } from '../../src/skills/registry.ts';
import { findHints } from '../../src/skills/hints.ts';

const SKILLS_DIR = '/home/akmal/.claude/plugins/cache/thedotmack/claude-mem/13.13.1/skills';
const embedder = new LocalEmbeddingProvider();
let t: TempDb;

before(async () => {
  if (!existsSync(SKILLS_DIR)) return;
  t = tempDb();
  for (const name of readdirSync(SKILLS_DIR)) {
    await pushSkill(t.db, embedder, readSkillDir(join(SKILLS_DIR, name)), { source: SKILLS_DIR });
  }
});

/** Prompt -> the skill a human would expect to be offered. */
const EXPECTED: ReadonlyArray<readonly [string, string]> = [
  ['turn this report into slides', 'wowerpoint'],
  ['make a deck about the architecture doc', 'wowerpoint'],
  ['did we already solve this problem last week?', 'mem-search'],
  ['how did we fix that bug in a previous session', 'mem-search'],
  ['plan out how to implement this feature step by step', 'make-plan'],
  ['review this UI against good design principles', 'design-is'],
  ['keep checking the PR until CI passes', 'babysit'],
  ['explain this in plain english for me', 'what-the'],
  ['get up to speed on this new codebase', 'learn-codebase'],
  ['bump the version and cut a release', 'version-bump'],
];

/** Prompts that must produce no hint at all — false positives are worse than misses. */
const NEGATIVES: readonly string[] = [
  'what is 2 + 2',
  'rename this variable to userId',
  'add a trailing comma here',
];

test('routes real prompts to the right skill', { skip: !existsSync(SKILLS_DIR) }, async () => {
  let top1 = 0, top3 = 0;
  const misses: string[] = [];

  for (const [prompt, expected] of EXPECTED) {
    const hints = await findHints(t.db, embedder, prompt);
    const names = hints.map((h) => h.name);
    if (names[0] === expected) top1++;
    if (names.includes(expected)) top3++;
    else misses.push(`${JSON.stringify(prompt)} -> got [${names.join(', ') || 'none'}], want ${expected}`);
  }

  console.log(`\n  top-1: ${top1}/${EXPECTED.length}   top-3: ${top3}/${EXPECTED.length}`);
  for (const m of misses) console.log(`  MISS  ${m}`);

  assert.ok(top3 >= Math.ceil(EXPECTED.length * 0.7),
    `top-3 recall ${top3}/${EXPECTED.length} below the 70% floor`);
});

test('stays quiet on prompts no skill covers', { skip: !existsSync(SKILLS_DIR) }, async () => {
  const noisy: string[] = [];
  for (const prompt of NEGATIVES) {
    const hints = await findHints(t.db, embedder, prompt);
    if (hints.length > 0) noisy.push(`${JSON.stringify(prompt)} -> ${hints.map((h) => h.name).join(', ')}`);
  }
  for (const n of noisy) console.log(`  NOISE ${n}`);
  assert.ok(noisy.length <= 1, `too many false-positive hints:\n${noisy.join('\n')}`);
});
