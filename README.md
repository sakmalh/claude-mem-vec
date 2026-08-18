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

Part A (skill registry) is working: storage, hybrid search, registry, CLI, MCP
server, and the prompt hook. Part B (memory capture) is not built yet.

Measured on the 19 bundled claude-mem skills: **top-1 8/10, top-3 9/10** on held-out
prompts, with **zero false positives** on unrelated prompts. See
`docs/threshold-calibration.md`.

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
                                     hybrid search
                                          │
                             ┌────────────┴────────────┐
                        vec0 KNN                    FTS5 BM25
                             └────────────┬────────────┘
                                   RRF fusion
                                          │
                              <available-skills> block
```

One SQLite file holds documents, the FTS5 index, and the vectors, so a write is a
single transaction and retrieval is a single statement. There is no second store to
drift out of sync, and nothing to install beyond `npm install`.

**Hybrid, not vector-only.** Measured against a real 972-observation corpus, keyword
search wins on identifier-heavy queries ("version mismatch between services") while
vector search wins on paraphrase ("schema drift"). Reciprocal Rank Fusion keeps both.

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

## Configuration

All optional — the defaults need no setup.

| Variable | Default |
|---|---|
| `CMV_DATA_DIR` | `~/.claude-mem-vec` |
| `CMV_WORKER_PORT` | `37711` (claude-mem holds 37700) |
| `CMV_SKILL_HINT_THRESHOLD` | `0.78` max cosine distance |
| `CMV_SKILL_HINT_LIMIT` | `3` |
| `CMV_EXCLUDED_PROJECTS` | none |

## Tests

```
npm test          # unit + integration + security (no model download)
npm run eval      # retrieval quality, downloads the embedding model
```
