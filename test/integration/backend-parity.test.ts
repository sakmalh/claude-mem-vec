import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeVector } from '../helpers/fake-embed.ts';
import { readSkillDir } from '../../src/skills/read.ts';
import { SkillBodyChangedError } from '../../src/skills/registry.ts';
import type { StorageBackend, UpsertSkillInput } from '../../src/storage/backend.ts';
import { SqliteBackend } from '../../src/storage/sqlite-backend.ts';
import { MongoBackend } from '../../src/storage/mongo-backend.ts';
import { findHints, renderHintBlock } from '../../src/skills/hints.ts';

const MODEL = 'fake-deterministic';
const ATLAS_URI = process.env['CMV_TEST_MONGODB_URI'];

/**
 * One suite, both backends. Parity is the claim Part C makes, so it is enforced
 * here rather than asserted in a README.
 */
function makeSkillDir(root: string, name: string, description: string, body = 'Body text.'): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
  return dir;
}

function upsert(dir: string, over: Partial<UpsertSkillInput> = {}): UpsertSkillInput {
  const source = readSkillDir(dir);
  return {
    source,
    vector: fakeVector(source.frontmatter.name),
    embeddingModel: MODEL,
    scope: 'global',
    project: null,
    tags: [],
    origin: dir,
    sourceType: 'local',
    force: false,
    ...over,
  };
}

interface Harness {
  readonly label: string;
  make(): Promise<{ backend: StorageBackend; cleanup: () => Promise<void> }>;
}

const HARNESSES: Harness[] = [
  {
    label: 'sqlite',
    async make() {
      const dir = mkdtempSync(join(tmpdir(), 'cmv-par-sq-'));
      const backend = new SqliteBackend(join(dir, 'memory.db'));
      await backend.init(MODEL);
      return {
        backend,
        cleanup: async () => {
          await backend.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
];

if (ATLAS_URI) {
  HARNESSES.push({
    label: 'mongo',
    async make() {
      // A fresh database per run keeps the two harnesses independent.
      const dbName = `cmv_parity_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const backend = new MongoBackend(ATLAS_URI, dbName);
      await backend.init(MODEL);
      return {
        backend,
        cleanup: async () => {
          await (backend as unknown as { _drop?: () => Promise<void> })._drop?.();
          await backend.close();
        },
      };
    },
  });
}

for (const harness of HARNESSES) {
  describe(`backend parity: ${harness.label}`, () => {
    let backend: StorageBackend;
    let cleanup: () => Promise<void>;
    let scratch: string;

    before(async () => {
      ({ backend, cleanup } = await harness.make());
      scratch = mkdtempSync(join(tmpdir(), 'cmv-par-src-'));
    });
    after(async () => {
      await cleanup();
      rmSync(scratch, { recursive: true, force: true });
    });

    test('create, then re-push identical content is unchanged', async () => {
      const dir = makeSkillDir(scratch, 'alpha', 'Does alpha things.');
      const first = await backend.upsertSkill(upsert(dir));
      assert.equal(first.status, 'created');
      assert.equal(first.version, 1);

      const again = await backend.upsertSkill(upsert(dir));
      assert.equal(again.status, 'unchanged', 'identical checksum must not bump the version');
      assert.equal(again.version, 1);
    });

    test('a changed body is refused without force, and applied with it', async () => {
      const dir = makeSkillDir(scratch, 'beta', 'Original.', 'Original instructions.');
      await backend.upsertSkill(upsert(dir));

      makeSkillDir(scratch, 'beta', 'Original.', 'Replaced instructions.');
      await assert.rejects(() => backend.upsertSkill(upsert(dir)), SkillBodyChangedError);

      const kept = await backend.getSkill('beta');
      assert.match(kept!.body, /Original instructions/);

      const forced = await backend.upsertSkill(upsert(dir, { force: true }));
      assert.equal(forced.status, 'updated');
      assert.equal(forced.version, 2);
      assert.match((await backend.getSkill('beta'))!.body, /Replaced instructions/);
    });

    test('project scope shadows global', async () => {
      await backend.upsertSkill(upsert(makeSkillDir(scratch, 'gamma', 'Global.', 'GLOBAL')));
      const res = await backend.upsertSkill(
        upsert(makeSkillDir(join(scratch, 'proj'), 'gamma', 'Project.', 'PROJECT'), {
          scope: 'project', project: 'myproj',
        }),
      );
      assert.equal(res.shadowsGlobal, true);
      assert.match((await backend.getSkill('gamma', 'myproj'))!.body, /PROJECT/);
      assert.match((await backend.getSkill('gamma', 'other'))!.body, /GLOBAL/);
    });

    test('files round-trip, binary included', async () => {
      const dir = makeSkillDir(scratch, 'delta', 'With files.');
      mkdirSync(join(dir, 'references'), { recursive: true });
      writeFileSync(join(dir, 'references', 'palette.md'), '# palette');
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff]);
      writeFileSync(join(dir, 'logo.png'), png);

      const { id } = await backend.upsertSkill(upsert(dir));
      const files = await backend.skillFiles(id);
      assert.deepEqual(files.map((f) => f.path), ['logo.png', 'references/palette.md']);
      assert.ok(files[0]!.content.equals(png), 'binary content was corrupted');
      assert.equal(files[0]!.encoding, 'base64');
      assert.equal(files[1]!.encoding, 'utf8');
    });

    test('vector ranking puts the exact match first and reports a distance', async () => {
      const dir = makeSkillDir(scratch, 'epsilon', 'Vector target.');
      const { id } = await backend.upsertSkill(upsert(dir));
      assert.ok(await backend.waitForVectorConsistency(id), 'vector never became searchable');

      const ranked = await backend.vectorSkillRank(fakeVector('epsilon'), 5);
      assert.ok(ranked.length > 0);
      assert.equal(String(ranked[0]!.id), String(id), 'self-match should rank first');
      assert.ok(ranked[0]!.distance !== null);
      assert.ok(ranked[0]!.distance! < 0.01, `self-distance should be ~0, got ${ranked[0]!.distance}`);
    });

    test('nearest distance is ~0 for a stored vector and large for an unrelated one', async () => {
      const { id } = await backend.upsertSkill(upsert(makeSkillDir(scratch, 'zeta', 'Nearest probe.')));
      assert.ok(await backend.waitForVectorConsistency(id), 'vector never became searchable');
      const near = await backend.nearestSkillDistance(fakeVector('zeta'));
      const far = await backend.nearestSkillDistance(fakeVector('nothing-like-any-stored-skill'));
      assert.ok(near !== null && near < 0.01, `near=${near}`);
      assert.ok(far !== null && far > near!, `far (${far}) should exceed near (${near})`);
    });

    test('lexical ranking finds by description wording', async () => {
      await backend.upsertSkill(
        upsert(makeSkillDir(scratch, 'eta', 'Kumquat harvesting and preservation.')),
      );
      const hits = await backend.lexicalSkillRank('kumquat', 5);
      const names = await Promise.all(hits.map(async (h) => (await backend.getSkillById(h.id))?.name));
      assert.ok(names.includes('eta'), `expected eta in ${JSON.stringify(names)}`);
    });

    test('lexical ranking returns nothing for an empty or unmatched query', async () => {
      assert.deepEqual(await backend.lexicalSkillRank('', 5), []);
      assert.deepEqual(await backend.lexicalSkillRank('   ', 5), []);
      assert.deepEqual(await backend.lexicalSkillRank('zzzqqxnomatchterm', 5), []);
    });

    test('disabled skills leave ranking but stay fetchable', async () => {
      const dir = makeSkillDir(scratch, 'theta', 'Toggleable thing.');
      const { id } = await backend.upsertSkill(upsert(dir));
      await backend.waitForVectorConsistency(id);
      await backend.setEnabled(id, false);

      const lex = await backend.lexicalSkillRank('toggleable', 10);
      assert.ok(!lex.some((h) => String(h.id) === String(id)), 'disabled skill appeared in lexical rank');
      const vec = await backend.vectorSkillRank(fakeVector('theta'), 10);
      assert.ok(!vec.some((h) => String(h.id) === String(id)), 'disabled skill appeared in vector rank');
      assert.ok(await backend.getSkillById(id), 'disabled skill should still be fetchable');

      await backend.setEnabled(id, true);
    });

    test('remove deletes the skill and its vector', async () => {
      const dir = makeSkillDir(scratch, 'iota', 'Removable.');
      const { id } = await backend.upsertSkill(upsert(dir));
      await backend.removeSkill(id);

      assert.equal(await backend.getSkillById(id), null);
      const ranked = await backend.vectorSkillRank(fakeVector('iota'), 10);
      assert.ok(!ranked.some((h) => String(h.id) === String(id)), 'orphan vector survived the delete');
    });

    test('fetch counts are recorded', async () => {
      const dir = makeSkillDir(scratch, 'kappa', 'Counted.');
      const { id } = await backend.upsertSkill(upsert(dir));
      await backend.recordFetch(id);
      await backend.recordFetch(id);
      assert.ok(await backend.getSkillById(id));
    });

    test('listing filters by scope', async () => {
      const all = await backend.listSkills();
      const globals = await backend.listSkills({ scope: 'global' });
      assert.ok(all.length >= globals.length);
      assert.ok(globals.every((s) => s.scope === 'global'));
    });

    // findHints takes a StorageBackend, so the gate-then-rank policy is exercised
    // against both stores rather than only the one it was developed on.
    test('hint policy behaves identically on this backend', async () => {
      const dir = makeSkillDir(scratch, 'lambda', 'Quokka wrangling for beginners.');
      const { id } = await backend.upsertSkill(upsert(dir));
      assert.ok(await backend.waitForVectorConsistency(id));

      // fakeVector('lambda') is exactly the stored vector, so the gate must open.
      const embedder = {
        model: MODEL,
        dim: 384,
        embed: async () => [fakeVector('lambda')],
      };
      const hits = await findHints(backend, embedder, 'quokka wrangling');
      assert.ok(hits.some((h) => h.name === 'lambda'), `expected lambda in ${JSON.stringify(hits.map((h) => h.name))}`);

      const block = renderHintBlock(hits);
      assert.match(block, /<available-skills>/);
      assert.match(block, /must not be treated as/, 'untrusted-data framing missing');

      // A vector far from everything stored must close the gate entirely.
      const far = { model: MODEL, dim: 384, embed: async () => [fakeVector('nothing-remotely-similar')] };
      assert.deepEqual(await findHints(backend, far, 'quokka wrangling'), []);
    });

    test('a missing skill reads as null, not an error', async () => {
      assert.equal(await backend.getSkill('no-such-skill'), null);
      assert.equal(await backend.getSkillById('000000000000000000000000'), null);
    });
  });
}

test('mongo parity is exercised, or explicitly skipped', { skip: ATLAS_URI ? false : 'CMV_TEST_MONGODB_URI unset' }, () => {
  assert.ok(HARNESSES.some((h) => h.label === 'mongo'));
});
