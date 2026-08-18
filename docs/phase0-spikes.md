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
