import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { MIGRATIONS, SCHEMA_VERSION, VEC_TABLES, EMBEDDING_DIM } from './schema.ts';

export type Db = DatabaseSync;

/**
 * node:sqlite binds every JS number as SQLite REAL. Columns with INTEGER affinity
 * coerce it back, but vec0 virtual tables have no affinity and reject a REAL
 * primary key. Bind rowids for vec0 through this.
 */
export const rowid = (n: number | bigint): bigint => BigInt(n);

export interface OpenOptions {
  /** Skip file-permission tightening. Only for in-memory test databases. */
  readonly unsafePermissions?: boolean;
}

export function openDb(path: string, opts: OpenOptions = {}): Db {
  const inMemory = path === ':memory:';
  if (!inMemory) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(path, { allowExtension: true });

  // S7: the extension path comes from the resolved package, never from caller
  // input, and the loader is shut again immediately so nothing later in the
  // process can pull in a second native library.
  db.enableLoadExtension(true);
  sqliteVec.load(db);
  db.enableLoadExtension(false);

  // busy_timeout must come first: it governs every statement after it, including
  // the journal_mode switch below, which briefly needs an exclusive lock and will
  // fail outright against a concurrent writer if the timeout is still 0.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = NORMAL');

  migrate(db);

  if (!inMemory && !opts.unsafePermissions) {
    // S4: the database aggregates whatever tool output passed through it.
    chmodSync(dirname(path), 0o700);
    chmodSync(path, 0o600);
  }
  return db;
}

function migrate(db: Db): void {
  const hasMeta = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`)
    .get();
  const current = hasMeta
    ? Number((db.prepare(`SELECT v FROM meta WHERE k='schema_version'`).get() as
        | { v: string }
        | undefined)?.v ?? 0)
    : 0;

  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema v${current} is newer than this build (v${SCHEMA_VERSION}). Upgrade claude-mem-vec.`,
    );
  }

  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Virtual tables are created outside the migration transaction because they
  // depend on the loaded extension rather than on schema version.
  db.exec(VEC_TABLES);

  if (current < SCHEMA_VERSION) {
    db.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('schema_version', ?)`).run(
      String(SCHEMA_VERSION),
    );
  }
  db.prepare(`INSERT OR IGNORE INTO meta(k, v) VALUES ('embedding_dim', ?)`).run(
    String(EMBEDDING_DIM),
  );
}

/**
 * Guards against mixing vectors from different models, which produces plausible
 * but meaningless similarity scores rather than an error.
 */
export function assertEmbeddingModel(db: Db, model: string): void {
  const row = db.prepare(`SELECT v FROM meta WHERE k='embedding_model'`).get() as
    | { v: string }
    | undefined;
  if (!row) {
    db.prepare(`INSERT INTO meta(k, v) VALUES ('embedding_model', ?)`).run(model);
    return;
  }
  if (row.v !== model) {
    throw new Error(
      `Database was built with embedding model "${row.v}" but "${model}" is configured. ` +
        `Re-embed with "cmv reindex" or restore the previous model.`,
    );
  }
}
