# Storage

Everything lives in one SQLite file, by default `~/.claude-mem-vec/memory.db`.
Documents, the keyword index and the vectors are all in it, so a write is a single
transaction and retrieval is a single query. There is no second store to drift out
of sync, no server to run, and nothing to configure.

## What is in the file

| Table | Holds |
|---|---|
| `skills` | One row per skill — the registry itself |
| `skill_files` | Attachments as BLOBs, cascading on delete |
| `skill_versions` | Body history, last 20, for `diff` and rollback |
| `skills_fts` | FTS5 index over name and description, trigger-maintained |
| `skills_vec` | `vec0` vectors, `FLOAT[384]`, cosine — **hand-maintained** |
| `meta` | Schema version, embedding model, dimensions |

The asymmetry in the last two rows is the thing to remember. `skills_fts` keeps
itself in sync through three SQL triggers. `skills_vec` is a virtual table that
participates in **neither triggers nor foreign keys**, so every delete path has to
clear it explicitly. An orphaned vector is not inert — it keeps matching queries
and returns an id whose row no longer exists. `findOrphanVectors()` exists to catch
exactly that, and the consistency tests assert it stays empty.

## Scale

Measured with synthetic registries (`spike/scale.mjs`), full `findHints` including
the gate:

| skills | findHints p50 | gate (`nearestSkillDistance`) | lexical rank |
|---|---|---|---|
| 500 | 1 ms | 0.7 ms | 0.7 ms |
| 2,000 | 2 ms | 2.9 ms | 1.9 ms |
| 10,000 | 10 ms | 10.8 ms | 9.3 ms |

Linear, because `vec0` brute-forces rather than using an approximate index — and
irrelevant at any realistic size. The hook budget is 3 seconds; a ten-thousand-skill
registry answers in ten milliseconds.

That is the concrete argument for not running a dedicated vector database. An ANN
index earns its keep at millions of vectors; a skill registry is three orders of
magnitude short of that.

## Why not MongoDB

A MongoDB backend was built, tested against a live Atlas `$vectorSearch` index, and
then removed. The reasoning, since the question comes up:

- **It bought exactly one thing SQLite cannot do:** a registry two people share.
  Everything else it did, it did worse — a server to run, ~1 s Atlas indexing lag
  where `vec0` is immediately consistent, and on a plain `mongod` no `$vectorSearch`
  at all, so vectors fell back to an in-process scan.
- **The sharing story was never finished.** Moving an existing registry into a
  shared one needs a sync command that was never built, so in practice you would
  have started over rather than migrated.
- **It cost more than an unused file.** The driver was 4.4 MB every user
  downloaded, the interface carried an `Atlas indexing lag` concept that SQLite
  does not have, and `SkillId` had to be `number | string` to cover ObjectIds.

Removing it deleted roughly 400 lines and one whole class of "which store am I
talking to" bug — including a real one, where every CLI command wrote to SQLite
while the worker read MongoDB, producing a registry that returned no hints and
reported no error.

The `StorageBackend` interface survives with one implementation on purpose. It is
not there to enable a swap; it is there because it keeps every SQL statement inside
`src/db` and `src/storage`, and lets `findHints` and the duplicate check be tested
against a contract rather than a schema.

## Two SQLite traps

Both cost real debugging time, both are invisible in single-process testing, and
both will bite again if this code is extended.

**Numbers bind as REAL.** `node:sqlite` binds every JavaScript `number` as SQLite
`REAL`, even whole ones — only `BigInt` binds as `INTEGER`. Ordinary columns are
rescued by INTEGER affinity, but `vec0` has no affinity and rejects a REAL primary
key outright. Every vector write therefore goes through `rowid()`, which wraps the
id in `BigInt`. A column with no declared affinity would silently store REAL instead.

**`BEGIN` ignores `busy_timeout`.** A plain `BEGIN` opens a *deferred* transaction:
SQLite takes the write lock lazily at the first write and returns `SQLITE_BUSY`
there **without honouring `busy_timeout`**, because upgrading read→write can
deadlock. Eight concurrent writers failed on this. Every write goes through
`transaction()`, which uses `BEGIN IMMEDIATE`. Related: `busy_timeout` must be the
*first* pragma set, or the `journal_mode = WAL` switch itself runs with a zero
timeout and fails against a concurrent writer.
