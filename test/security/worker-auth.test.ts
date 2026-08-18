import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureToken, readToken, tokenMatches, originIsSafe, tokenPath } from '../../src/worker/token.ts';

// S5 — the worker is plain local HTTP; these are the only things standing in front of it.
test('token is high-entropy, persisted 0600, and stable across calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-tok-'));
  try {
    const a = ensureToken(dir);
    assert.match(a, /^[0-9a-f]{64}$/, 'expected 32 random bytes hex-encoded');
    assert.equal(ensureToken(dir), a, 'token must not rotate on every read');
    assert.equal(readToken(dir), a);
    assert.equal(statSync(tokenPath(dir)).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readToken reports absence rather than inventing one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmv-tok-'));
  try { assert.equal(readToken(dir), null); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('token comparison rejects missing, wrong and truncated values', () => {
  const secret = 'a'.repeat(64);
  assert.ok(tokenMatches(secret, secret));
  assert.ok(!tokenMatches(secret, undefined));
  assert.ok(!tokenMatches(secret, ''));
  assert.ok(!tokenMatches(secret, 'b'.repeat(64)));
  assert.ok(!tokenMatches(secret, 'a'.repeat(63)), 'prefix must not pass');
  assert.ok(!tokenMatches(secret, 'a'.repeat(65)));
});

test('rejects any request carrying an Origin header', () => {
  assert.ok(!originIsSafe({ host: '127.0.0.1:37711', origin: 'http://evil.example' }));
  assert.ok(!originIsSafe({ host: '127.0.0.1:37711', origin: 'null' }));
});

test('rejects a rebound Host, accepts loopback', () => {
  assert.ok(!originIsSafe({ host: 'evil.example' }));
  assert.ok(!originIsSafe({ host: 'attacker.test:37711' }));
  assert.ok(!originIsSafe({}), 'a missing Host is not loopback');
  assert.ok(originIsSafe({ host: '127.0.0.1:37711' }));
  assert.ok(originIsSafe({ host: 'localhost' }));
});
