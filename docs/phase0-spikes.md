# Phase 0 spike results

Run on Node v24.14.0, SQLite 3.51.2, sqlite-vec 0.1.9, @huggingface/transformers 4.2.0.

## 1. Embeddings — PASS
- `Xenova/all-MiniLM-L6-v2` loads in **2.3 s** (once, in the daemon), **6 ms per embed**.
- 384 dims, `normalize: true` gives L2 norm 1.000000, so dot product == cosine.
- onnxruntime-node's native binding loads cleanly. No fallback to @xenova/transformers needed.

## 2. sqlite-vec — PASS, with one trap
`PARTITION KEY` and `distance_metric=cosine` both parse on 0.1.9.

**Trap: `node:sqlite` binds every JS `number` as SQLite REAL, including integral ones.**
Only `BigInt` binds as INTEGER:

    SELECT typeof(?), typeof(?) with (1, 1n) -> {"a":"real","b":"integer"}

`vec0` has no type affinity and rejects a REAL primary key outright:
`Only integers are allows for primary key values`. Every vec0 insert must bind
its rowid as `BigInt`.

Ordinary tables are saved by column affinity — an INTEGER column coerces the REAL
back to an integer losslessly — but an **affinity-less column stores REAL**. This is
the same defect claude-mem repaired in its schema v46 ("sync_rev row is REAL and
unrecoverably rounded"), so every integer column in our schema is declared INTEGER.

## 3. Hybrid RRF — PASS
The single-statement CTE fusion works: SQLite accepts `MATCH` inside a CTE alongside
a window function. Verified both arms fusing, vector-only, lexical-only, and that the
partition key excludes other projects.

**Design note: KNN always returns `k` rows regardless of distance.** A query matching
nothing semantically still gets a full ranked list, so an RRF score alone is not a
relevance measure. Relevance gating needs a distance cutoff.

## 4. Threshold calibration — plan revision needed
Cosine similarities from this model run *low* on our content. Against three short
observation titles, the query "schema drift" scored:

| target | cosine |
|---|---|
| "Dependency version mismatch: ha-data pins diverged" | 0.206 |
| "Extract wellness status computation..."             | 0.044 |
| "MongoInterviewApplicant will crash loading..."      | 0.025 |

A reasonable match lands near **0.2**, so the planned `CMV_SKILL_HINT_THRESHOLD`
default of 0.35 would suppress nearly everything. Two caveats before retuning: these
were bare titles, where production embeds title+subtitle+facts+narrative; and the
ranking is arguably wrong on the merits (the Mongo *schema* incompatibility scored
lowest for "schema drift"), which is exactly the identifier-heavy weakness that the
FTS5 arm exists to cover.

Action: default the threshold to **0.20**, and treat calibration as a task for
`cmv skills why` against real prompts rather than a guessed constant.

## 5. Concurrency — `BEGIN` is not enough (found by test, post-Phase 0)

Hooks are short-lived processes and the worker is long-lived, so multiple OS
processes write to the same file. `PRAGMA busy_timeout = 5000` was set, yet 8
concurrent writers failed immediately with `database is locked` (errcode 5).

`BEGIN` opens a **deferred** transaction: SQLite takes the write lock lazily at the
first write statement. Upgrading a read transaction to a write transaction there can
deadlock, so SQLite returns `SQLITE_BUSY` **without honouring `busy_timeout`**.

Every write transaction therefore uses **`BEGIN IMMEDIATE`**, which takes the write
lock up front, where the timeout does apply. With that change 8 writers × 15 inserts
complete with no losses, no orphan vectors, and a clean FTS integrity-check.

### Follow-up: pragma ordering

The same test then failed only *under full-suite load*, this time inside `openDb`
at `PRAGMA journal_mode = WAL`. `busy_timeout` was being set immediately after it,
so the WAL switch — which briefly needs an exclusive lock — ran with a zero timeout
and failed outright against a concurrent writer.

`busy_timeout` is now the **first** pragma executed on every connection. Both bugs
were invisible to single-process tests and only appeared with real parallel writers.
