# claude-mem-vec

A semantic **skill registry** for Claude Code, backed by a single SQLite file.

Push skills to a local registry once. On every prompt, a hook vector-searches the
registry and injects a short catalogue of *relevant* skills — names and descriptions
only. Claude loads a skill body on demand via MCP. Skills you don't need never enter
context, and skills you didn't copy into the project are still available.

```
$ cmv skills push ~/.claude/plugins/cache/thedotmack/claude-mem/13.13.1/skills
created   wowerpoint v1
created   mem-search v1
... 19 skills

$ cmv skills why "turn this report into slides"
  wowerpoint           distance=0.4333  score=0.0328
  timeline-report      distance=0.5528  score=0.0323

$ cmv skills why "rename this variable to userId"
  no skills pass the relevance gate — nothing would be injected
```

## Status

Part A (skill registry) is working: storage, retrieval, registry, CLI, MCP server,
and the prompt hook.

Measured on the 19 bundled claude-mem skills: **top-1 10/10, top-3 10/10** on
held-out prompts, with **zero false positives** on unrelated prompts
(`docs/arm-roles.md`).

**Part B (memory capture) was evaluated and stopped.** Hybrid retrieval was measured
against an FTS5 baseline on 1006 real observations and lost, 2/4 to 3/4, across six
fusion strategies. The full evaluation — including a correction to the claim that
motivated it — is in `docs/retrieval-evaluation.md`. claude-mem keeps the memory job.

## Install

Requires Node >= 22.5 (uses `node:sqlite` and native TypeScript type stripping — no
build step).

```
npm install
node src/cli.ts skills push <dir>
```

## How it works

```
prompt ──► UserPromptSubmit hook ──► worker daemon (model kept warm)
                                          │
                                    vec0 KNN  ── nearest distance > 0.78?
                                          │        └─► stay silent
                                          │
                                    FTS5 BM25 ── rank the candidates
                                          │
                              <available-skills> block
```

One SQLite file holds documents, the FTS5 index, and the vectors, so a write is a
single transaction and retrieval is a single statement. There is no second store to
drift out of sync, and nothing to install beyond `npm install`.

**The two arms do different jobs, and are not fused.** Measured separately, lexical
BM25 ranks perfectly (10/10) but fires on every prompt, while the vector arm ranks
worse (7/10) but is the only one that can say "nothing here matches". So the vector
arm gates and the lexical arm ranks. Blending them with Reciprocal Rank Fusion was
tried and scored 8/10 — worse than either arm at its own job (`docs/arm-roles.md`).

## Commands

| Command | Purpose |
|---|---|
| `cmv skills push <dir...>` | Add or update skills (`--scope project --tags a,b --force`) |
| `cmv skills why "<prompt>"` | Show what would be hinted, with distances and the rejected tail |
| `cmv skills list` / `show` / `search` | Inspect the registry |
| `cmv skills pull <name> [dir]` | Materialize to `.claude/skills/<name>/` |
| `cmv skills enable` / `disable` / `rm` | Manage entries |
| `cmv skills stats` | Fetch counts — which skills earn their keep |

## Security

A skill body is a set of instructions Claude will follow, so the registry is a
trust boundary. See `docs/security.md`. In brief:

- Hints carry **names and descriptions only**; bodies load solely via an explicit
  `get_skill` call.
- Skill bodies are **never updated silently** — a changed body needs `--force`.
- Registry-supplied file paths are validated on push **and** on pull; the database
  is not treated as trusted.
- Symlinks inside skill directories are refused.
- The worker daemon requires a `0600` token and rejects any request with an
  `Origin` header or a non-loopback `Host`.
- Injected text is stripped of control characters and bidi overrides, capped, and
  framed as untrusted catalogue data.

61 of the 85 tests are security regression tests.

## Storage backends

SQLite by default, no setup. Set `CMV_MONGODB_URI` to use MongoDB instead and get a
registry shared across machines or a team. One test suite runs against both and is
green on both — 27 parity assertions, including real `$vectorSearch`. Backend
differences (Atlas Search's ~1 s indexing lag, similarity-vs-distance conversion,
BSON float32 vectors) are documented in `docs/backends.md`.

## Configuration

All optional — the defaults need no setup.

| Variable | Default |
|---|---|
| `CMV_DATA_DIR` | `~/.claude-mem-vec` |
| `CMV_MONGODB_URI` | unset (use SQLite) |
| `CMV_WORKER_PORT` | `37711` (claude-mem holds 37700) |
| `CMV_SKILL_HINT_THRESHOLD` | `0.78` max cosine distance |
| `CMV_SKILL_HINT_LIMIT` | `3` |
| `CMV_EXCLUDED_PROJECTS` | none |

## Tests

```
npm run check     # typecheck + full suite
npm test          # unit + integration + security (no model download)
npm run eval      # retrieval quality, downloads the embedding model

# add MongoDB parity coverage (see docs/backends.md for Atlas Local in Docker)
CMV_TEST_MONGODB_URI='mongodb://...' npm test
```
