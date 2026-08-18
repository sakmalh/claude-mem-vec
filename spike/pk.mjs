import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';
const db = new DatabaseSync(':memory:', { allowExtension: true });
db.enableLoadExtension(true); sqliteVec.load(db); db.enableLoadExtension(false);
db.exec(`CREATE VIRTUAL TABLE v USING vec0(
  id INTEGER PRIMARY KEY, project TEXT PARTITION KEY, embedding FLOAT[4] distance_metric=cosine);`);

const emb = new Float32Array([1,0,0,0]);
const tries = [
  ['number 1',       () => db.prepare('INSERT INTO v(id,project,embedding) VALUES (?,?,?)').run(1, 'p', emb)],
  ['BigInt 1n',      () => db.prepare('INSERT INTO v(id,project,embedding) VALUES (?,?,?)').run(1n, 'p', emb)],
  ['no partition',   () => { db.exec('CREATE VIRTUAL TABLE v2 USING vec0(id INTEGER PRIMARY KEY, embedding FLOAT[4])');
                             db.prepare('INSERT INTO v2(id,embedding) VALUES (?,?)').run(2, emb); }],
  ['rowid implicit', () => { db.exec('CREATE VIRTUAL TABLE v3 USING vec0(embedding FLOAT[4])');
                             db.prepare('INSERT INTO v3(rowid,embedding) VALUES (?,?)').run(3, emb); }],
];
for (const [label, fn] of tries) {
  try { fn(); console.log(`  ${label}: OK`); } catch (e) { console.log(`  ${label}: FAIL — ${e.message.slice(0,80)}`); }
}
console.log('\nnode:sqlite number binding types:');
console.log(' ', JSON.stringify(db.prepare('SELECT typeof(?) a, typeof(?) b, typeof(?) c').get(1, 1n, 1.5)));
