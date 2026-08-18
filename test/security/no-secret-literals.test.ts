import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SKIP = new Set(['node_modules', '.git', 'dist', 'spike']);

/**
 * Patterns that public secret scanners match. Test fixtures that need a realistic
 * shape must assemble it at runtime (see redact.test.ts) — a literal here becomes a
 * repository-wide alert the moment it is pushed, which is exactly what happened to
 * an earlier version of the redaction fixtures.
 */
const SCANNABLE: ReadonlyArray<readonly [string, RegExp]> = [
  ['google-api-key', /AIza[A-Za-z0-9_-]{35}/],
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /sk-(?:proj-)?[A-Za-z0-9_-]{26,}/],
  ['github-token', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ['slack-token', /xox[abprs]-[0-9]{10,}-[A-Za-z0-9]{10,}/],
  ['aws-access-key', /(?:AKIA|ASIA)[A-Z0-9]{16}/],
  ['jwt', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./],
  ['pem-private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) { yield* sourceFiles(full); continue; }
    if (/\.(ts|mjs|js|json|md|ya?ml)$/.test(entry) && entry !== 'package-lock.json') yield full;
  }
}

test('no file contains a literal that trips a secret scanner', () => {
  const findings: string[] = [];
  for (const file of sourceFiles(ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const [name, pattern] of SCANNABLE) {
      // This test file necessarily contains the detection patterns themselves.
      if (file.endsWith('no-secret-literals.test.ts')) continue;
      const m = pattern.exec(text);
      if (m) findings.push(`${file.slice(ROOT.length)}: ${name} (${m[0].slice(0, 12)}...)`);
    }
  }
  assert.deepEqual(findings, [], `secret-shaped literals found:\n${findings.join('\n')}`);
});
