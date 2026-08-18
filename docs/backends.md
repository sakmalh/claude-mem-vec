# Storage backends

SQLite is the default and needs no setup. MongoDB is opt-in via `CMV_MONGODB_URI`
and adds cross-machine and team-shared registries.

One test suite runs against both (`test/integration/backend-parity.test.ts`).
Parity is the claim, so it is enforced rather than asserted: 27 assertions, both
backends, green. Mongo tests skip automatically when `CMV_TEST_MONGODB_URI` is unset.

## Choosing

| | SQLite (default) | MongoDB |
|---|---|---|
| Setup | none | connection string |
| Vector search | `sqlite-vec` `vec0` | `$vectorSearch` (Atlas) or in-process |
| Lexical | FTS5, BM25 | `$text`, TF-IDF |
| Consistency | immediate | **~1 s indexing lag on Atlas** |
| Shared across machines | no | yes |

## Testing against MongoDB locally

Plain `mongod` has no search node, so `$vectorSearch` is unavailable and vectors are
scored in-process. For the real thing, Atlas Local runs in Docker:

```
docker run -d --name cmv-atlas -p 27018:27017 \
  -e MONGODB_INITDB_ROOT_USERNAME=cmv -e MONGODB_INITDB_ROOT_PASSWORD=cmv \
  mongodb/mongodb-atlas-local:latest

export CMV_TEST_MONGODB_URI='mongodb://cmv:cmv@127.0.0.1:27018/?directConnection=true'
npm test
```

This is MongoDB 8.3 with the same `$vectorSearch` as Atlas cloud, so an Atlas URI
works unchanged.

## Differences found while building this

Each of these was discovered by the parity suite failing, not by reading docs.

### Atlas Search indexes asynchronously (~1 s)

`vec0` writes the vector inside the same transaction as the row, so a skill is
searchable the instant `push` returns. Atlas Search is eventually consistent:
measured at roughly one second on Atlas Local, both for new documents and updates.

Two consequences, handled rather than documented away:

- `waitForVectorConsistency(id)` is part of the interface. It is a no-op on SQLite
  and polls on Atlas. Anything that writes then immediately reads — the CLI, the
  tests — goes through it.
- **`setEnabled` waits for the change to be visible.** Disabling is a safety
  operation; returning early would leave a window where a skill the user just turned
  off is still being hinted. SQLite has no such window, so Mongo closes it too.

A plain hint lookup does *not* wait. A skill pushed one second ago being briefly
unhintable is not worth adding latency to every prompt.

### `createSearchIndex` requires the collection to exist

On a fresh database it fails with `NamespaceNotFound`, which the fallback caught —
so the backend silently degraded to brute-force scanning on a cluster that fully
supported `$vectorSearch`. The collection is now created explicitly first, and an
unavailable search node is reported on stderr rather than swallowed, because a
silent O(n) scan is worse than a visible one.

### `$vectorSearch` returns similarity, not distance

Atlas maps cosine similarity into `[0, 1]` as `(1 + cos) / 2`. The rest of the
codebase — and the calibrated hint gate — speaks cosine *distance*, so the backend
converts: `distance = 1 - (2 * score - 1)`. Skipping this would silently shift every
gate decision, since 0.78 in one scale is meaningless in the other.

### Lexical scoring is not the same algorithm

SQLite FTS5 gives BM25; MongoDB `$text` gives a simpler TF-IDF-style score. The
parity suite asserts that each backend *finds* the right skill, not that they return
identical scores — those are not comparable across engines and pretending otherwise
would be a fake test.

## Vector storage

Vectors are BSON Binary subtype 9 (`float32`), written with
`Binary.fromFloat32Array`. For 384 dimensions that is 1536 bytes against roughly
3.1 KB for an array of BSON doubles, and it is the only form Atlas can quantise.
Confirmed present in driver 7.x; the plan had flagged it as needing verification.

Both backends L2-normalise at write time, so cosine reduces to a dot product and the
in-process fallback stays cheap.

## Scale

Measured with synthetic registries (`spike/scale.mjs`), SQLite backend, full
`findHints` including the gate:

| skills | findHints p50 | gate (`nearestSkillDistance`) | lexical rank |
|---|---|---|---|
| 500 | 1 ms | 0.7 ms | 0.7 ms |
| 2,000 | 2 ms | 2.9 ms | 1.9 ms |
| 10,000 | 10 ms | 10.8 ms | 9.3 ms |

Linear, because `vec0` brute-forces rather than using an approximate index — and
irrelevant at any realistic size. The hook budget is 3 seconds; a ten-thousand-skill
registry answers in ten milliseconds.

This is the concrete version of the argument for not running a dedicated vector
database: an ANN index earns its keep at millions of vectors, and a skill registry
is three orders of magnitude short of that.
