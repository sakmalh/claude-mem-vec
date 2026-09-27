import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMachinePrompt, isBarePrompt, skipPrompt } from '../../src/skills/prompt-filter.ts';

/**
 * Every positive here is a shape that appeared in the real log and fired a
 * shortlist that nothing acted on. Every negative is a human sentence that must
 * still reach the ranker, including ones that talk *about* errors.
 */
const MACHINE: readonly string[] = [
  '<task-notification>\n<task-id>b4to22nst</task-id>\n<summary>Monitor event: build finished</summary>\n</task-notification>',
  '  <system-reminder>Some context</system-reminder>',
  '<local-command-caveat>Caveat: the messages below…</local-command-caveat>\n<command-name>/agents</command-name>',
  '(Use `node --trace-warnings ...` to show where the warning was created)\n✓ 08-19',
  '(node:39284) ExperimentalWarning: SQLite is an experimental feature',
  'Traceback (most recent call last):\n  File "app.py", line 3',
  'INFO: 2026-08-24 19:53:47,567 - structuredCV.py:119 - [x] Chatgpt response',
  '2026-08-24 19:53:47 ERROR something happened',
  '    at Object.<anonymous> (/home/x/app.js:10:5)',
  '{"summary": "Monitor event", "id": 3}',
];

const HUMAN: readonly string[] = [
  'the pytest suite is failing with fixture errors, help me fix the tests',
  'I got a Traceback when running the import script, what does it mean?',
  'turn this report into slides',
  'mongoengine.errors.DoesNotExist: Trying to dereference unknown document — why?',
  'i merged and deployed. give me the command to do a dry run first',
  'error handling in this module is a mess, refactor it',
  'continue',
];

test('recognises text the harness or a tool produced', () => {
  for (const p of MACHINE) assert.equal(isMachinePrompt(p), true, JSON.stringify(p.slice(0, 40)));
});

test('lets every human sentence through, including ones about errors', () => {
  for (const p of HUMAN) assert.equal(isMachinePrompt(p), false, JSON.stringify(p.slice(0, 40)));
});

test('a single word is skipped; two words is a request', () => {
  for (const p of ['continue', '  continue  ', 'yes', 'ok\n']) assert.equal(skipPrompt(p), true, p);
  for (const p of ['make slides', 'run make', 'turn this report into slides']) assert.equal(skipPrompt(p), false, p);
  assert.equal(isBarePrompt('continue'), true);
  assert.equal(isBarePrompt('continue please'), false);
});
