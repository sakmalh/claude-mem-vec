// Acceptance tests for the two user-level skill files the plan creates or edits.
// Plan: ~/.claude/plans/i-also-need-something-fluttering-widget.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SKILL_PATHS, exists, requireDoc, readText } from './helpers.ts';

// ---------------------------------------------------------------- /spec-tests

test('spec-tests skill file exists at the user level', () => {
  // plan §Files: "~/.claude/skills/spec-tests/SKILL.md  /spec-tests <plan-path> [notes...]"
  assert.ok(exists(SKILL_PATHS.specTests), `missing ${SKILL_PATHS.specTests}`);
});

test('spec-tests skill has loadable frontmatter with a description', () => {
  // plan §Verification 6: "Agents and skills load at session start"
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.ok((doc.fields['description'] ?? '').trim().length > 0, 'description is empty');
});

test('spec-tests skill launches the test-author agent', () => {
  // plan §/spec-tests step 2: "Launch `test-author` with the absolute plan path and notes."
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.ok(doc.body.includes('test-author'), 'skill never names test-author');
});

test('spec-tests skill launches the test-arbiter agent on failure', () => {
  // plan §/spec-tests step 4: "On failure. Launch `test-arbiter` with the output, plan, notes, hash and diff."
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.ok(doc.body.includes('test-arbiter'), 'skill never names test-arbiter');
});

test('spec-tests skill records the plan sha256 in preflight', () => {
  // plan §/spec-tests step 1: "Record the plan sha256."
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.match(doc.body, /sha256/i);
});

test('spec-tests skill resolves the plan from ~/.claude/plans when no argument is given', () => {
  // plan §/spec-tests step 1: "Resolve the plan (argument, else newest file in `~/.claude/plans/`)"
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.match(doc.body, /\.claude\/plans/);
});

test('spec-tests skill checks the collected test count against the manifest', () => {
  // plan §/spec-tests step 3: "Check the collected count against the manifest (a mismatch is a
  // failure, so an empty suite cannot pass)."
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.match(doc.body, /manifest/i);
});

test('spec-tests skill performs the git lock check on tests/acceptance', () => {
  // plan §/spec-tests step 5: "`git diff --quiet <commit> -- tests/acceptance/` must pass except
  // for commits authored by the arbiter."
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.match(doc.body, /git diff --quiet/);
  assert.match(doc.body, /tests\/acceptance/);
});

test('spec-tests skill documents the unattended variant', () => {
  // plan §/spec-tests: "Unattended variant, documented in the skill: set `/goal ...` or a Stop hook
  // running step 3 and step 5"
  const doc = requireDoc(SKILL_PATHS.specTests);
  assert.ok(/\/goal\b/.test(doc.body) || /stop hook/i.test(doc.body), 'no /goal or Stop hook variant documented');
});

test('spec-tests skill states the round caps', () => {
  // plan §/spec-tests step 4: "Caps: three coder rounds, two arbiter passes, stop on an identical
  // failing set."
  const doc = requireDoc(SKILL_PATHS.specTests);
  const body = doc.body.toLowerCase();
  assert.ok(/\b(three|3)\b[^.\n]*coder/.test(body) || /coder[^.\n]*\b(three|3)\b/.test(body), 'no three-coder-round cap');
  assert.ok(/\b(two|2)\b[^.\n]*arbiter/.test(body) || /arbiter[^.\n]*\b(two|2)\b/.test(body), 'no two-arbiter-pass cap');
});

// ---------------------------------------------------------------- /review-all

test('review-all skill file exists at the user level', () => {
  // plan §Files: "~/.claude/skills/review-all/SKILL.md  add plan-reviewer as the sixth reviewer"
  assert.ok(exists(SKILL_PATHS.reviewAll), `missing ${SKILL_PATHS.reviewAll}`);
});

test('review-all skill launches plan-reviewer', () => {
  // plan §plan-reviewer: "`review-all/SKILL.md`: add `plan-reviewer` to the launch list"
  const text = readText(SKILL_PATHS.reviewAll);
  assert.ok(text.includes('plan-reviewer'), 'review-all never names plan-reviewer');
});

test('review-all skill conditions plan-reviewer on a plan in ~/.claude/plans', () => {
  // plan §plan-reviewer: "when a plan path is given or `~/.claude/plans/` has a file newer than
  // the branch point"
  const text = readText(SKILL_PATHS.reviewAll);
  assert.match(text, /\.claude\/plans/);
});
