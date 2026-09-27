# Mid-turn hints: what works, and what was measured and dropped

The prompt hook only sees the opening message. "Finish the deck" says nothing about
PowerPoint until three tool calls later, when a `.pptx` is actually being written. A
`PostToolUseFailure` hook reads the work itself to close that gap.

The first version read file writes as well as commands. It was wrong, and the way it
was wrong is worth keeping.

## It never fired, and the tests could not tell

Everything below was measured by sending strings straight to `activityQuery` and to
the worker's `/activity` endpoint. All of it held. None of it ran in a real session for
thirteen days, and the hint log — the only place that would show it — had no mid-turn
entry outside the day it was built.

The hook was registered on `PostToolUse`. Claude Code runs that event only when a tool
*succeeds*; its input carries `tool_response`, which for Bash is an object with
`stdout` and `stderr`. A failed tool goes to a different event, `PostToolUseFailure`,
whose input carries `error` (text beginning `Exit code N`), `is_interrupt` and the
same `tool_input`. Both accept `hookSpecificOutput.additionalContext`, and the
`matcher: "Bash"` form is the same for both. The hook read `tool_response` as a
string, so on the one event it was wired to it saw an object and sent nothing, and
on the event that carried failures it was not registered at all.

The tempting fix — read `stdout` and `stderr` out of the success object — was tried
first and produced the opposite defect within minutes: a hint for a command that had
succeeded and merely printed "merge conflict" in a docstring. The error-marker regex
that separates failures from noise is only sound when the input is already known to be
a failure.

So the contract is now: a `PostToolUseFailure` event yields its `error` text; a
`PostToolUse` event yields nothing unless `tool_response` arrives as a string, which
is the legacy shape and no longer occurs. The regression test runs Claude Code's
actual payloads for both events through the bundled hook against a fake worker,
including a success whose stdout is full of error vocabulary
(`test/integration/activity-hook.test.ts`). Verified against the live worker on the
same payloads: `pytest` failure → `python-testing-patterns`; rebase conflict →
`resolving-merge-conflicts`; `ls /nope` → silent; success with "error" in stdout →
silent; the same failure twice in a session → silent the second time.

The numbers below stand, but they are still synthetic. The first real ones will come
from `cmv log` after a few days on the corrected event.

## File writes carry no separable signal

The question a mid-turn gate must answer is not *"is there a relevant skill"* — there
almost always is — but *"is this work unusual enough that a skill adds something"*.
Six signals were measured against 10 file writes that should hint and 8–10 routine
ones that should not.

| signal | result |
|---|---|
| absolute vector distance | positives 0.276–0.678, negatives 0.344–0.712 — fully overlapping |
| top-2 margin (d₂ − d₁) | best TP 8/9, FP 6/8 |
| top-5 spread (d₅ − d₁) | best TP 8/9, FP 5/8 |
| skill breadth (distance to a generic query sample) | TP 9/9, FP 8/8 — no discrimination at all |
| BM25 over distinctive tokens | TP 8/10, FP 8/10 |
| token document frequency in the registry | TP 6/10, FP 5/10 |

The failure is structural rather than a tuning problem. Every file write is "writing
some kind of code", and in a 191-skill registry there is always a skill about writing
that kind of code. Editing `src/types.ts` lands on `typescript-pro` at **0.344** —
nearer than most genuine matches, and not remotely worth an interruption.

Document frequency looked promising and is the clearest illustration of why the whole
family fails. A token matching exactly one skill is usually a coincidence, not
ownership: `glsl` → `threejs-shaders` is real, but `ts` → `setup-ts-deep-modules`,
`routes` → `hierarchical-agent-memory` and `package` → `setup-ts-deep-modules` are
accidents of wording that fire on every TypeScript file in the repo.

### Query quality was not the problem either

Before concluding, the query itself was rebuilt. Replacing the raw
`editing /tmp/water.glsl` + source dump with a generated natural-language
restatement — `writing a GLSL shader water` — moved distances a long way:

| query | `threejs-shaders` | `kubernetes-deployment` | `sql-optimization-patterns` |
|---|---|---|---|
| raw path + code | 0.854 | 0.820 | 0.730 |
| generated restatement | 0.678 | 0.638 | 0.570 |

Better queries, and still no separation — because the negatives improved by the same
amount. Editing `src/types.ts` produces a *better* match, not a worse one.

## Command failures do separate

A failed command is a different kind of event. The error text is prose carrying
domain vocabulary, and it marks a moment where something is actually stuck.

Measured on 8 failures a stored skill can help with and 6 operator errors:

| gate | true positives | false positives |
|---|---|---|
| 0.62 (the prompt gate) | 4/8 | **0/6** |
| 0.66 | 4/8 | **0/6** |
| 0.70 | 4/8 | 1/6 |
| 0.80 | 6/8 | 4/6 |

Zero false positives, and the right skill ranked *first* in every hit:

    pytest -> AssertionError            -> python-testing-patterns   0.356
    git rebase -> CONFLICT              -> resolving-merge-conflicts 0.389
    vercel -> Module not found          -> vercel-deployment         0.469
    npm run typecheck -> error TS2345   -> typescript-pro            0.607

The prompt gate is already the right threshold, so the failure path needs no constant
of its own — the first time in this codebase a calibration has transferred unchanged.

### Operator errors are excluded by pattern, not by distance

`command not found`, `Permission denied`, `No such file`, `Directory not empty` are
the bulk of what a shell produces on a bad day and no skill helps with any of them.
They are filtered by name in `skills/activity.ts` rather than left to the gate,
because they are a closed set and matching them is exact where the gate is
probabilistic.

## What this costs

Half the genuine failures still miss — `docker build` failing lands
`kubernetes-deployment` at rank 1 but distance 0.812, outside the gate. Raising it to
catch them takes false positives from 0 to 4 in six, which is the trade the whole
project exists to refuse.
