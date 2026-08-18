import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toFtsQuery } from '../../src/safety/fts.ts';

// S6 — FTS5 operators must not survive into the MATCH expression.
const INJECTIONS = ['" OR x NEAR/2 *', 'a:b', '^foo', '"', 'a OR b', 'NEAR(a b)', '*', '""""', 'col:val AND x'];

for (const raw of INJECTIONS) {
  test(`neutralizes: ${JSON.stringify(raw)}`, () => {
    const q = toFtsQuery(raw);
    for (const part of q.split(' OR ').filter(Boolean)) {
      assert.match(part, /^"[^"]*(?:""[^"]*)*"$/, `unquoted fragment: ${part}`);
    }
    assert.ok(!/NEAR|\^|\*/.test(q.replaceAll(/"[^"]*"/g, '')), `operator leaked: ${q}`);
  });
}

test('empty and operator-only input yields an empty query, not a syntax error', () => {
  assert.equal(toFtsQuery(''), '');
  assert.equal(toFtsQuery('*^:'), '');
  assert.equal(toFtsQuery('   '), '');
});

test('ordinary terms survive', () => {
  assert.equal(toFtsQuery('schema drift'), '"schema" OR "drift"');
});

test('caps term count and length to bound the query', () => {
  const many = Array.from({ length: 100 }, (_, i) => `t${i}`).join(' ');
  assert.equal(toFtsQuery(many).split(' OR ').length, 32);
  assert.equal(toFtsQuery('x'.repeat(200)), '');
});
