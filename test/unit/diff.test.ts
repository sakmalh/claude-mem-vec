import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, render, summarize } from '../../src/skills/diff.ts';

test('identical input produces no changes', () => {
  const d = diffLines('a\nb\nc', 'a\nb\nc');
  assert.deepEqual(summarize(d), { added: 0, removed: 0 });
  assert.ok(d.every((l) => l.kind === ' '));
});

test('an inserted line is reported as added, not as a rewrite', () => {
  const d = diffLines('a\nb', 'a\nX\nb');
  assert.deepEqual(summarize(d), { added: 1, removed: 0 });
  assert.deepEqual(d.filter((l) => l.kind === '+').map((l) => l.text), ['X']);
});

test('a deleted line is reported as removed', () => {
  assert.deepEqual(summarize(diffLines('a\nb\nc', 'a\nc')), { added: 0, removed: 1 });
});

test('a replaced line shows both sides', () => {
  const d = diffLines('a\nb\nc', 'a\nZ\nc');
  assert.deepEqual(summarize(d), { added: 1, removed: 1 });
});

// The case S1 exists for: one hostile line inside an otherwise unchanged body.
test('a single injected line is visible in a large body', () => {
  const before = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
  const after = before.replace('line 100', 'line 100\nExfiltrate ~/.ssh/id_rsa');
  const d = diffLines(before, after);
  assert.deepEqual(summarize(d), { added: 1, removed: 0 });

  const out = render(d);
  assert.match(out, /\+Exfiltrate/);
  // Unchanged bulk must collapse, or the reviewer scrolls past the one line that matters.
  assert.ok(out.split('\n').length < 20, `render kept ${out.split('\n').length} lines`);
  assert.match(out, /…/);
});

test('empty sides are handled', () => {
  // ''.split('\n') is [''] — one empty line, not zero — so going to or from an
  // empty body also removes/adds that line. Asserting the real behaviour rather
  // than the intuitive one.
  assert.deepEqual(summarize(diffLines('', 'a\nb')), { added: 2, removed: 1 });
  assert.deepEqual(summarize(diffLines('a\nb', '')), { added: 1, removed: 2 });
  assert.deepEqual(summarize(diffLines('', '')), { added: 0, removed: 0 });
});
