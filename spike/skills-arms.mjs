/**
 * Does the vector arm actually earn its place in skill routing?
 *
 * Part B's gate showed fusion losing to lexical-only on observations. The same
 * scepticism has to be applied to Part A rather than assuming it transfers.
 */
import { pipeline } from '@huggingface/transformers';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFrontmatter } from '../src/skills/frontmatter.ts';
import { toFtsQuery } from '../src/safety/fts.ts';
import { DatabaseSync } from 'node:sqlite';

import { homedir } from 'node:os';

/**
 * Any directory of skill directories works. Defaults to claude-mem's bundled
 * skills when installed, since that is a convenient real-world set; override with
 * CMV_SKILLS_DIR to point at your own.
 */
const DIR = process.env.CMV_SKILLS_DIR
  ?? join(homedir(), '.claude/plugins/cache/thedotmack/claude-mem/13.13.1/skills');
const skills = readdirSync(DIR).map((n) => {
  const fm = parseFrontmatter(readFileSync(join(DIR, n, 'SKILL.md'), 'utf8'));
  return { name: fm.name, description: fm.description, text: `${fm.name}\n${fm.description}` };
});

// In-memory FTS index over the same field the vector arm sees.
const db = new DatabaseSync(':memory:');
db.exec(`CREATE VIRTUAL TABLE s USING fts5(name, description)`);
const ins = db.prepare('INSERT INTO s(rowid, name, description) VALUES (?,?,?)');
skills.forEach((s, i) => ins.run(i + 1, s.name, s.description));

const CASES = [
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
const NEG = ['what is 2 + 2', 'rename this variable to userId', 'add a trailing comma here'];

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

function lexRank(query) {
  const q = toFtsQuery(query);
  if (!q) return [];
  return db.prepare('SELECT rowid FROM s WHERE s MATCH ? ORDER BY rank').all(q)
    .map((r) => skills[Number(r.rowid) - 1].name);
}

for (const [label, model] of [['all-MiniLM-L6-v2', 'Xenova/all-MiniLM-L6-v2'], ['gte-small', 'Xenova/gte-small']]) {
  const ex = await pipeline('feature-extraction', model);
  const embed = async (t) => (await ex(t, { pooling: 'mean', normalize: true })).tolist().map((v) => Float32Array.from(v));
  const svecs = await embed(skills.map((s) => s.text));

  const score = async (query) => {
    const [qv] = await embed([query]);
    const vec = skills.map((s, i) => ({ name: s.name, sim: dot(qv, svecs[i]) }))
      .sort((a, b) => b.sim - a.sim);
    const lex = lexRank(query);
    const lexPos = new Map(lex.map((n, i) => [n, i + 1]));
    const vecPos = new Map(vec.map((v, i) => [v.name, i + 1]));
    const rrf = skills.map((s) => ({
      name: s.name,
      s: (lexPos.has(s.name) ? 1 / (60 + lexPos.get(s.name)) : 0)
       + (vecPos.has(s.name) ? 1 / (60 + vecPos.get(s.name)) : 0),
    })).sort((a, b) => b.s - a.s);
    return { lex, vec: vec.map((v) => v.name), hybrid: rrf.map((r) => r.name), bestDist: 1 - vec[0].sim };
  };

  const arms = { lexical: [0, 0], vector: [0, 0], hybrid: [0, 0], 'lex+gate': [0, 0] };
  for (const [q, want] of CASES) {
    const r = await score(q);
    // Rank lexically, but only emit anything if the vector arm says something is
    // genuinely close. Two different jobs, two different arms.
    const gated = r.bestDist <= 0.78 ? r.lex : [];
    for (const [arm, list] of Object.entries({ lexical: r.lex, vector: r.vec, hybrid: r.hybrid, 'lex+gate': gated })) {
      if (list[0] === want) arms[arm][0]++;
      if (list.slice(0, 3).includes(want)) arms[arm][1]++;
    }
  }

  // Can each arm stay silent on unrelated prompts? Vector uses an absolute
  // distance gate; lexical has no comparable notion of "no good match".
  let lexNoise = 0, vecNoise = 0, gateNoise = 0;
  const negDists = [];
  for (const q of NEG) {
    const r = await score(q);
    negDists.push(r.bestDist.toFixed(3));
    if (r.lex.length > 0) lexNoise++;
    if (r.bestDist <= 0.78) vecNoise++;
    if (r.bestDist <= 0.78 && r.lex.length > 0) gateNoise++;
  }

  console.log(`\n=== ${label} ===`);
  for (const [arm, [t1, t3]] of Object.entries(arms)) {
    console.log(`  ${arm.padEnd(8)} top-1 ${t1}/${CASES.length}   top-3 ${t3}/${CASES.length}`);
  }
  console.log(`  false positives: lexical ${lexNoise}/${NEG.length}  vector-gate ${vecNoise}/${NEG.length}  lex+gate ${gateNoise}/${NEG.length}`);
  console.log(`  unrelated-prompt distances: ${negDists.join(', ')}  (gate is 0.78)`);
}
