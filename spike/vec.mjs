import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';

const db = new DatabaseSync(':memory:', { allowExtension: true });
db.enableLoadExtension(true);
sqliteVec.load(db);
db.enableLoadExtension(false);

const { v } = db.prepare('select vec_version() as v').get();
console.log('vec_version:', v);

// Does PARTITION KEY + distance_metric parse on 0.1.9?
const variants = [
  ['partition+cosine', `CREATE VIRTUAL TABLE t1 USING vec0(
      observation_id INTEGER PRIMARY KEY,
      project TEXT PARTITION KEY,
      embedding FLOAT[4] distance_metric=cosine)`],
  ['cosine only',      `CREATE VIRTUAL TABLE t2 USING vec0(
      observation_id INTEGER PRIMARY KEY,
      embedding FLOAT[4] distance_metric=cosine)`],
  ['metadata col',     `CREATE VIRTUAL TABLE t3 USING vec0(
      observation_id INTEGER PRIMARY KEY,
      project TEXT,
      embedding FLOAT[4] distance_metric=cosine)`],
];
for (const [label, sql] of variants) {
  try { db.exec(sql); console.log(`  ${label}: OK`); }
  catch (e) { console.log(`  ${label}: FAIL — ${e.message.slice(0, 90)}`); }
}
