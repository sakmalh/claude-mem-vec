# claude-mem-vec

A semantic **skill registry** for Claude Code, in a single SQLite file.

Push your skills to a local registry once. On every prompt, a hook decides whether
any of them are relevant and injects a short catalogue — names and descriptions
only. Claude loads a skill's full instructions on demand through MCP.

Skills you don't need never enter context. Skills you never copied into the project
are still available.

```
$ cmv skills push ~/.claude/plugins/cache/thedotmack/claude-mem/13.13.1/skills
created   wowerpoint v1
created   mem-search v1
… 19 skills

$ cmv skills why "turn this report into slides"
  gate: nearest distance 0.4333 <= 0.78
  would inject, ranked by BM25:
    wowerpoint           score=12.0093
    timeline-report      score=4.3971

$ cmv skills why "rename this variable to userId"
  no skills pass the relevance gate — nothing would be injected
```

**Measured on the 19 bundled claude-mem skills: top-1 10/10, top-3 10/10 on
held-out prompts, with zero false positives on unrelated prompts.**

---

## Contents

- [Why this exists](#why-this-exists)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Commands](#commands)
- [Duplicate detection](#duplicate-detection)
- [Storage backends](#storage-backends)
- [Configuration](#configuration)
- [Security](#security)
- [Testing](#testing)
- [What was measured, and what was cut](#what-was-measured-and-what-was-cut)

---

## Why this exists

Claude Code loads skills from disk. Every skill you might want has to be physically
present in the project, so you either copy a growing pile into each repo or go
without.

This puts them in one indexed store and surfaces the relevant ones per prompt. The
hard part is not storage — it is deciding *when a skill is relevant* without hinting
on every prompt until the user learns to ignore hints.

## Install

Requires **Node >= 22.5** (uses the built-in `node:sqlite` and native TypeScript
type stripping — there is no build step for development).

```bash
npm install -g claude-mem-vec     # or: npm install claude-mem-vec
cmv skills push ./my-skills
```

From source:

```bash
git clone https://github.com/sakmalh/claude-mem-vec
cd claude-mem-vec
npm install
node src/cli.ts skills push ./my-skills
```

**Nothing else to install.** No database server, no API key, no vector service.
Everything lives in one SQLite file at `~/.claude-mem-vec/memory.db`. The embedding
model (~90 MB, all-MiniLM-L6-v2) downloads once on first use.

MongoDB is entirely optional — its driver is an optional peer dependency, so a
default install never downloads it. See [Storage backends](#storage-backends).

### As a Claude Code plugin

The repository is also a plugin: `hooks/hooks.json` registers the
`UserPromptSubmit` hook, `.mcp.json` registers the MCP server, and both run the
committed `dist/` bundles.

```
/plugin marketplace add /absolute/path/to/claude-mem-vec
/plugin install claude-mem-vec
```

**Known limitation in 0.1.0:** the plugin needs its dependencies present in the
plugin directory. `sqlite-vec` and `onnxruntime-node` ship native binaries, so
unlike a pure-JS plugin they cannot be bundled into `dist/`, and Claude Code does
not run `npm install` for you. Point the marketplace at a clone where you have
already run `npm install` and it works; a self-installing setup hook is the
obvious next step.

The CLI has no such caveat and is the primary tested interface.

## Quick start

A skill is just a directory containing `SKILL.md` with YAML frontmatter — the
standard Claude Code format, so anything that already works can be pushed unchanged:

```markdown
---
name: release-notes
description: Draft release notes from merged PRs. Use when the user asks to write
  release notes, a changelog entry, or "what shipped this week".
---

# Release notes

1. Collect merged PRs since the last tag…
```

```bash
cmv skills push ./release-notes          # add it
cmv skills why "what shipped this week"  # check it would be found
cmv skills list                          # see the registry
```

The `description` is what matching runs against, so write it as trigger conditions
("Use when the user asks…") — the same way Claude Code's own skill selection reads it.

## How it works

```
prompt ──► UserPromptSubmit hook ──► worker daemon (model kept warm)
                                          │
                                    vec0 KNN ── nearest distance > 0.78?
                                          │        └─► stay silent
                                          │
                                    FTS5 BM25 ── rank the candidates
                                          │
                              <available-skills> block, top 3
```

One SQLite file holds the documents, the FTS5 index and the vectors, so a write is
a single transaction and retrieval is a single query. There is no second store to
drift out of sync.

### The two arms do different jobs, and are not fused

The obvious design is hybrid search: run both arms, fuse with Reciprocal Rank
Fusion. That was built, measured, and **rejected**:

| arm | top-1 | fires on unrelated prompts |
|---|---|---|
| lexical (BM25) | **10/10** | **3/3** |
| vector | 7/10 | **0/3** |
| RRF fusion | 8/10 | 0/3 |
| **lexical rank + vector gate** | **10/10** | **0/3** |

Lexical ranks perfectly but cannot abstain — FTS5 matches "what is 2 + 2" against
5 of 19 skills, because common words appear in most descriptions. The vector arm
ranks worse but is the only one with a real notion of "nothing here is relevant".
Fusing them lands *between* the two, worse than either at its own job.

So the vector arm decides **whether** to hint and the lexical arm decides **what**.
Raw numbers: [`docs/arm-roles.md`](docs/arm-roles.md).

### The relevance gate is calibrated, not guessed

`CMV_SKILL_HINT_THRESHOLD` defaults to a cosine distance of **0.78**, measured
against real skills:

| | distance range |
|---|---|
| prompts with a genuine match | 0.43 – 0.75 |
| unrelated prompts | 0.82 – 0.98 |

0.78 sits in the gap. The number is **model-specific** — `gte-small` puts unrelated
prompts at ~0.21 on the same task — so recalibrate with `cmv skills why` before
changing models. See [`docs/threshold-calibration.md`](docs/threshold-calibration.md).

## Commands

| Command | Purpose |
|---|---|
| `cmv skills push <dir...>` | Add or update skills. `--scope project --project X --tags a,b --force` |
| `cmv skills list` | What's in the registry. `--scope --project` |
| `cmv skills show <name>` | Metadata and full body |
| `cmv skills search <query>` | Search the registry directly |
| `cmv skills why "<prompt>"` | **Explain what would be hinted, and why** |
| `cmv skills dupes` | Find skills that say the same thing under different names |
| `cmv skills diff <name> <dir>` | Show what a push would change — the review step `--force` depends on |
| `cmv skills pull <name> [dir]` | Materialize to `.claude/skills/<name>/` |
| `cmv skills enable\|disable <name>` | Keep a skill but stop hinting it |
| `cmv skills rm <name>` | Delete |
| `cmv skills stats` | Fetch counts — which skills earn their keep |
| `cmv import --from-claude-mem [path]` | Import observations from a claude-mem database |
| `cmv reindex` | Re-embed every skill with the current model |
| `cmv doctor` | Check the install: database, model, worker, registry |
| `cmv --version` | Print the version |

`cmv skills why` is the one to reach for when tuning. It shows the gate decision,
the BM25 ranking inside it, and the near misses that did *not* pass — which is what
makes the threshold adjustable rather than magic.

## Duplicate detection

Several kinds of duplication are handled, and they are not the same problem:

| Case | Behaviour |
|---|---|
| Same name, same content | `unchanged` — no version bump, no re-embedding |
| Same name, changed body | **Refused** without `--force` (see [Security](#security)) |
| Same name, different scope | Allowed — a project skill deliberately shadows a global one, and the shadowing is reported |
| **Different name, identical content** | **Warned** — both are stored, but you are told |
| **Different name, near-identical meaning** | **Warned** when cosine distance < 0.08 |

The last two matter because the storage checksum hashes the whole `SKILL.md`, which
begins with the frontmatter — so renaming a skill changes its checksum, and a copy
under a new name is invisible to it. Content identity is computed separately, with
the frontmatter stripped.

Duplicates are a **warning, never a block**: forks and variants are legitimate. The
cost of an unnoticed duplicate is narrow but real — two entries competing for the
same three hint slots, so you see one capability twice and something else not at all.

```
$ cmv skills push ./slides-v2
created   slides-v2 v1
warning: slides-v2 has the same content as "slides" under a different name

$ cmv skills dupes
warning: slides is nearly identical to "slides-v2" (distance 0.004)
1 duplicate pair(s)
```

## Storage backends

**SQLite is the default and needs no configuration.** If you never set
`CMV_MONGODB_URI`, MongoDB is never installed, never imported, and never runs — the
whole system is one file on disk.

MongoDB exists for one thing SQLite cannot do: **two people sharing one registry.**
Set `CMV_MONGODB_URI` and every command — push, list, why, pull, dupes, stats —
reads and writes MongoDB instead:

```bash
npm install mongodb             # optional peer, not installed by default
export CMV_MONGODB_URI='mongodb+srv://…'
cmv skills push ./my-skills     # lands in MongoDB
cmv doctor                      # confirms: backend mongodb, vector index native
```

Two people pointing at the same cluster share one registry. `cmv import` is the
exception and stays local — it is SQLite-to-SQLite maintenance, and says so rather
than writing to the wrong store.

| | SQLite (default) | MongoDB |
|---|---|---|
| Setup | none | connection string |
| Vector search | `sqlite-vec` `vec0` | `$vectorSearch` (Atlas) or in-process |
| Lexical | FTS5, BM25 | `$text`, TF-IDF |
| Consistency | immediate | ~1 s indexing lag on Atlas |
| Shared across machines | no | yes |

One test suite runs against both and is green on both — 29 parity assertions,
including a live `$vectorSearch` index. Differences are documented in
[`docs/backends.md`](docs/backends.md), including the Atlas Search indexing lag and
why `disable` waits for it.

## Configuration

All optional. The defaults require no setup.

| Variable | Default | Meaning |
|---|---|---|
| `CMV_DATA_DIR` | `~/.claude-mem-vec` | Where the database and worker token live |
| `CMV_DB_PATH` | `$CMV_DATA_DIR/memory.db` | Database file |
| `CMV_MONGODB_URI` | unset | Use MongoDB instead of SQLite |
| `CMV_MONGODB_DB` | `claude_mem_vec` | Mongo database name |
| `CMV_WORKER_PORT` | `37711` | claude-mem holds 37700, so these coexist |
| `CMV_SKILL_HINT_THRESHOLD` | `0.78` | Max cosine distance before hinting anything |
| `CMV_SKILL_HINT_LIMIT` | `3` | Maximum hints per prompt |
| `CMV_EXCLUDED_PROJECTS` | none | Comma-separated projects to skip entirely |

## Security

A skill body is a set of instructions Claude will follow, so the registry is a trust
boundary. Full model in [`docs/security.md`](docs/security.md); the short version:

- **Hints carry names and descriptions only.** Bodies enter context solely through
  an explicit `get_skill` call. This is the primary control, not an optimisation.
- **Skill bodies are never updated silently.** A changed body is refused, and the
  refusal points at `cmv skills diff` so the change can actually be reviewed before
  `--force`. A review step you cannot perform is not a control.
- **Registry file paths are validated on push *and* on pull.** The database is not
  treated as trusted — a shared registry or a restored backup can introduce rows
  this process never checked.
- **Symlinks inside skill directories are refused** — otherwise a skill is a read
  primitive aimed at `~/.ssh`.
- **The worker daemon requires a `0600` token** and rejects any request carrying an
  `Origin` header or a non-loopback `Host`, closing DNS rebinding.
- **Injected text is stripped** of control characters and Unicode bidi overrides,
  capped, and framed as untrusted catalogue data.
- **Secrets are redacted** before anything is stored — API keys, JWTs, PEM blocks,
  credential URLs — and `.env` / `*.pem` / credential files are skipped entirely.

- **The hint block's fence cannot be forged.** A description containing a literal
  `</available-skills>` would otherwise end the untrusted-data frame early.

63 of the tests are security regression tests. Each was checked against an unfixed
implementation first: a naive `path.includes('..')` guard misses 6 of the 8 hostile
paths in the traversal suite, so those assertions mean something.

`npm audit` reports 4 high advisories, all transitive through the embedding runtime
and none reachable in this project's usage. [`SECURITY.md`](SECURITY.md) shows the
assessment and how to re-verify it yourself.

## Testing

```bash
npm run check    # typecheck + full suite
npm test         # unit + integration + security (no model download)
npm run eval     # retrieval quality — downloads the embedding model

# add MongoDB parity coverage (docs/backends.md has the Docker one-liner)
CMV_TEST_MONGODB_URI='mongodb://…' npm test
```

The suite is `node:test` — no test framework dependency. Unit and integration tests
use a deterministic fake embedder, so they never load the ONNX model and never
flake. Retrieval *quality* lives separately in `test/eval` and runs on demand.

## What was measured, and what was cut

This started as "claude-mem but with vectors". Investigation showed claude-mem
already has vector search, so the premise changed twice — both times because a
measurement contradicted an assumption.

**A memory pipeline was designed, gated on evidence, and not built.** Hybrid
retrieval was measured against an FTS5 baseline on 1006 real observations with
hand-verified ground truth. It lost, 2/4 against 3/4, across six fusion strategies.
Per the plan's own gate, it was cut. The write-up — including a correction to the
claim that motivated the project, and a data-leakage bug found in the first
evaluation — is in [`docs/retrieval-evaluation.md`](docs/retrieval-evaluation.md).
The verdict is pinned as a test: if hybrid ever starts winning, it fails and says
to revisit.

Reproduce with `cmv import --from-claude-mem` then `npm run eval`.

## Documentation

| Document | Contents |
|---|---|
| [`docs/arm-roles.md`](docs/arm-roles.md) | Why gating and ranking use different arms |
| [`docs/threshold-calibration.md`](docs/threshold-calibration.md) | How 0.78 was measured |
| [`docs/backends.md`](docs/backends.md) | SQLite vs MongoDB, and the differences found |
| [`docs/security.md`](docs/security.md) | Threat model and findings S1–S8 |
| [`docs/retrieval-evaluation.md`](docs/retrieval-evaluation.md) | The Part B evaluation and its verdict |
| [`docs/phase0-spikes.md`](docs/phase0-spikes.md) | Early spikes, and two SQLite traps worth knowing |
| [`SECURITY.md`](SECURITY.md) | Reporting, and the dependency-advisory assessment |

## License

MIT
