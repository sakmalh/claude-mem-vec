# Hint threshold calibration

`CMV_SKILL_HINT_THRESHOLD` decides when a stored skill is surfaced to the model.
It was measured against the 19 bundled claude-mem skills rather than guessed.

## Measurement

Minimum cosine distance from the prompt to any skill's `name + description`:

| Prompt | min distance | class |
|---|---|---|
| turn this report into slides | 0.433 | relevant |
| review this UI against good design principles | 0.435 | relevant |
| plan out how to implement this feature | 0.592 | relevant |
| keep checking the PR until CI passes | 0.679 | relevant |
| did we already solve this last week? | 0.745 | relevant |
| print hello world | 0.824 | unrelated |
| what is 2 + 2 | 0.896 | unrelated |
| is the sky blue | 0.927 | unrelated |
| rename this variable to userId | 0.948 | unrelated |
| add a trailing comma here | 0.976 | unrelated |

The classes separate cleanly: relevant tops out at 0.745, unrelated bottoms out at
0.824. **The gate is 0.78**, near the midpoint.

This supersedes the plan's proposed 0.35 *similarity* floor, which would have
suppressed almost every true match — a good match on this model scores ~0.25
similarity, not 0.35.

## The lexical arm cannot be part of the gate

Measured alongside: the FTS5 arm returned 5/5 hits for *every* probe, relevant or
not, because common words ("this", "the", "a") appear in most descriptions. An
earlier version let any lexical hit bypass the distance gate, which produced a hint
on literally every prompt:

    "what is 2 + 2"              -> how-it-works, design-is, mode-creator
    "add a trailing comma here"  -> pathfinder, timeline-report, wowerpoint

So `maxDistance` is a strict gate: a hint requires a vector hit within the
threshold, and lexical-only hits are dropped. Recall-oriented search
(`searchObservations`) leaves `maxDistance` unset and keeps lexical wins, which is
what makes identifier-heavy queries work there.

## Result

Against 10 held-out prompts with a known expected skill: **top-1 8/10, top-3 9/10**,
with **zero hints** on three deliberately unrelated prompts.

The single miss is "explain this in plain english for me", which returns
`how-it-works` instead of `what-the` — two explainer skills whose descriptions
genuinely overlap.

## Retuning

`cmv skills why "<prompt>"` prints per-skill scores and distances. Re-run this
calibration after changing the embedding model; the numbers are model-specific.

## The threshold is not a constant

Everything above was measured on 19 skills. At 191 it stops working, and not by a
little: replayed against 35 real prompts from `hints.jsonl`, a fixed 0.78 gate fired
on **26 of them**, including `"yes continue"`, `"check Work/qag-candi-bank-changes.md"`
and `"try again cause i added some skills that may help"`.

The reason is structural rather than a bad constant. The gate reads the distance to
the *nearest* skill, and the minimum over N draws from a fixed distribution falls as
N grows. Nothing about a prompt changed; the registry got denser, so every prompt
found something closer. A gate calibrated on a small registry quietly becomes no gate
at all on a large one.

### Measured on the real prompt log

35 logged prompts, hand-labelled for whether any stored skill genuinely helps:

| gate | fires | true positives | false positives |
|---|---|---|---|
| 0.78 (calibrated at 19) | 26 | 10/12 | **16/23** |
| 0.68 | 18 | 10/12 | 8/23 |
| **0.62** | **12** | **10/12** | **2/23** |
| 0.58 | 9 | 8/12 | 1/23 |
| 0.55 | 6 | 6/12 | 0/23 |

0.62 removes fourteen of the sixteen false positives without losing a single true
positive. Below it, recall falls away fast.

Margin-based and agreement-based gates were tried first and both lost to a plain
threshold — `(d₁₀ − d₁) ≥ 0.08` scored 7/12 true against 14/23 false, and requiring
the lexical arm to corroborate scored 6/12 against 13/23. The distributions overlap
too much for either signal to separate them.

### Why it scales instead of being retuned

0.62 is not portable either: on the original 19-skill corpus it drops recall to
**5/10**, because genuine matches there sit at 0.62–0.78. Two measured points, one
constant each, no constant serving both.

`maxDistanceFor(n)` in `skills/hints.ts` interpolates log-linearly between them,
anchored at the calibration point rather than fitted:

    t(n) = 0.78 − 0.12 × log₁₀(n / 19)      clamped to [0.45, 0.85]

| registry | gate |
|---|---|
| 19 skills | 0.780 |
| 98 skills | 0.695 |
| 191 skills | 0.660 |
| 2,000 skills | 0.538 |

`CMV_SKILL_HINT_THRESHOLD` overrides it with a fixed number when you want one.

### What it costs

A tighter gate abstains on real matches too. At 98 skills the routing eval drops from
13/13 to 11/13 top-3 — `"this bug only reproduces in production"` and `"pick a
typeface and colour system for this ui"` now stay silent rather than hint.

That is the intended direction of the trade. A missed hint costs one prompt; a
catalogue that interrupts `"yes continue"` costs the user's attention permanently,
and after that the hints are noise whether or not they are correct.


## Retuned once more when the block became a shortlist

The 0.62 measured above was the right number while the block named the three skills
the model was expected to act on: it cut false positives from 16 to 2 with no true
positive lost, and precision was the whole objective.

The block is now a shortlist the model filters (`shortlist.md`), so a near miss costs
tokens rather than a wrong action, and the slope was re-tuned for recall — 0.16 to
0.12 per decade, putting 191 skills at **0.66** instead of 0.62. Measured there:
recall 10/14 against 7/14, for 54 median tokens.

The gate signal changed with it. It briefly read only the whole-description chunk;
under the recall objective chunk-minimum dominates at every threshold, so gate and
ranker now read the same number. The `+`/`-` marks in `cmv skills why` were quietly
lying while those two disagreed — `xlsx` showed as inside the gate at 0.6239 on a
prompt that produced no hints at all.

Both numbers stay corpus-size dependent and both stay measured; the anchor at 19
skills is unchanged, so the small-corpus behaviour is exactly as first calibrated.
