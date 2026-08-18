import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tempDb } from '../test/helpers/db.ts';
import { LocalEmbeddingProvider } from '../src/embed/local.ts';
import { readSkillDir } from '../src/skills/read.ts';
import { pushSkill } from '../src/skills/registry.ts';
import { searchSkills } from '../src/search/hybrid.ts';

import { homedir } from 'node:os';

/**
 * Any directory of skill directories works. Defaults to claude-mem's bundled
 * skills when installed, since that is a convenient real-world set; override with
 * CMV_SKILLS_DIR to point at your own.
 */
const DIR = process.env.CMV_SKILLS_DIR
  ?? join(homedir(), '.claude/plugins/cache/thedotmack/claude-mem/13.13.1/skills');
const embedder = new LocalEmbeddingProvider();
const t = tempDb();
for (const n of readdirSync(DIR)) await pushSkill(t.db, embedder, readSkillDir(join(DIR, n)), {});

const POS = ['turn this report into slides', 'did we already solve this last week?',
             'plan out how to implement this feature', 'keep checking the PR until CI passes',
             'review this UI against good design principles'];
const NEG = ['what is 2 + 2', 'rename this variable to userId', 'add a trailing comma here',
             'is the sky blue', 'print hello world'];

async function best(prompt) {
  const [v] = await embedder.embed([prompt]);
  const hits = searchSkills(t.db, prompt, v, { limit: 5 });
  const topVec = hits.filter(h => h.distance !== null).sort((a,b) => a.distance - b.distance)[0];
  const lexOnly = hits.filter(h => h.lexRank !== null && h.distance === null).length;
  return { dist: topVec ? topVec.distance : null, nLex: hits.filter(h=>h.lexRank!==null).length, lexOnly };
}

console.log('label  minDistance  lexHits');
for (const p of POS) { const r = await best(p); console.log(`POS    ${r.dist?.toFixed(4)}      ${r.nLex}   ${p.slice(0,40)}`); }
for (const p of NEG) { const r = await best(p); console.log(`NEG    ${r.dist?.toFixed(4)}      ${r.nLex}   ${p.slice(0,40)}`); }
t.close();
