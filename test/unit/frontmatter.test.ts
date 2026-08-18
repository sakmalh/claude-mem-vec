import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter, FrontmatterError } from '../../src/skills/frontmatter.ts';

const wrap = (fm: string): string => `---\n${fm}\n---\n\nBody text.\n`;

test('parses the common single-line form', () => {
  const f = parseFrontmatter(wrap('name: my-skill\ndescription: Does a thing.'));
  assert.equal(f.name, 'my-skill');
  assert.equal(f.description, 'Does a thing.');
  assert.deepEqual(f.tags, []);
});

test('keeps colons and quotes inside a description', () => {
  const f = parseFrontmatter(wrap('name: a\ndescription: Use when: the user says "do it" — see a:b.'));
  assert.equal(f.description, 'Use when: the user says "do it" — see a:b.');
});

test('handles quoted values and folded block scalars', () => {
  assert.equal(parseFrontmatter(wrap('name: a\ndescription: "Quoted: value"')).description, 'Quoted: value');
  const folded = parseFrontmatter(wrap('name: a\ndescription: >-\n  first line\n  second line'));
  assert.equal(folded.description, 'first line second line');
});

test('parses tags in list and bare forms', () => {
  assert.deepEqual(parseFrontmatter(wrap('name: a\ndescription: d\ntags: [pdf, docs]')).tags, ['pdf', 'docs']);
  assert.deepEqual(parseFrontmatter(wrap('name: a\ndescription: d\ntags: pdf, docs')).tags, ['pdf', 'docs']);
});

test('survives CRLF and a BOM', () => {
  const f = parseFrontmatter('﻿---\r\nname: a\r\ndescription: d\r\n---\r\n\r\nBody');
  assert.equal(f.name, 'a');
});

test('round-trips unicode in the description', () => {
  const d = 'Génère des diapositives — 日本語 🎉 for "decks"';
  assert.equal(parseFrontmatter(wrap(`name: a\ndescription: ${d}`)).description, d);
});

const REJECTED: ReadonlyArray<readonly [string, string]> = [
  ['no frontmatter at all', 'Just a body with no delimiters.'],
  ['unterminated block', '---\nname: a\ndescription: d\n\nBody'],
  ['missing name', wrap('description: d')],
  ['missing description', wrap('name: a')],
  ['empty name', wrap('name:\ndescription: d')],
  ['empty description', wrap('name: a\ndescription:')],
  ['uppercase name', wrap('name: MySkill\ndescription: d')],
  ['name with spaces', wrap('name: my skill\ndescription: d')],
  ['name with slash', wrap('name: ../evil\ndescription: d')],
  ['name too long', wrap(`name: ${'a'.repeat(65)}\ndescription: d`)],
];

for (const [label, src] of REJECTED) {
  test(`rejects: ${label}`, () => {
    assert.throws(() => parseFrontmatter(src), FrontmatterError, label);
  });
}
