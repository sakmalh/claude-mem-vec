import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityQuery } from '../../src/skills/activity.ts';
import { SessionHintBudget } from '../../src/skills/session-hints.ts';

test('only Bash produces a query', () => {
  // File writes were measured and dropped: six gating signals all failed to separate
  // a write worth interrupting for from one that is not (docs/mid-turn-hints.md).
  const failing = { toolResponse: 'Error: something broke badly' };
  for (const toolName of ['Write', 'Edit', 'NotebookEdit', 'Task', 'Read', 'Glob', 'Grep']) {
    assert.equal(
      activityQuery({ toolName, toolInput: { file_path: '/x/deck.pptx', prompt: 'do a thing' }, ...failing }),
      null,
      toolName,
    );
  }
});

test('a failing command carries its error into the query', () => {
  const q = activityQuery({
    toolName: 'Bash',
    toolInput: { command: 'pytest tests/', description: 'Run the suite' },
    toolResponse: 'E   AssertionError: expected 200 got 500\nFAILED tests/test_api.py',
  });
  assert.ok(q?.includes('AssertionError'), 'the error text is the signal');
  assert.ok(q?.includes('pytest'), 'the command names the domain');
});

test('a command that succeeded is not a reason to interrupt', () => {
  // Routine inspection lands somewhere in a large registry if allowed to search:
  // `git status` reached using-git-worktrees, a passing `npm test` reached tdd.
  for (const command of ['git status', 'npm test', 'ls -la', 'cat package.json']) {
    assert.equal(
      activityQuery({ toolName: 'Bash', toolInput: { command, description: 'x' }, toolResponse: 'ok' }),
      null,
      command,
    );
  }
});

test('operator errors stay quiet', () => {
  // A typo or a missing path is not something any skill helps with, and it is most
  // of what a shell produces on a bad day. Measured at 0/6 false positives.
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['ls /nope', "ls: cannot access '/nope': No such file or directory"],
    ['fooo --version', 'bash: fooo: command not found'],
    ['cp a /root/b', "cp: cannot create regular file '/root/b': Permission denied"],
    ['rmdir build', "rmdir: failed to remove 'build': Directory not empty"],
    ['kill 99999', 'bash: kill: (99999) - No such process'],
  ];
  for (const [command, toolResponse] of cases) {
    assert.equal(
      activityQuery({ toolName: 'Bash', toolInput: { command, description: 'x' }, toolResponse }),
      null,
      command,
    );
  }
});

test('a real failure still gets through', () => {
  assert.ok(activityQuery({
    toolName: 'Bash',
    toolInput: { command: 'git rebase main', description: 'Rebase' },
    toolResponse: 'CONFLICT (content): Merge conflict in src/app.ts',
  }));
});

test('a session is never told about the same skill twice', () => {
  const budget = new SessionHintBudget(3);
  assert.deepEqual(budget.unseen('s1', ['pptx', 'xlsx']), ['pptx', 'xlsx']);
  budget.spend('s1', ['pptx']);
  assert.deepEqual(budget.unseen('s1', ['pptx', 'xlsx']), ['xlsx']);
  // Sessions are independent: a new conversation starts from nothing.
  assert.deepEqual(budget.unseen('s2', ['pptx']), ['pptx']);
});

test('the budget runs out and stays out', () => {
  const budget = new SessionHintBudget(2);
  assert.ok(budget.hasBudget('s'));
  budget.spend('s', ['a']);
  assert.ok(budget.hasBudget('s'));
  budget.spend('s', ['b']);
  assert.ok(!budget.hasBudget('s'), 'a long session must not accumulate a drip of hints');
  budget.spend('s', ['c']);
  assert.ok(!budget.hasBudget('s'));
});

test('tracking many sessions does not grow without bound', () => {
  const budget = new SessionHintBudget(1);
  for (let i = 0; i < 500; i++) budget.spend(`session-${i}`, [`skill-${i}`]);
  // The oldest are evicted, so an early session is treated as new again — the right
  // failure: a stale session forgets, rather than the worker leaking memory forever.
  assert.deepEqual(budget.unseen('session-0', ['skill-0']), ['skill-0']);
  assert.deepEqual(budget.unseen('session-499', ['skill-499']), []);
});
