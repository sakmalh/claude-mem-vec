import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEntry, hubShares, hubWeights, conversion, HUB_MIN_SAMPLE, type HintLogEntry,
} from '../../src/skills/hint-log.ts';

const hint = (name: string) => ({
  name, description: 'd', score: 1, distance: 0.5, shadowsGlobal: false, untrusted: false,
});

const fired = (names: string[], at = '2026-08-22T10:00:00.000Z', prompt = 'do a thing'): HintLogEntry => ({
  ...buildEntry({ project: 'p', prompt, nearest: 0.5, threshold: 0.66, hints: names.map(hint), nearMisses: [] }),
  at,
});

const silent = (): HintLogEntry =>
  buildEntry({ project: 'p', prompt: 'quiet', nearest: 0.9, threshold: 0.66, hints: [], nearMisses: [] });

test('share is fires over fired shortlists, and silent entries are not the denominator', () => {
  const log = [
    ...Array.from({ length: 40 }, () => fired(['hub', 'rare'])),
    ...Array.from({ length: 40 }, () => fired(['hub'])),
    ...Array.from({ length: 100 }, silent),
  ];
  const [hub, rare] = hubShares(log);
  assert.equal(hub!.name, 'hub');
  assert.equal(hub!.share, 1);
  assert.equal(rare!.share, 0.5);
});

test('weight is one minus share, floored so nothing vanishes', () => {
  const log = Array.from({ length: 50 }, () => fired(['always', 'half'].slice(0, 2)));
  for (let i = 0; i < 50; i++) log.push(fired(['always']));
  const w = hubWeights(log);
  assert.equal(w.get('always'), 0.1, 'a skill in every shortlist hits the floor, not zero');
  assert.equal(w.get('half'), 0.5);
});

test('below the minimum sample every weight is one, and the map is empty', () => {
  const log = Array.from({ length: HUB_MIN_SAMPLE - 1 }, () => fired(['hub']));
  assert.equal(hubShares(log)[0]!.weight, 1);
  assert.equal(hubWeights(log).size, 0);
});

test('mid-turn entries do not count as shortlists', () => {
  const log = Array.from({ length: 40 }, () => fired(['tool-hint'], undefined, '[tool:Bash] pytest failed'));
  assert.equal(hubShares(log).length, 0);
});

test('conversion credits a load to a shortlist that named it inside the window', () => {
  const hints = [
    fired(['pptx', 'xlsx'], '2026-08-22T10:00:00.000Z'),
    fired(['readme'], '2026-08-22T11:00:00.000Z'),
    fired(['pptx'], '2026-08-22T12:00:00.000Z'),
  ];
  const fetches = [
    { at: '2026-08-22T10:05:00.000Z', project: 'p', name: 'pptx' }, // hinted 5 min before
    { at: '2026-08-22T13:30:00.000Z', project: 'p', name: 'pptx' }, // 90 min after the last hint: not credited
    { at: '2026-08-22T11:10:00.000Z', project: 'p', name: 'tdd' },  // never hinted
  ];
  const c = conversion(hints, fetches);
  assert.deepEqual(c, {
    since: null, shortlists: 3, converted: 1, loads: 3, hintedFirst: 1,
    byVia: { mcp: 3 }, projectMatched: 1,
  });
});

test('a load before the shortlist is not a conversion', () => {
  const hints = [fired(['pptx'], '2026-08-22T10:00:00.000Z')];
  const fetches = [{ at: '2026-08-22T09:59:00.000Z', project: 'p', name: 'pptx' }];
  assert.equal(conversion(hints, fetches).converted, 0);
});

// The number that read "2 of 165": two overlapping shortlists, one load. The headline
// is hintedFirst, which credits each load once.
test('one load overlapping two shortlists is one hinted load, not two conversions', () => {
  const hints = [
    fired(['pptx'], '2026-08-22T10:00:00.000Z'),
    fired(['pptx'], '2026-08-22T10:20:00.000Z'),
  ];
  const fetches = [{ at: '2026-08-22T10:25:00.000Z', project: 'p', name: 'pptx', via: 'mcp' as const }];
  const c = conversion(hints, fetches);
  assert.equal(c.converted, 2, 'both shortlists were followed by the load');
  assert.equal(c.hintedFirst, 1, 'but there was one load');
});

test('since excludes shortlists and loads from before load logging began', () => {
  const hints = [
    fired(['pptx'], '2026-08-20T10:00:00.000Z'),
    fired(['xlsx'], '2026-09-02T10:00:00.000Z'),
  ];
  const fetches = [
    { at: '2026-08-20T10:05:00.000Z', project: 'p', name: 'pptx' },
    { at: '2026-09-02T10:05:00.000Z', project: 'p', name: 'xlsx', via: 'mcp' as const },
  ];
  const c = conversion(hints, fetches, { since: '2026-09-01T00:00:00.000Z' });
  assert.equal(c.since, '2026-09-01T00:00:00.000Z');
  assert.equal(c.shortlists, 1);
  assert.equal(c.loads, 1);
  assert.equal(c.hintedFirst, 1);
});

test('show is counted by route but not as a load; a missing via is an MCP load', () => {
  const hints = [fired(['pptx', 'readme'], '2026-08-22T10:00:00.000Z')];
  const fetches = [
    { at: '2026-08-22T10:01:00.000Z', project: 'p', name: 'pptx', via: 'show' as const },
    { at: '2026-08-22T10:02:00.000Z', project: 'p', name: 'readme' },
    { at: '2026-08-22T10:03:00.000Z', project: 'p', name: 'readme', via: 'pull' as const },
  ];
  const c = conversion(hints, fetches);
  assert.deepEqual(c.byVia, { show: 1, mcp: 1, pull: 1 });
  assert.equal(c.loads, 2, 'show is not a model load');
  assert.equal(c.hintedFirst, 2);
});

test('a load through the native Skill tool counts like an MCP load', () => {
  const hints = [fired(['agent-architecture'], '2026-09-03T04:30:00.000Z')];
  const fetches = [{ at: '2026-09-03T04:34:00.000Z', project: 'p', name: 'agent-architecture', via: 'skill' as const }];
  const c = conversion(hints, fetches);
  assert.equal(c.loads, 1);
  assert.equal(c.hintedFirst, 1);
  assert.deepEqual(c.byVia, { skill: 1 });
});

test('project match is reported, not enforced', () => {
  const hints = [fired(['pptx'], '2026-08-22T10:00:00.000Z')]; // project 'p'
  const fetches = [
    { at: '2026-08-22T10:01:00.000Z', project: 'other', name: 'pptx', via: 'mcp' as const },
    { at: '2026-08-22T10:02:00.000Z', project: 'unknown', name: 'pptx', via: 'mcp' as const },
  ];
  const c = conversion(hints, fetches);
  assert.equal(c.hintedFirst, 2, 'a different project still credits the shortlist');
  assert.equal(c.projectMatched, 0);
});
