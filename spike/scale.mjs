import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/open.ts';
import { rowid } from '../src/db/open.ts';
import { fakeVector } from '../test/helpers/fake-embed.ts';
import { SqliteBackend } from '../src/storage/sqlite-backend.ts';
import { findHints } from '../src/skills/hints.ts';

const N = Number(process.env.N ?? 2000);
const dir = mkdtempSync(join(tmpdir(), 'cmv-scale-'));
const db = openDb(join(dir, 'memory.db'));

const TOPICS = ['pdf', 'slides', 'lint', 'deploy', 'migrate', 'review', 'test', 'docs', 'chart', 'release'];
const t0 = Date.now();
const ins = db.prepare(`INSERT INTO skills(name,description,body,scope,project,tags,version,checksum,
  source,source_type,enabled,embedding_model,fetched_count,created_at,updated_at)
  VALUES (?,?,?,'global',NULL,'[]',1,?,NULL,'local',1,'fake',0,'now','now')`);
const insVec = db.prepare('INSERT INTO skills_vec(skill_id, embedding) VALUES (?,?)');
db.exec('BEGIN IMMEDIATE');
for (let i = 0; i < N; i++) {
  const topic = TOPICS[i % TOPICS.length];
  const name = `skill-${topic}-${i}`;
  ins.run(name, `Handle ${topic} work item ${i}. Use when the user mentions ${topic}.`,
          `---\nname: ${name}\n---\nBody ${i}`, `hash${i}`);
  const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  insVec.run(rowid(id), fakeVector(name));
}
db.exec('COMMIT');
console.log(`seeded ${N} skills in ${Date.now() - t0}ms`);

const backend = new SqliteBackend(db);
const probe = fakeVector('skill-slides-5');
const embedder = { model: 'fake-deterministic', dim: 384, embed: async () => [probe] };

// warm
await findHints(backend, embedder, 'slides work item');
const runs = 20; const times = [];
for (let i = 0; i < runs; i++) {
  const s = Date.now();
  await findHints(backend, embedder, 'slides work item');
  times.push(Date.now() - s);
}
times.sort((a,b)=>a-b);
console.log(`findHints over ${N} skills: p50=${times[10]}ms p95=${times[19]}ms max=${times[19]}ms`);

const v0 = Date.now();
for (let i = 0; i < 20; i++) await backend.nearestSkillDistance(probe);
console.log(`nearestSkillDistance (the gate): ${((Date.now()-v0)/20).toFixed(1)}ms avg`);

const l0 = Date.now();
for (let i = 0; i < 20; i++) await backend.lexicalSkillRank('slides work item', 12);
console.log(`lexicalSkillRank: ${((Date.now()-l0)/20).toFixed(1)}ms avg`);
db.close();
