import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';

const db = new DatabaseSync(':memory:', { allowExtension: true });
db.enableLoadExtension(true); sqliteVec.load(db); db.enableLoadExtension(false);

db.exec(`
  CREATE TABLE observations (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL,
    title TEXT NOT NULL, subtitle TEXT, narrative TEXT);
  CREATE VIRTUAL TABLE observations_fts USING fts5(
    title, subtitle, narrative, content='observations', content_rowid='id');
  CREATE VIRTUAL TABLE observations_vec USING vec0(
    observation_id INTEGER PRIMARY KEY,
    project TEXT PARTITION KEY,
    embedding FLOAT[4] distance_metric=cosine);
`);

const rows = [
  [1, 'backend', 'Mongo model incompatibility', 'FieldDoesNotExist on load', 'schema mismatch between services', [1, 0, 0, 0]],
  [2, 'backend', 'Dependency version mismatch', 'ha-data pins diverged',      'pinned versions differ',          [0, 1, 0, 0]],
  [3, 'backend', 'Wellness status computation', 'extracted shared function',  'refactor of status logic',        [0, 0, 1, 0]],
  [4, 'other',   'Unrelated project row',       'should never match',         'different project entirely',      [1, 0, 0, 0]],
];
const ins = db.prepare('INSERT INTO observations VALUES (?,?,?,?,?)');
const insV = db.prepare('INSERT INTO observations_vec(observation_id, project, embedding) VALUES (?,?,?)');
for (const [id, p, t, s, n, v] of rows) {
  ins.run(id, p, t, s, n);
  insV.run(BigInt(id), p, new Float32Array(v));
}
db.exec("INSERT INTO observations_fts(observations_fts) VALUES('rebuild')");

const HYBRID = `
WITH vec AS (
  SELECT observation_id AS id, ROW_NUMBER() OVER (ORDER BY distance) AS rank
    FROM observations_vec
   WHERE embedding MATCH :qvec AND k = 50 AND project = :project
), lex AS (
  SELECT rowid AS id, ROW_NUMBER() OVER (ORDER BY rank) AS rank
    FROM observations_fts
   WHERE observations_fts MATCH :qtext LIMIT 50
)
SELECT o.id, o.title,
       COALESCE(1.0/(60+vec.rank),0) + COALESCE(1.0/(60+lex.rank),0) AS score
  FROM observations o
  LEFT JOIN vec ON vec.id = o.id
  LEFT JOIN lex ON lex.id = o.id
 WHERE (vec.id IS NOT NULL OR lex.id IS NOT NULL) AND o.project = :project
 ORDER BY score DESC LIMIT 5;`;

const run = (qvec, qtext) => db.prepare(HYBRID).all({
  qvec: new Float32Array(qvec), qtext, project: 'backend',
});

console.log('both arms   :', run([1,0,0,0], '"mismatch"').map(r => `${r.id}:${r.title.slice(0,28)}=${r.score.toFixed(4)}`));
console.log('vector only :', run([0,1,0,0], '"zzzznomatch"').map(r => `${r.id}=${r.score.toFixed(4)}`));
console.log('lexical only:', run([0,0,0,1], '"wellness"').map(r => `${r.id}=${r.score.toFixed(4)}`));
console.log('partition   : project=other row 4 excluded ->', run([1,0,0,0], '"unrelated"').every(r => r.id !== 4));
