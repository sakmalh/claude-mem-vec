// Acceptance tests for the three user-level agent files the plan creates.
// Plan: ~/.claude/plans/i-also-need-something-fluttering-widget.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_PATHS, exists, requireDoc, toolList, sorted } from './helpers.ts';

// ---------------------------------------------------------------- test-author

test('test-author agent file exists at the user level', () => {
  // plan §Files: "~/.claude/agents/test-author.md  fresh context, runs in a worktree"
  assert.ok(exists(AGENT_PATHS.author), `missing ${AGENT_PATHS.author}`);
});

test('test-author frontmatter names the agent test-author', () => {
  // plan §test-author: "name: test-author"
  const doc = requireDoc(AGENT_PATHS.author);
  assert.equal(doc.fields['name'], 'test-author');
});

test('test-author is allowed exactly the read, search, shell, write and edit tools', () => {
  // plan §test-author: "tools: Read, Grep, Glob, Bash, Write, Edit"
  const doc = requireDoc(AGENT_PATHS.author);
  assert.deepEqual(toolList(doc.fields['tools']), sorted(['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit']));
});

test('test-author runs in a worktree so it cannot see the implementation', () => {
  // plan §test-author: "isolation: worktree"
  const doc = requireDoc(AGENT_PATHS.author);
  assert.equal(doc.fields['isolation'], 'worktree');
});

test('test-author is capped at 60 turns', () => {
  // plan §test-author: "maxTurns: 60"
  const doc = requireDoc(AGENT_PATHS.author);
  assert.equal(Number(doc.fields['maxTurns']), 60);
});

test('test-author has a non-empty description so the session can delegate to it', () => {
  // plan §test-author: "description: Writes acceptance tests from an approved plan in a fresh
  // context that cannot see the implementation. Never edits source."
  const doc = requireDoc(AGENT_PATHS.author);
  assert.ok((doc.fields['description'] ?? '').trim().length > 0, 'description is empty');
});

test('test-author instructions tell it to write MANIFEST.md under tests/acceptance', () => {
  // plan §test-author: "Writes to `tests/acceptance/<feature>/` in its worktree: ... `MANIFEST.md`"
  const doc = requireDoc(AGENT_PATHS.author);
  assert.match(doc.body, /tests\/acceptance/);
  assert.match(doc.body, /MANIFEST\.md/);
});

// --------------------------------------------------------------- test-arbiter

test('test-arbiter agent file exists at the user level', () => {
  // plan §Files: "~/.claude/agents/test-arbiter.md  classifies failures; the only editor of committed tests"
  assert.ok(exists(AGENT_PATHS.arbiter), `missing ${AGENT_PATHS.arbiter}`);
});

test('test-arbiter frontmatter names the agent test-arbiter', () => {
  // plan §test-arbiter: "name: test-arbiter"
  const doc = requireDoc(AGENT_PATHS.arbiter);
  assert.equal(doc.fields['name'], 'test-arbiter');
});

test('test-arbiter is allowed exactly the read, search, shell, edit and write tools', () => {
  // plan §test-arbiter: "tools: Read, Grep, Glob, Bash, Edit, Write"
  const doc = requireDoc(AGENT_PATHS.arbiter);
  assert.deepEqual(toolList(doc.fields['tools']), sorted(['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write']));
});

test('test-arbiter is capped at 60 turns', () => {
  // plan §test-arbiter: "maxTurns: 60"
  const doc = requireDoc(AGENT_PATHS.arbiter);
  assert.equal(Number(doc.fields['maxTurns']), 60);
});

test('test-arbiter has a non-empty description', () => {
  // plan §test-arbiter: "description: Classifies acceptance-test failures as implementation bug,
  // spec drift, infra, or needs-user. The only agent that edits committed acceptance tests."
  const doc = requireDoc(AGENT_PATHS.arbiter);
  assert.ok((doc.fields['description'] ?? '').trim().length > 0, 'description is empty');
});

test('test-arbiter instructions use the four classification labels the skill consumes', () => {
  // plan §test-arbiter: "**implementation-bug** ... **spec-drift** ... **infra** ... **needs-user**"
  const doc = requireDoc(AGENT_PATHS.arbiter);
  for (const label of ['implementation-bug', 'spec-drift', 'infra', 'needs-user']) {
    assert.ok(doc.body.includes(label), `arbiter instructions never mention "${label}"`);
  }
});

test('test-arbiter instructions record spec-drift edits in CHANGES.md', () => {
  // plan §test-arbiter: "Appends test, requirement, old, new, reason to `CHANGES.md`."
  const doc = requireDoc(AGENT_PATHS.arbiter);
  assert.match(doc.body, /CHANGES\.md/);
});

// -------------------------------------------------------------- plan-reviewer

test('plan-reviewer agent file exists at the user level', () => {
  // plan §Files: "~/.claude/agents/plan-reviewer.md  checks the diff against the plan"
  assert.ok(exists(AGENT_PATHS.reviewer), `missing ${AGENT_PATHS.reviewer}`);
});

test('plan-reviewer frontmatter names the agent plan-reviewer', () => {
  // plan §plan-reviewer: "name: plan-reviewer"
  const doc = requireDoc(AGENT_PATHS.reviewer);
  assert.equal(doc.fields['name'], 'plan-reviewer');
});

test('plan-reviewer is read-only: exactly Read, Grep, Glob, Bash', () => {
  // plan §plan-reviewer: "tools: Read, Grep, Glob, Bash"
  const doc = requireDoc(AGENT_PATHS.reviewer);
  assert.deepEqual(toolList(doc.fields['tools']), sorted(['Read', 'Grep', 'Glob', 'Bash']));
});

test('plan-reviewer has a non-empty description', () => {
  // plan §plan-reviewer: "description: Reviews a diff against the plan it was meant to implement. ..."
  const doc = requireDoc(AGENT_PATHS.reviewer);
  assert.ok((doc.fields['description'] ?? '').trim().length > 0, 'description is empty');
});

test('plan-reviewer instructions produce the three lists review-all merges from', () => {
  // plan §plan-reviewer: "Output: three ranked lists (missing, untested, out of scope)"
  const doc = requireDoc(AGENT_PATHS.reviewer);
  const body = doc.body.toLowerCase();
  assert.ok(body.includes('missing'), 'no "missing" list');
  assert.ok(body.includes('untested'), 'no "untested" list');
  assert.ok(/out[ -]of[ -]scope/.test(body), 'no "out of scope" list');
});
