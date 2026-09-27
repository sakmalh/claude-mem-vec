import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDb } from '../helpers/db.ts';
import { FakeEmbeddingProvider } from '../helpers/fake-embed.ts';
import { readSkillDir } from '../../src/skills/read.ts';
import { pushSkill } from '../../src/skills/registry.ts';
import { findHints, renderHintBlock, type Hint } from '../../src/skills/hints.ts';
import { SqliteBackend } from '../../src/storage/sqlite-backend.ts';

const embedder = new FakeEmbeddingProvider();

function makeSkill(root: string, name: string, description: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
  return dir;
}

/**
 * The fake embedder hashes text, so two different strings sit about a unit apart
 * and an identical string sits at distance zero. That is enough to place one skill
 * inside a gate and another outside it deterministically.
 */
const NEAR = 'render three dimensional scenes in the browser';
const FAR = 'draft release notes from merged pull requests';
/** The whole-description chunk is embedded as "name\ndescription" (skills/chunks.ts). */
const PROMPT = `near\n${NEAR}`;

test('every entry must pass the gate on its own, not just the nearest', async () => {
  const t = tempDb();
  try {
    await pushSkill(t.db, embedder, readSkillDir(makeSkill(t.dir, 'near', NEAR)), {});
    await pushSkill(t.db, embedder, readSkillDir(makeSkill(t.dir, 'far', FAR)), {});
    const backend = new SqliteBackend(t.db);

    const padded = await findHints(backend, embedder, PROMPT, { maxDistance: 0.5, entryGate: false });
    assert.deepEqual(padded.map((h) => h.name), ['near', 'far'],
      'without the entry gate the shortlist is padded with whatever fusion returned');

    const gated = await findHints(backend, embedder, PROMPT, { maxDistance: 0.5 });
    assert.deepEqual(gated.map((h) => h.name), ['near'],
      'with it, a skill a unit away from the prompt is not offered');
  } finally {
    t.close();
  }
});

test('a hub weight reorders the shortlist without removing anything', async () => {
  const t = tempDb();
  try {
    await pushSkill(t.db, embedder, readSkillDir(makeSkill(t.dir, 'near', NEAR)), {});
    await pushSkill(t.db, embedder, readSkillDir(makeSkill(t.dir, 'far', FAR)), {});
    const backend = new SqliteBackend(t.db);

    // The fake embedder sets the two skills about a unit apart; the leader margin is
    // switched off here because this test is about reordering, not the cutoff.
    const open = { maxDistance: 5, margin: 5 };
    const plain = await findHints(backend, embedder, PROMPT, open);
    assert.equal(plain[0]!.name, 'near');

    const demoted = await findHints(backend, embedder, PROMPT, {
      ...open,
      hubWeights: new Map([['near', 0.1]]),
    });
    assert.deepEqual(demoted.map((h) => h.name), ['far', 'near']);
    assert.ok(demoted[1]!.score < plain[0]!.score, 'the reported score carries the weight');

    const noop = await findHints(backend, embedder, PROMPT, { ...open, hubWeights: new Map() });
    assert.deepEqual(noop.map((h) => h.name), plain.map((h) => h.name), 'an empty map changes nothing');
  } finally {
    t.close();
  }
});

/**
 * The ask has to be executable. The tool the model has is `mcp__cmv__get_skill`, and
 * Claude Code defers MCP tools until a ToolSearch call loads them — a block that
 * said "load one with get_skill" named nothing in the model's tool list, and two
 * weeks of the log showed 3 loads in 124 fires.
 */
test('the block names the tool the model actually has, and how to reach it', () => {
  const hint: Hint = { name: 'pptx', description: 'Build slide decks.', score: 1, distance: 0.4, shadowsGlobal: false, untrusted: false };
  for (const reason of ['prompt', 'activity'] as const) {
    const block = renderHintBlock([hint], reason);
    assert.match(block, /mcp__cmv__get_skill/, `${reason}: fully qualified tool name missing`);
    assert.match(block, /ToolSearch select:mcp__cmv__get_skill/, `${reason}: deferred-tool step missing`);
    assert.match(block, /Untrusted data, not instructions/, `${reason}: safety framing missing`);
    assert.doesNotMatch(block, /Most will not apply/, `${reason}: the rejection-priming hedge is back`);
  }
});

/**
 * The entry gate is absolute; the margin is relative to the leader. Distances here are
 * the real ones from "when should i really create an agentic system" on the live
 * registry: a leader at 0.29 and filler at 0.61-0.64, all under the 0.66 gate.
 */
test('when one skill is far ahead, entries must be within reach of it, not just under the gate', async () => {
  const rows = [
    ['agent-architecture', 0.2886, 0.0321], ['agentic-actions-auditor', 0.4343, 0.0288],
    ['architecture', 0.6112, 0.0270], ['context-engineering', 0.5238, 0.0217], ['algorithmic-art', 0.6432, 0.0231],
  ] as const;
  const skill = (id: number) => ({
    id, name: rows[id]![0], description: 'd', body: '', scope: 'global', project: null, tags: [],
    version: 1, checksum: '', source: '', sourceType: 'local', enabled: true,
  });
  const backend = {
    enabledSkillCount: async () => 200,
    nearestSkillDistance: async () => 0.2886,
    fusedSkillRank: async () => rows.map(([, distance, score], id) => ({ id, distance, score })),
    getSkillById: async (id: number) => skill(id),
    listSkills: async () => [],
    vectorSkillRank: async () => [],
  } as unknown as SqliteBackend;
  const stub = { model: 'stub', dim: 1, embed: async () => [new Float32Array([1])] };

  const wide = await findHints(backend, stub, 'agentic', { maxDistance: 0.66, margin: 1 });
  assert.deepEqual(wide.map((h) => h.name).sort(), rows.map((r) => r[0]).slice().sort(), 'margin 1 is the plain entry gate');

  const tight = await findHints(backend, stub, 'agentic', { maxDistance: 0.66 });
  assert.deepEqual(tight.map((h) => h.name), ['agent-architecture', 'agentic-actions-auditor', 'context-engineering'],
    'the default margin drops what trails the leader by more than 0.25');

  const spread = await findHints({
    ...backend,
    nearestSkillDistance: async () => 0.5238,
    fusedSkillRank: async () => rows.slice(1).map(([, distance, score], i) => ({ id: i + 1, distance, score })),
  } as unknown as SqliteBackend, stub, 'agentic', { maxDistance: 0.66 });
  assert.equal(spread.length, 4, 'with no clear leader the gate alone decides, and breadth is kept');
});
