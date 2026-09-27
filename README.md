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
  gate: nearest distance 0.4333 <= 0.7800 (19 skills)
  would inject, ranked by RRF over both arms:
    wowerpoint           score=0.0328
    timeline-report      score=0.0161

$ cmv skills why "rename this variable to userId"
  no skills pass the relevance gate — nothing would be injected
```

**Measured on the 19 bundled claude-mem skills: top-1 8/10, top-3 10/10 on held-out
prompts, with zero false positives on unrelated prompts. At 98 skills from five
unrelated authors: top-1 10/13, top-3 11/13, still zero false positives.**

---

## Contents

- [Why this exists](#why-this-exists)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Commands](#commands)
- [Duplicate detection](#duplicate-detection)
- [Storage](#storage)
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
                                    vec0 KNN ── outside the gate? ────┐
                                          │      (scales with size)  │
                                          │        stay silent ◄─────┘
                                          │
                                    RRF (vector + BM25) ── rank the candidates
                                          │
                              <available-skills> block, up to 8, each inside the gate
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

### Hints also arrive mid-turn, but only when something fails

A third hook, `PostToolUse` on the `Skill` tool, adds nothing to context: it tells the
worker when Claude loaded a skill through Claude Code's own Skill tool, so a registry
skill that also lives in `~/.claude/skills` is counted as a load whichever door it
went through. If you wired the hooks by hand in `~/.claude/settings.json` rather than
through the plugin, add that entry too (matcher `Skill`, command
`node dist/hooks.js PostToolUse`).

The prompt is not where the work is described, so a `PostToolUseFailure` hook reads
the work itself. It fires on one thing: **a shell command that failed.**

The event name matters. Claude Code runs `PostToolUse` only after a tool *succeeds*,
and hands failures to `PostToolUseFailure` with the error text in an `error` field.
The first version listened on `PostToolUse` and was silent for two weeks of real use
while its unit tests, which never went through the hook, stayed green. The regression
test now feeds Claude Code's actual payloads through the bundled hook
(`test/integration/activity-hook.test.ts`), and a success whose output merely mentions
"error" is one of its cases.

```
pytest -> AssertionError: expected 200 got 500
  -> python-testing-patterns   (distance 0.356)

git rebase main -> CONFLICT (content): Merge conflict in src/app.ts
  -> resolving-merge-conflicts (distance 0.389)

ls /nope -> No such file or directory
npm test -> 186 passing
  -> silent
```

File writes were in the first version and were removed after measurement. Six
different gating signals — absolute distance, top-2 margin, top-5 spread, skill
breadth, BM25 over distinctive tokens, and token document frequency — all failed to
separate a write worth interrupting for from a routine one. The reason is structural:
every file write is "writing some kind of code", and in a large registry there is
always a skill about writing that kind of code. Editing `src/types.ts` reaches
`typescript-pro` at distance 0.344, closer than most genuine matches.

A failure is different — its text is prose carrying domain vocabulary, and the
failures no skill can help with (`command not found`, `Permission denied`) sit far
from everything. Measured at **0/6 false positives**, with the right skill ranked
first in every hit. Full numbers in
[`docs/mid-turn-hints.md`](docs/mid-turn-hints.md).

Three further limits, because this still runs on every tool call:

- **Only `Bash` reaches the worker.** Everything else costs one Set lookup.
- **A skill is offered once per session**, never repeated.
- **Three hints per session, then silence** — one skill per hint.
  `CMV_ACTIVITY_HINT_BUDGET=0` turns it off.

The distance gate is the same as at prompt time; measured, it needed no adjustment.

### The block is a shortlist, not a recommendation

The catalogue names up to **8** nearest skills, each individually inside the distance
gate and within **0.25** of the nearest one (so a clear leader is not padded with
filler that merely clears the gate), and tells Claude to load a fitting one with `mcp__cmv__get_skill` — naming the
tool by the identifier Claude actually sees, and spelling out the `ToolSearch` step
Claude Code requires before a deferred MCP tool can be called. Precision belongs to
the reader, the only component that can actually judge relevance. Six attempts at
making that judgement with cosine distance are recorded in
[`docs/mid-turn-hints.md`](docs/mid-turn-hints.md); none worked, and that is what
prompted the change.

**Why `/context` never lists these skills.** That view shows skills registered with
Claude Code itself (`~/.claude/skills`, `.claude/skills`, plugins). Registry skills
are deliberately not registered that way — bodies enter context only through
`get_skill` ([`docs/security.md`](docs/security.md), S1) — and hook-injected context
is not itemised there. The block is a list of names attached to your prompt, hidden
from the transcript by default. To see what was offered, use `cmv log`, or set
`CMV_HINT_SHOW=1` to keep the block in the transcript view and get a one-line
status message naming the shortlisted skills.

| gate | limit | recall | fires on noise |
|---|---|---|---|
| 0.62 | 3 | 7/14 | 7/22 |
| **0.66** | **8** | **10/14** | **9/22** |
| 0.80 | 10 | 13/14 | 22/22 |

"Fires on noise" is a cost now, not a failure — nothing acts on those entries.
Silence is still the common case: `yes continue` and `what is 2 + 2` produce nothing.

Two weeks of the real log showed where that framing leaked. Every fire was exactly 8
entries, because the gate checked only the nearest skill and the list was padded from
whatever fusion returned. Seven generic skills — about Claude, agents, plans — sat in
94% of shortlists. And a fifth of what the hook saw was machine text: task
notifications, pasted tracebacks, the word `continue`. Three changes, each measured on
the same 191-skill registry:

- **Every entry passes the gate on its own.** A shortlist is as long as the number of
  individually plausible skills, not the limit.
- **Skills that fire on everything weigh less.** The log is the corpus: a skill in half
  the shortlists counts for half. `cmv skills hubs` shows the weights;
  `CMV_HUB_DEMOTE=off` turns it off.
- **Machine text and single words are refused** before the round trip.

| | entries per positive prompt | negatives firing | hub entries |
|---|---|---|---|
| before | 8.0 | 5/12 (40 entries) | 18/168 |
| after | 3.9 | 4/12 (19 entries) | 2/81 |

Recall held: the wanted skill stayed in the list on 16/16 positives, top-1 moved from
14 to 13. Numbers in [`docs/shortlist.md`](docs/shortlist.md).

The block is kept cheap deliberately: a two-line preamble, and one **sentence** per
skill rather than the whole description, since the opening sentence says what a skill
is for and the rest is trigger phrasing aimed at retrieval that has already happened.
That is **194 tokens per prompt** averaged over a real session log, against 357 before
trimming and 2–5k for a single `SKILL.md` once actually loaded.
Numbers in [`docs/shortlist.md`](docs/shortlist.md).

## Commands

| Command | Purpose |
|---|---|
| `cmv skills push <dir...>` | Add or update skills. `--scope project --project X --tags a,b --force` |
| `cmv skills list` | What's in the registry. `--scope --project` |
| `cmv skills show <name>` | Metadata and full body |
| `cmv skills search <query>` | Search the registry directly |
| `cmv skills why "<prompt>"` | **Explain what would be hinted, and why.** `--json` for the gated list, machine-readable |
| `cmv skills dupes` | Find skills that say the same thing under different names |
| `cmv skills diff <name> <dir>` | Show what a push would change — the review step `--force` depends on |
| `cmv skills pull <name> [dir]` | Materialize to `.claude/skills/<name>/` |
| `cmv skills enable\|disable <name>` | Keep a skill but stop hinting it |
| `cmv skills rm <name>` | Delete |
| `cmv skills stats` | Fetch counts — which skills Claude actually loaded |
| `cmv skills hubs` | Skills that get shortlisted on everything, and the rank weight that costs them |
| `cmv log [n]` | Recent gate decisions, and conversion: loads a shortlist named first, from when load logging began |
| `cmv import --from-claude-mem [path]` | Import observations from a claude-mem database |
| `cmv reindex` | Re-embed every skill with the current model |
| `cmv doctor` | Check the install: database, model, worker, registry |
| `cmv --version` | Print the version |

`cmv skills why` is the one to reach for when tuning. It shows the gate decision,
the BM25 ranking inside it, and the near misses that did *not* pass — which is what
makes the threshold adjustable rather than magic.

`--json` prints the same gated decision for a caller to parse. Reach for it instead
of `search_skills` whenever something downstream has to *choose* between skills:
`search_skills` has no gate and no margin, so it returns however many rows it is
asked for. For "write a presentation deck with slides" it returns `pptx` alongside
`readme` and `radix-ui-design-system` at nearly the same score; `why --json` returns
`pptx` alone, and for "yes continue that sounds fine" it returns nothing.

## Picking a skill yourself

The shortlist is addressed to Claude, which decides on its own whether to load
anything. `commands/pick.md` is the other way round: `/pick <task>` puts the gated
list in front of *you* as checkboxes and loads what you tick — one skill or several.

It is a plugin command, so it is found automatically when cmv is installed as a
plugin. Wired by hand instead, link it:

```bash
mkdir -p ~/.claude/commands
ln -sfn "$PWD/commands/pick.md" ~/.claude/commands/pick.md
```

Picks go through `get_skill`, so they appear in `cmv log` with `via: 'mcp'` next to
hook-driven loads — which is what makes "does choosing convert better than being
told?" a question the log can answer.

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

## Storage

One SQLite file holds the documents, the FTS5 index and the vectors, so a write is
a single transaction and retrieval is a single query. No server, no second store to
drift out of sync, no configuration.

It also scales further than a skill registry ever needs: 10,000 skills still return
hints in 10 ms against a 3-second hook budget. That is the concrete reason there is
no dedicated vector database here — an ANN index earns its keep at millions of
vectors, three orders of magnitude past this.

A MongoDB backend was built, tested against a live Atlas `$vectorSearch` index, and
then removed: it bought only a shared registry, cost a server and a 4.4 MB driver,
and introduced a whole class of "which store am I talking to" bug.
[`docs/storage.md`](docs/storage.md) has the reasoning and the numbers.

## Configuration

All optional. The defaults require no setup.

| Variable | Default | Meaning |
|---|---|---|
| `CMV_DATA_DIR` | `~/.claude-mem-vec` | Where the database and worker token live |
| `CMV_DB_PATH` | `$CMV_DATA_DIR/memory.db` | Database file |
| `CMV_WORKER_PORT` | `37711` | claude-mem holds 37700, so these coexist |
| `CMV_SKILL_HINT_THRESHOLD` | scales with registry size | Pin the max cosine distance before hinting |
| `CMV_SKILL_HINT_LIMIT` | `8` | Maximum shortlist entries per prompt |
| `CMV_SKILL_HINT_MARGIN` | `0.25` | How far an entry may trail the nearest skill and still be listed; `1` disables it |
| `CMV_ACTIVITY_HINT_BUDGET` | `3` | Mid-turn hints per session; `0` disables them |
| `CMV_ACTIVITY_HINT_LIMIT` | `1` | Skills named in one mid-turn hint |
| `CMV_EXCLUDED_PROJECTS` | none | Comma-separated projects to skip entirely |
| `CMV_HINT_LOG` | `on` | Set `off` to stop recording gate decisions |
| `CMV_HUB_DEMOTE` | `on` | Set `off` to rank on fusion alone, ignoring how often a skill has fired |
| `CMV_HINT_SHOW` | off | Set `1` to show the injected shortlist in the transcript view and as a status line. Hooks read the environment Claude Code was launched with, so export it first or set it under `env` in `~/.claude/settings.json` |

## Security

A skill body is a set of instructions Claude will follow, so the registry is a trust
boundary. Full model in [`docs/security.md`](docs/security.md); the short version:

- **Hints carry names and descriptions only.** Bodies enter context solely through
  an explicit `get_skill` (`mcp__cmv__get_skill`) call. This is the primary control,
  not an optimisation.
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
| [`docs/threshold-calibration.md`](docs/threshold-calibration.md) | How the gate was measured, and why it scales |
| [`docs/storage.md`](docs/storage.md) | What's in the file, scale numbers, why not MongoDB |
| [`docs/security.md`](docs/security.md) | Threat model and findings S1–S8 |
| [`docs/retrieval-evaluation.md`](docs/retrieval-evaluation.md) | The Part B evaluation and its verdict |
| [`docs/phase0-spikes.md`](docs/phase0-spikes.md) | Early spikes, and two SQLite traps worth knowing |
| [`SECURITY.md`](SECURITY.md) | Reporting, and the dependency-advisory assessment |

## License

MIT
