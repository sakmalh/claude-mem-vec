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
