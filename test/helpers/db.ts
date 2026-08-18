import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../../src/db/open.ts';

export interface TempDb {
  readonly db: Db;
  readonly path: string;
  readonly dir: string;
  close(): void;
}

/** A migrated database in its own temp directory, so tests never share state. */
export function tempDb(): TempDb {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-test-'));
  const path = join(dir, 'memory.db');
  const db = openDb(path);
  return {
    db,
    path,
    dir,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
