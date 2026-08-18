import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeRelativePath, resolveWithin, UnsafePathError } from '../../src/safety/paths.ts';

// S3 — every one of these is a write-outside-the-destination attempt.
const HOSTILE = [
  '../../evil.txt',
  '..',
  'a/../../b',
  './../x',
  '/etc/passwd',
  '/absolute',
  '\\windows\\system32',
  'C:\\Windows\\evil',
  '%2e%2e%2fevil',
  '%2E%2E/evil',
  'refs/../../../.bashrc',
  'a//b',
  './a',
  'a/./b',
  'nul\0byte',
  'x'.repeat(256),
  '',
];

for (const p of HOSTILE) {
  test(`rejects hostile path: ${JSON.stringify(p).slice(0, 40)}`, () => {
    assert.throws(() => assertSafeRelativePath(p), UnsafePathError);
  });
}

const SAFE = ['SKILL.md', 'references/palette.md', 'a/b/c/d.txt', 'file-with.dots.md', 'ünïcode.md'];
for (const p of SAFE) {
  test(`accepts safe path: ${p}`, () => {
    assert.equal(assertSafeRelativePath(p), p);
  });
}

test('resolveWithin keeps writes under the destination', () => {
  const full = resolveWithin('/tmp/dest', 'references/a.md');
  assert.equal(full, '/tmp/dest/references/a.md');
});

test('resolveWithin rejects traversal even when reached directly', () => {
  // S3: this is the "row inserted straight into the DB" case — pull must not
  // trust that push validated anything.
  assert.throws(() => resolveWithin('/tmp/dest', '../escape.txt'), UnsafePathError);
});

test('resolveWithin is not fooled by a destination prefix collision', () => {
  // /tmp/dest-evil must not count as inside /tmp/dest.
  assert.throws(() => resolveWithin('/tmp/dest', '../dest-evil/x'), UnsafePathError);
});
