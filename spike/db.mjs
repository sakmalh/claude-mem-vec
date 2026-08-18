import { openDb, rowid, assertEmbeddingModel } from '../src/db/open.ts';
import { statSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'cmv-'));
const path = join(dir, 'memory.db');
const db = openDb(path);

console.log('tables:', db.prepare(
  `SELECT count(*) c FROM sqlite_master WHERE type='table'`).get().c);
console.log('journal:', db.prepare('PRAGMA journal_mode').get().journal_mode);
console.log('schema_version:', db.prepare(`SELECT v FROM meta WHERE k='schema_version'`).get().v);
console.log('db mode:', (statSync(path).mode & 0o777).toString(8));
console.log('dir mode:', (statSync(dir).mode & 0o777).toString(8));

assertEmbeddingModel(db, 'Xenova/all-MiniLM-L6-v2');
try { assertEmbeddingModel(db, 'other-model'); console.log('mismatch: NOT CAUGHT'); }
catch (e) { console.log('mismatch caught:', e.message.slice(0, 58)); }

// vec0 round-trip with the BigInt rowid rule
db.prepare('INSERT INTO sessions(session_id,project,started_at_epoch) VALUES (?,?,?)').run('s1','p',1);
db.prepare(`INSERT INTO observations(id,session_id,project,type,title,content_hash,embedding_text,embedding_model,created_at,created_at_epoch)
            VALUES (1,'s1','p','discovery','Hello world','h1','Hello world','m','now',1)`).run();
db.prepare('INSERT INTO observations_vec(observation_id,project,embedding) VALUES (?,?,?)')
  .run(rowid(1), 'p', new Float32Array(384).fill(0.05103103630798288));
console.log('fts synced:', db.prepare(`SELECT count(*) c FROM observations_fts WHERE observations_fts MATCH 'hello'`).get().c);
console.log('vec rows:', db.prepare('SELECT count(*) c FROM observations_vec').get().c);
db.close();
