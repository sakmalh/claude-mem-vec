# The block is a shortlist, not a recommendation

For most of this project's life the hint block named the three skills the model was
expected to act on. Everything followed from that: a hard distance gate, three
entries, and a long fight to keep false positives near zero — because a wrong name
meant a wrong action.

That framing was wrong, and six failed attempts at fixing the mid-turn gate
(`mid-turn-hints.md`) are what exposed it. Every one of those attempts tried to make
a *judgement* — "is this worth surfacing?" — inside the retrieval layer, using cosine
distance. Cosine distance cannot make that judgement. The reader can.

So the block became a shortlist: more candidates, looser gate, and an explicit
instruction that most entries are expected to be irrelevant. Precision moves
downstream to the only component that can actually evaluate relevance.

## What that buys

Measured on 14 labelled prompts and 22 real conversational prompts from `hints.jsonl`:

| gate | limit | recall | fires on noise |
|---|---|---|---|
| 0.62 | 3 | 7/14 | 7/22 |
| 0.65 | 5 | 9/14 | 8/22 |
| **0.66** | **8** | **10/14** | **9/22** |
| 0.70 | 8 | 11/14 | 13/22 |
| 0.80 | 10 | 13/14 | 22/22 |

"Fires on noise" stops being a failure count and becomes a cost. Nothing acts on
those entries; they are read and discarded.

0.80 is where it stops paying: the shortlist fires on every prompt and the block
stops carrying information at all.

## What it costs, measured properly

An early version of this document quoted 54 median tokens. That was wrong — it
counted only the skill names and descriptions of the *filtered* list and left out the
preamble, which is paid on every single fire. Rendered end to end over the 72 real
prompts in `hints.jsonl`:

| rendering | median block | avg per prompt | per 200 prompts |
|---|---|---|---|
| full descriptions, long preamble | 479 | 341 | 68k |
| short preamble, full descriptions | 412 | 295 | 59k |
| short preamble, 110-char cut | 287 | 204 | 41k |
| **short preamble, first sentence** | **244** | **178** | **36k** |
| short preamble, names only | 70 | 51 | 10k |

The block fires on 69% of prompts, so the preamble alone was costing 117 tokens
roughly seven times in every ten. It is now two lines.

First sentence rather than a character cut, because a description's opening sentence
is what says what the skill is *for* — the rest is trigger phrasing aimed at
retrieval, which has already happened by the time the block renders:

    200 chars      threejs-loaders — Three.js asset loading - GLTF, textures, images,
                   models, async patterns. Use when loading 3D models, textures, HDR
                   environments, or managing loading progress.
    110-char cut   threejs-loaders — Three.js asset loading - GLTF, textures, images,
                   models, async patterns. Use when loading 3D models, textures,
    first sentence threejs-loaders — Three.js asset loading - GLTF, textures, images,
                   models, async patterns.

Names-only is four times cheaper again and was rejected: a name carries the topic but
not the trigger, and choosing between `debugger`, `error-detective` and
`diagnosing-bugs` on name alone is guesswork. `mcp__cmv__get_skill` is one call away
when the sentence is too terse to judge.

Live cost after the change: **194 tokens per prompt averaged over the real log**,
down from 357.

## The gate signal flipped back

`arm-roles.md` records the gate reading only the whole-description chunk, because
scoring by closest *sentence* pulls every skill nearer to every prompt. That was
correct under the old objective. Under the new one it is backwards:

| gate signal | threshold | recall | noise | median tokens |
|---|---|---|---|---|
| whole description | 0.66 | 7/14 | 6/22 | 0 |
| whole description | 0.74 | 10/14 | 13/22 | 114 |
| **chunk minimum** | **0.66** | **10/14** | **9/22** | **54** |
| chunk minimum | 0.74 | 12/14 | 17/22 | 114 |

Chunk-minimum dominates at every threshold — same recall as the whole-description
gate two steps looser, with fewer false fires and a third of the p90 tokens. The gate
now reads exactly what ranking reads.

## Context concatenation was tried and rejected

The other half of the idea was to summarise recent conversation into the query rather
than embedding the prompt alone. Hooks can do this: `transcript_path` is supplied on
every event and the transcript holds the user turns.

Concatenating the previous two turns raises recall on labelled prompts (10/12 → 12/12
inside the gate) but raises unwanted firing by more (37/53 → 44/53), and the mean
distance barely separates: 0.523 for should-fire against 0.610 for should-be-quiet.

Worse, it drifts. Retrieval starts answering the *conversation* rather than the
request:

    "do 1 and 2 and 3. make it safe only…"
       alone    academy-guide, skill-check, pdf, writing-skills
       context  algorithmic-art, loop-me, wizard, slack-gif-creator

Raw concatenation dilutes the current intent with whatever was being discussed. A
genuine *summary* might not, but producing one costs a model call on the prompt path,
which breaks the rule that the hook must never block the prompt. Left unbuilt
deliberately.

## What did not change

The gate still exists, and silence is still the common case: `yes continue`,
`what is 2 + 2` and `check Work/qag-candi-bank-changes.md` all produce nothing. A
shortlist of eight plausible-but-wrong skills on every prompt would be the same
failure as before wearing a different hat — the looser gate is 0.66, not infinity.


## Why the registry is not ten times bigger

The obvious next move is to import the rest of the community catalogue — 1,909
canonical skills against the 191 installed. Measured, it makes the shortlist worse:

| corpus | top-1 | top-3 | right skill anywhere in the 8 |
|---|---|---|---|
| 98 skills | 11/13 | 13/13 | 13/13 |
| 1,909 skills (gate 0.54, auto-scaled) | 3/13 | 5/13 | 8/13 |
| 1,909 skills (gate 0.72, wide open) | 4/13 | 7/13 | 12/13 |

Widening the gate recovers *presence* — at 0.72 the right skill is in the shortlist
12 times out of 13 — but not *position*, and it fires on half the noise prompts to do
it. Ranking is what collapses.

The cause is near-duplicates. A catalogue aggregated from every author on GitHub
holds a dozen skills about debugging, a dozen about API design, a dozen about
testing, all describing the same work in slightly different words. Separating them is
precisely what a 384-dimension sentence embedding is worst at, and no gate setting
helps because the competitors sit at the same distance as the answer.

This is the same lesson as `arm-roles.md` arriving a third time: the registry earns
its keep in the low hundreds, curated to one person's actual work. Deduplicating the
catalogue before import — `cmv skills dupes` already finds exact content matches — is
the one change that might move this, and it is untested.

## Two weeks of the real log

The shortlist framing was measured on labelled prompts before it shipped. The hint
log then recorded 181 real prompts across 17 projects (Aug 20 – Sep 1, 2026), and they
showed three things the labelled set could not.

**Every fire was 8 entries.** The gate read only the nearest skill's distance; once it
opened, the list was padded to the limit from whatever fusion returned, including
lexical-only hits with no vector match at all. 124 of 124 fires were the full 8.

**Seven skills were in 94% of shortlists.** `academy-guide` (61 fires), `claude-api`
(57), `loop-me` (39), `using-agent-skills`, `discernment-nudge`, `wayfinder`,
`to-spec`. Their descriptions are about Claude, agents, skills and plans, which is
what every prompt in a Claude Code session is also about.

**A fifth of the input was not a prompt.** Task notifications, pasted tracebacks and
log lines: 35 of 181, and 26 of those fired. `continue` fired every time it appeared.

And the outcome measure: 3 loads via `get_skill` in the period, one of which was not
in the preceding shortlist. Roughly one shortlist in forty led anywhere.

### Three changes, one probe set

Each change is independent and switchable. Measured on the live 191-skill registry
with 16 positive prompts (each with a wanted skill) and 12 negatives, half of them
lifted verbatim from the log.

| policy | top-1 | in list | entries per positive | negatives firing | entries on negatives | hub entries |
|---|---|---|---|---|---|---|
| before | 14/16 | 16/16 | 8.0 | 5/12 | 40 | 18/168 |
| entry gate + hub weights + prompt filter | 13/16 | 16/16 | 3.9 | 4/12 | 19 | 2/81 |

*Entry gate.* Each candidate must sit at or under the same distance the gate reads,
not just the nearest one (`entryGate` in `decideHints`). A spreadsheet prompt now
yields `xlsx` alone; a kubernetes prompt yields `kubernetes-deployment` alone. On
the 19-skill eval corpus this costs one top-3 case ("explain this in plain english"
→ `what-the` sits just outside the 0.78 gate there) and gains one top-1.

*Hub weights.* Inverse document frequency with the log as the corpus: a skill's rank
score is multiplied by `1 − share`, where share is the fraction of fired shortlists
it appeared in, floored at 0.1 and applied only once the log holds 30 fires
(`hubShares` in `skills/hint-log.ts`). Fusion order is unchanged; the reorder happens
after. The worker re-reads the log at most once a minute. `cmv skills hubs` prints
the table; `CMV_HUB_DEMOTE=off` disables it. The one top-1 regression above is this:
`api-endpoint-builder` edges `python-fastapi-development` on a FastAPI prompt because
the latter had fired more.

*Prompt filter.* A leading system tag, an opening line that is program output, or a
single word — refused in the hook before the round trip, and again in the worker
(`skills/prompt-filter.ts`). Human sentences about errors still pass.

### Conversion, from now on

Every `get_skill` call is now appended to `fetches.jsonl` beside the decisions, and
`cmv log` reports the join in both directions: shortlists followed by a load of a
skill they named within 30 minutes, and loads that a shortlist preceded. That is the
number every tuning decision above should have been made against, and from here on
it can be.

### What the first honest reading showed

The first `cmv log` after that change said `2 of 168 shortlists led to a load within
30 min`, and it was read as a ranking problem. It was not one, or not yet:

- The registry had recorded **3 loads in its lifetime**, all before Sep 1, none since
  the load log shipped. The "2 conversions" were one load credited to two overlapping
  shortlists. The denominator ran from Aug 18.
- The block said "load one with `get_skill`". The tool the model has is
  `mcp__cmv__get_skill`, and Claude Code keeps MCP tools out of the active list until a
  `ToolSearch` call loads them. The block named nothing the model could call, and
  hedged three times before the list.

So three things changed before any ranking knob did. The preamble names the tool by
its full identifier and spells out the ToolSearch step, with one condition instead of
three hedges (`renderHintBlock`). Conversion counts from a write-once
`fetch_log_since` marker in the `meta` table, set by the first load-capable process
to start, so numerator and denominator cover the same period; the headline is loads
that a shortlist named first, which credits each load once; and `cmv skills pull` and
`cmv skills show` write to the same log with a `via` field. The old backfill from
`last_fetched_at` is gone: its dates all predate the marker, and its duplicate check
compared two separate clock reads. `/context` will still not list registry skills —
they are not harness-registered by design — so `CMV_HINT_SHOW=1` shows the block and a
status line instead.

### The first live test, and two more changes

The first prompt sent against the new block — "when should i really create an agentic
system" — loaded `agent-architecture`. Through Claude Code's own Skill tool, not
`mcp__cmv__get_skill`: that skill lives in `~/.claude/skills` as well as the registry,
and the native door is cheaper. The load log recorded nothing. So a `PostToolUse` hook
on the Skill tool now posts the name to the worker's `/loaded` route, which records a
load with `via: skill` when the name is in the registry. It adds nothing to context.

The same shortlist showed the entry gate's blind spot. Real distances on the live
registry:

    when should i really create an agentic system      gate 0.658
      agent-architecture 0.289   agentic-actions-auditor 0.434   context-engineering 0.524
      hierarchical-agent-memory 0.580   wizard 0.610   architecture 0.611
      claude-api 0.631   algorithmic-art 0.643

    set up git hooks and a pre-push check for this repo
      git-hooks-automation 0.368 … using-git-worktrees 0.566   (eight skills, all git)

Every entry in both lists clears the gate. But the first has a leader 0.3 ahead of the
filler, and the second has no leader at all — and an absolute gate cannot tell those
apart. So entries must now also sit within a **margin of 0.25** of the nearest skill
(`DEFAULT_HINT_MARGIN`, `CMV_SKILL_HINT_MARGIN`). The agentic list becomes three; the
git list stays eight; the two labelled evals are unchanged, because the wanted skill
is the leader or close to it. `cmv skills why` prints the cutoff when it is below the
gate.
