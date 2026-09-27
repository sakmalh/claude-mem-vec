import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skillChunks, chunkRowid, MAX_SKILL_CHUNKS, CHUNK_ID_STRIDE, WHOLE_DESCRIPTION_CHUNK }
  from '../../src/skills/chunks.ts';

test('chunk 0 is the untruncated whole description', () => {
  const long = `Does a thing. ${'x'.repeat(600)}. Use when you need it.`;
  const chunks = skillChunks('alpha', long);
  // The gate reads only this chunk, and its threshold was calibrated against exactly
  // this string. Truncating or reformatting it silently invalidates that calibration.
  assert.equal(chunks[WHOLE_DESCRIPTION_CHUNK], `alpha\n${long}`);
});

test('sentences and semicolon-chained triggers each become a chunk', () => {
  const chunks = skillChunks('beta', 'Refines raw ideas. Use when an idea is vague; triggers on "ideate".');
  assert.ok(chunks.length >= 4, `expected the sentences to split, got ${chunks.length}`);
  assert.ok(chunks.some((c) => c.includes('ideate')), 'the trigger clause must be its own key');
  // Every chunk carries the name: a bare trailing clause is ambiguous alone.
  assert.ok(chunks.every((c) => c.startsWith('beta')));
});

test('fragments too short to mean anything are dropped', () => {
  const chunks = skillChunks('gamma', 'Does things. Ok. Fine. Use when building a web application.');
  assert.ok(!chunks.some((c) => c.endsWith('Ok.')), 'a two-letter fragment is not a retrieval key');
});

test('a one-sentence description is not indexed twice', () => {
  const chunks = skillChunks('delta', 'Only one sentence here.');
  assert.equal(new Set(chunks).size, chunks.length, 'duplicate chunks waste a slot');
});

test('chunk count is bounded', () => {
  const many = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} of this skill.`).join(' ');
  assert.ok(skillChunks('epsilon', many).length <= MAX_SKILL_CHUNKS);
});

test('packed rowids never collide between skills', () => {
  assert.ok(MAX_SKILL_CHUNKS <= CHUNK_ID_STRIDE, 'a skill must not overflow into the next one');
  const last = chunkRowid(7, MAX_SKILL_CHUNKS - 1);
  const nextFirst = chunkRowid(8, 0);
  assert.ok(last < nextFirst, `${last} must stay below ${nextFirst}`);
});
