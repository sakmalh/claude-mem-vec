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

/**
 * Runs fn inside a write transaction, rolling back on any throw.
 *
 * IMMEDIATE, not deferred: a deferred BEGIN takes the write lock lazily at the
 * first write, and SQLite returns SQLITE_BUSY there without honouring
 * busy_timeout because upgrading read->write can deadlock.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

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

function readVersion(db: Db): number {
  const hasMeta = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`)
    .get();
  if (!hasMeta) return 0;
  const row = db.prepare(`SELECT v FROM meta WHERE k='schema_version'`).get() as
    | { v: string }
    | undefined;
  return Number(row?.v ?? 0);
}

function assertNotNewer(current: number): void {
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema v${current} is newer than this build (v${SCHEMA_VERSION}). Upgrade claude-mem-vec.`,
    );
  }
}

/**
 * Applies pending migrations, safely against other processes doing the same.
 *
 * A hook spawns the worker and hooks can run concurrently, so on a fresh install
 * several processes may open the database within milliseconds of each other. The
 * version must therefore be re-read *inside* the write transaction: BEGIN IMMEDIATE
 * serialises the migrators, and whichever loses the race then sees the new version
 * and does nothing. Checking only before the transaction let both processes decide
 * to migrate, and the loser died on "table meta already exists".
 */
function migrate(db: Db): void {
  assertNotNewer(readVersion(db));

  if (readVersion(db) < SCHEMA_VERSION) {
    transaction(db, () => {
      const current = readVersion(db);
      assertNotNewer(current);
      for (let v = current; v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v]!);
      if (current < SCHEMA_VERSION) {
        db.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('schema_version', ?)`).run(
          String(SCHEMA_VERSION),
        );
      }
    });
  }

  // Virtual tables live outside the migration transaction: they depend on the
  // loaded extension rather than on schema version. IF NOT EXISTS plus SQLite's
  // own write lock makes this idempotent across processes.
  db.exec(VEC_TABLES);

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
