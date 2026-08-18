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
hint; the lexical arm decides **what** to hint. That scores 10/10 with no false
positives — better than fusion on both axes at once.

This is the same lesson as the Part B gate, arriving from the other direction:
blending a strong signal with a weak one degrades the strong one. In Part B there
was no way to split the jobs, so hybrid simply lost. Here there is.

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
