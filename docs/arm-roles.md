# Which arm does which job

Part B's gate showed RRF fusion losing to lexical-only on observations. Rather than
assume Part A was fine, the same measurement was run on skill routing: 10 prompts
with a known expected skill, 3 deliberately unrelated prompts, 19 real skills.

## Measured

| arm | top-1 | top-3 | fires on unrelated prompts |
|---|---|---|---|
| lexical (BM25) | **10/10** | 10/10 | **3/3** |
| vector (all-MiniLM-L6-v2) | 7/10 | 9/10 | **0/3** |
| RRF fusion | 8/10 | 10/10 | 0/3 |
| **lexical rank + vector gate** | **10/10** | **10/10** | **0/3** |

Each arm is excellent at exactly one job and poor at the other:

- **Lexical ranks perfectly but cannot abstain.** FTS5 returns a match for almost
  any prompt — 5/5 hits for "what is 2 + 2" — because common words appear in most
  descriptions. It has no notion of "nothing here is relevant".
- **Vector abstains perfectly but ranks worse.** An absolute cosine distance gives a
  real "no good match" signal, but the ordering among genuine matches is weaker.
- **Fusion is worse than either at its own job.** RRF blends the ordering of a strong
  ranker with a weak one and lands in between: 8/10, below lexical's 10/10.

## Consequence

The two jobs are separated instead of fused. The vector arm decides **whether** to
hint; the lexical arm decides **what** to hint.

## Re-measured at 105 skills

The table above is a 19-skill measurement, and the ranking half of it does not
survive the registry growing. Re-run with 105 skills from five unrelated authors
(anthropics/skills, obra/superpowers, addyosmani/agent-skills, mattpocock/skills,
kepano/obsidian-skills) over 24 labelled prompts, the order inverts:

| arm | top-1 | top-3 |
|---|---|---|
| lexical (BM25) | 11/24 | 16/24 |
| vector | 13/24 | 17/24 |
| **RRF fusion** | **14/24** | **18/24** |

BM25 degrades because term overlap stops being evidence once a hundred descriptions
compete for the same common words: "make me a spreadsheet of the quarterly numbers"
ranked `slack-gif-creator` above `xlsx`, and "the page takes four seconds to paint"
ranked `defuddle` above `performance-optimization`. Neither shares a topic with the
prompt; both share vocabulary. The vector arm has no such failure, so fusing the two
recovers what BM25 alone throws away.

The gate is unaffected — it was always vector-only, and stays that way.

### The trade this makes

Fusion is not free. It costs two points on the small corpus, where BM25 was perfect:

| corpus | lexical rank | RRF rank |
|---|---|---|
| 19 skills | top-1 10/10 | top-1 8/10 |
| 105 skills | top-1 11/24 | top-1 14/24 |

Ranking is therefore corpus-size dependent, and the earlier conclusion was not wrong
so much as measured at one size. RRF is chosen because a registry that only holds 19
skills does not need this project at all — the whole point is the case where there are
too many skills to keep in context, which is exactly where BM25 falls apart.

Both sizes stay measured: `test/eval/skill-routing.test.ts` for 19,
`test/eval/skill-routing-scale.test.ts` for the large corpus.

## Where fusion stops helping

RRF buys headroom, not immunity. Running the same 13 labelled prompts against a
6,426-skill corpus — sickn33/agentic-awesome-skills imported whole, duplicated
plugin copies included — collapses it:

| corpus | top-1 | top-3 |
|---|---|---|
| 98 skills (five curated repos) | 11/13 | 13/13 |
| 6,426 skills (whole catalogue) | 4/13 | 9/13 |

The gate still abstains correctly at that size; it is ranking that fails, because a
catalogue assembled from every author on GitHub contains a dozen plausible neighbours
for any prompt and no signal distinguishes them.

The practical consequence is that *curation is not optional*. A registry earns its
keep somewhere in the low hundreds, filtered to what its owner actually works on. A
bulk import of everything available is a measurably worse registry than a tenth of it
chosen deliberately — which is the reverse of how a skill catalogue is usually sold.

This is *not* the Part B lesson repeating. There, blending a strong signal with a weak
one degraded the strong one. Here neither arm is strong at scale, and fusion beats both.

## Thresholds are model-specific

On the *same* task, the two models' distance scales are not comparable:

| model | distance on unrelated prompts |
|---|---|
| all-MiniLM-L6-v2 | 0.896, 0.929, 0.969 |
| gte-small | 0.225, 0.232, 0.205 |

A 0.78 gate is well-placed for the first and meaningless for the second. Part A
therefore stays on all-MiniLM-L6-v2, which is also the smaller and faster model, and
`DEFAULT_MAX_DISTANCE` must be recalibrated with `cmv skills why` before any model
change.


## The retrieval key: one vector per skill was the bigger problem

Everything above tunes *which arm ranks*. It took a user complaint — "for ideas it
gives non related ones" — to expose that the arms were being fed a bad key.

A description is not one idea. It is a summary plus a list of trigger conditions
("Use when...", "Triggers on 'ideate'..."). Averaging that into one 384-dimension
point blurs every trigger into the mean, and the mean is close to nothing in
particular. Measured directly: from `"can u give me some ideas for this hackathon"`,
`skyvern-browser-automation` sat at 0.641 while `idea-refine` sat at 0.881. The word
"hackathon" dominated; the intent did not survive the average.

Indexing each sentence separately and scoring a skill by its **closest** chunk, over
12 real prompts against 191 skills:

| retrieval key | top-1 | top-3 |
|---|---|---|
| one vector per skill | 5/12 | 9/12 |
| **one vector per sentence, min distance** | **9/12** | **12/12** |

It also lifted the 19-skill routing eval from top-1 8/10 to 9/10 — chunking helps the
small corpus too, which the arm-choice tuning above never did.

### The gate must not use it

Chunk-min pulls *every* skill closer to *every* prompt, noise included. Swapping the
gate onto the same signal took false positives from 2/25 to 8/25 at an unchanged
threshold. So the two signals are split again, the same way gating and ranking were:

- **gate** reads chunk 0 only — the whole description, byte-identical to the old
  single key, so the threshold calibration carries over unchanged
- **ranking** reads every chunk and takes the minimum

A disjunction ("open the gate if any single trigger matches very strongly") was
measured and dropped: at every cutoff from 0.40 to 0.55 it recovered at most one true
positive and no configuration beat the plain whole-description gate.

### What this does not fix

Retrieval cannot find intent the description never states. `brainstorming` reads
"You MUST use this before any creative work" and never contains the word *idea*, so
`"give me ideas for what to build"` reaches it at 0.580 — third, behind `prototype`
and `loop-me`. That is the text doing what the text says. The fix for those is editing
the skill's description, not the ranker.
