# Security

The registry stores instructions Claude will follow, so it is a trust boundary
rather than a cache. The threat model and the eight findings it produced are in
[`docs/security.md`](docs/security.md); this file covers reporting and the
dependency posture.

## Reporting a vulnerability

Open a GitHub issue for anything low-risk. For something exploitable against a
shared registry, email the maintainer rather than filing publicly.

## Known dependency advisories

`npm audit` currently reports **4 high-severity advisories**, all transitive
through `@huggingface/transformers` (the embedding model runtime). None is
reachable in this project's usage, and there is no upstream fix — 4.2.0 is the
latest release. The assessment, so you don't have to redo it:

| Advisory | Path | Reachable here? |
|---|---|---|
| `sharp` — libvips CVEs | `@huggingface/transformers → sharp` | **No.** `sharp` is transformers.js's *image* pipeline. This project runs text feature-extraction only. Verified empirically: after a full embed call, neither `sharp` nor `libvips` appears in `process.moduleLoadList`. |
| `adm-zip` — crafted ZIP causes a 4 GB allocation | `@huggingface/transformers → onnxruntime-node → adm-zip` | **Not in the request path.** `adm-zip` extracts onnxruntime's own release artifacts at install time. It never processes user input, registry content, or anything fetched at runtime. |

Two of the four rows are the parent packages re-reported because of the children
above, so this is two distinct issues, not four.

**How to re-verify** rather than taking the table on faith:

```bash
npm audit --omit=dev            # see the current advisories
npm ls sharp adm-zip            # confirm they are still transitive-only
```

To check `sharp` is still unreachable after a dependency bump:

```bash
node --input-type=module -e "
  import { LocalEmbeddingProvider } from './src/embed/local.ts';
  await new LocalEmbeddingProvider().embed(['probe']);
  console.log('sharp loaded:', [...process.moduleLoadList].some(m => /sharp|vips/i.test(m)));
"
```

If that prints `true`, the assessment above no longer holds and the advisory
becomes live.

## What the tests actually cover

63 of the 167 tests are security regression tests, in `test/security/`. They were
each checked against a deliberately broken implementation first — a naive
`path.includes('..')` guard misses 6 of the 8 hostile paths in the traversal
suite, which is how you know the assertions do work rather than restate the fix.

The controls they cover:

- **Path traversal** — validated at push *and* at pull, because a shared registry
  or a restored backup can introduce rows this process never checked.
- **Prompt injection through the hint block** — control characters, bidi
  overrides, length caps, and the block fence itself (a description carrying a
  literal `</available-skills>` would otherwise end the untrusted-data frame
  early).
- **Silent skill updates** — a changed body is refused, and the refusal names
  `cmv skills diff` so the change can actually be reviewed before `--force`.
- **Worker authentication** — a `0600` token, plus `Origin` and `Host` checks
  that close DNS rebinding against the localhost daemon.
- **FTS5 query injection** — every search term is emitted as a quoted literal, so
  no operator survives into `MATCH`.
- **Secret redaction** — API keys, JWTs, PEM blocks and credential URLs are
  removed before storage, and `.env` / `*.pem` / credential files are skipped.
- **Native extension loading** — the `sqlite-vec` path comes from the resolved
  package and can never be supplied by config; the loader is closed immediately
  after.
- **Resource caps** — body, per-file, total-registry, file-count and request-body
  limits.
