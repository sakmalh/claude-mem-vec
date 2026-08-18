import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, isSecretFile } from '../../src/safety/redact.ts';

/**
 * Fixtures are assembled from fragments rather than written as literals.
 *
 * They are entirely synthetic, but realistic enough that secret scanners match the
 * source file — GitHub raised an alert on an earlier literal version of this list.
 * Joining the distinctive prefix to the body at runtime leaves no scannable literal
 * in the repository while the assembled value still exercises the real patterns.
 */
const j = (...parts: readonly string[]): string => parts.join('');

// S4 — none of these may reach the database or the compression model.
const SECRETS: ReadonlyArray<readonly [string, string]> = [
  ['anthropic', j('sk', '-ant-', 'api03-', 'A'.repeat(24))],
  ['openai', j('sk', '-proj-', 'B'.repeat(26))],
  ['github', j('gh', 'p_', 'C'.repeat(30))],
  ['slack', j('xo', 'xb-', '123456789012-abcdefghijkl')],
  ['google', j('AI', 'za', 'Sy', 'D-', '0'.repeat(31))],
  ['aws-key', j('AK', 'IA', 'IOSFODNN7EXAMPLE')],
  ['jwt', j('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N')],
  ['db-url', j('postgres://admin:', 'hunter2', '@db.internal:5432/app')],
  ['bearer', j('Bearer ', 'abcdefghijklmnopqrstuvwxyz0123456789')],
  ['pem', j('-----BEGIN ', 'RSA PRIVATE KEY', '-----\nMIIEpAIBAAKC\n', '-----END ', 'RSA PRIVATE KEY', '-----')],
];

for (const [name, secret] of SECRETS) {
  test(`redacts ${name}`, () => {
    const { text, redacted } = redact(`before ${secret} after`);
    assert.ok(!text.includes(secret), `secret survived: ${text}`);
    assert.ok(redacted.length > 0, 'no rule reported a hit');
    assert.ok(text.startsWith('before ') && text.endsWith(' after'), 'context lost');
  });
}

test('redacts assignment values but keeps the variable name', () => {
  const { text } = redact('DATABASE_PASSWORD="s3cr3t-value"\nAPI_KEY=abcdef123456');
  assert.ok(!text.includes('s3cr3t-value'));
  assert.ok(!text.includes('abcdef123456'));
  assert.ok(text.includes('DATABASE_PASSWORD'), 'variable name should survive');
});

test('handles several secrets in one blob', () => {
  const gh = j('gh', 'p_', 'D'.repeat(30));
  const aws = j('AK', 'IA', 'IOSFODNN7EXAMPLE');
  const { text, redacted } = redact(`${gh} and ${aws}`);
  assert.ok(!text.includes(gh) && !text.includes(aws));
  assert.equal(redacted.length, 2);
});

test('leaves innocent text alone', () => {
  const input = 'Refactored the auth module and renamed getToken to fetchToken.';
  assert.equal(redact(input).text, input);
});

test('flags files that are secrets by definition', () => {
  for (const f of ['.env', '.env.local', 'app/.env.production', 'id_rsa', 'key.pem',
                   'gcloud-credentials.json', '.npmrc', 'certs/server.p12']) {
    assert.ok(isSecretFile(f), `not flagged: ${f}`);
  }
  for (const f of ['src/index.ts', 'README.md', 'environment.md']) {
    assert.ok(!isSecretFile(f), `false positive: ${f}`);
  }
});
