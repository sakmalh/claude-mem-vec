# Retrieval evaluation — and a correction

This is the go/no-go gate for Part B (the memory pipeline). It is documented in
full, including the parts that went against the project's premise.

## Two methodology errors, both found the hard way

### 1. The corpus contained records of the experiment

The eval imports observations captured by claude-mem. But claude-mem was *running*
while this retrieval system was being designed, so it recorded 112 observations
about that work — under projects `claude-mem-mongo` and `claude-mem-vec` — including
one titled:

> Hybrid lexical+vector retrieval measured against 972-observation corpus

With those rows present, **both** the baseline and the hybrid "passed" every query,
because each query matched a description of the experiment rather than a real
answer. Textbook leakage, and it produced a flattering 4/4 for both arms.

The eval now drops those projects before measuring. Clean corpus: **1006
observations**.

### 2. The ground truth was too loose

The first version scored a hit with broad markers like `/schema/i`. That "passed"
on a row titled *"HPD violations dataset schema confirmed via Socrata metadata"* —
unrelated to the query "schema drift". Ground truth is now a specific known
observation per query, verified by hand against the corpus.

## The correction to the project's premise

The original motivation, measured early and by eye, was:

> "schema drift" → wrong: returns "wellness status computation", "streaming event
> applier". FTS5 fails on paraphrase.

That judgement was formed by reading the top-3 titles and deciding they looked
irrelevant. Measured properly against ground truth, **FTS5 ranks the correct answer
at position 2** for "schema drift". The baseline was better than credited, and the
claim that motivated the memory half of this project was overstated.

## Measured arm behaviour (1006 observations, all-MiniLM-L6-v2)

| Query | Truth rank, lexical arm | Truth rank, vector arm |
|---|---|---|
| `schema drift` | **2** | >100 |
| `why did saving break` | >100 | 92 (distance 0.775) |

Two things follow.

**The embedding model is the bottleneck, not the architecture.** all-MiniLM-L6-v2
puts the correct answer beyond rank 100 for a query its lexical counterpart answers
at rank 2. On this corpus — dense with identifiers like `MongoInterviewApplicant`,
`FieldDoesNotExist`, `.save()` — the model contributes little.

**Equal-weight RRF lets a weak arm outvote a strong one.** With `1/(60+rank)` per
arm, a lexical hit at rank 2 scores 0.0161 while *any* vector hit at ranks 1–5
scores 0.0164–0.0154. So five semantically mediocre vector rows displace the correct
lexical answer out of the top 5. Fusing a good arm with a bad one produced a result
worse than the good arm alone: **FTS5 3/4, hybrid 2/4.**

## Status

The gate as written — "hybrid must beat the baseline without regressing it" — is
**failing**. Per the plan, that means Part B is not justified on this evidence and
the honest fallback is to keep claude-mem for memory.

### Embedding model comparison

`all-MiniLM-L6-v2` was chosen for size, not retrieval quality, so all three
candidates were re-indexed over the full clean corpus and scored on the same ground
truth. Rank of the correct observation:

| Query | all-MiniLM-L6-v2 | bge-small-en-v1.5 | gte-small | FTS5 |
|---|---|---|---|---|
| `crash loading documents` | 1 | 1 | 1 | 1 |
| `why did saving break` | 92 | 13 | **7** | >100 |
| `schema drift` | 114 | 528 | 200 | **2** |
| index 1006 rows | 89 s | 174 s | 185 s | — |

`gte-small` is decisively better on `why did saving break` (92 → 7), the query the
lexical arm cannot answer at all. No model helps on `schema drift`, where the
lexical arm is already excellent.

That is exactly the complementarity hybrid retrieval exists to exploit: each query
is answered well by one arm and badly by the other, and no single arm answers both.
The failure is therefore in the **fusion**, not the arms — equal-weight RRF scores a
rank-1 hit in a useless arm identically to a rank-1 hit in a confident one, so the
noisy arm displaces the correct answer out of the top 5.

### Fusion comparison — the gate fails

Six strategies, same ground truth, same corpus, `gte-small` as the vector arm.
"Truth in top-5?"

| strategy | crash | version | schema drift | why saving broke | total |
|---|---|---|---|---|---|
| **lexical only (baseline)** | Y | Y | **Y** | . | **3/4** |
| RRF k=60 (shipped) | Y | Y | . | . | 2/4 |
| RRF k=10 | Y | Y | . | . | 2/4 |
| RRF k=60, vec weighted by (1-dist) | Y | Y | . | . | 2/4 |
| RRF k=10, vec weighted by (1-dist) | Y | Y | . | . | 2/4 |
| score fusion (sim + normalised BM25) | Y | Y | . | . | 2/4 |

Every fusion strategy loses to the lexical baseline, and all of them lose the same
query - `schema drift`, which lexical alone answers at rank 2. Rank weighting,
distance weighting, and pure score fusion all fail the same way.

The arithmetic is unforgiving. On `why did saving break` the vector arm holds truth
at rank 7 while all 50 lexical candidates are wrong. Under RRF k=10 that is
`1/(10+7) = 0.059` against `1/(10+1) = 0.091` for the top lexical row, so six
irrelevant lexical rows still outrank the one correct vector row. Downweighting the
vector arm by distance makes it worse; upweighting it enough to win would sacrifice
`schema drift`, where the same arm holds truth beyond rank 100.

**Verdict: the Part B gate fails.** Hybrid retrieval does not beat FTS5 on this
corpus, so the memory pipeline is not justified. Per the plan, Part B stops here and
claude-mem keeps the memory job.

### How much to trust this

Four queries is a thin sample, and one of them (`why did saving break`) discriminates
nothing because no strategy answers it. The real evidence is a single query plus an
understood mechanism: fusion demonstrably destroys a correct lexical answer, and the
cause - a vector arm holding truth beyond rank 100 while contributing confident-looking
noise in its top 5 - is measured, not inferred.

What would change the verdict:
- **A stronger embedding model.** All three candidates here are small local models.
  A hosted embedding model (Voyage, OpenAI) is a different quality tier, at the cost
  of an API key and sending observation text off-machine.
- **A reranker** over the union of both arms, instead of score fusion.
- **A larger, hand-labelled query set.** Twenty-plus queries would turn this from a
  directional result into a measurement.

This corpus is also unusually identifier-dense - `MongoInterviewApplicant`,
`FieldDoesNotExist`, `.save()` - which is exactly where lexical search is strongest
and small embedding models are weakest. A prose-heavy corpus could well invert it.

Note that none of this affects **Part A**. The skill registry matches short prompts
against short curated descriptions — a very different task from searching dense
technical prose — and it measures top-1 8/10, top-3 9/10 with zero false positives.
