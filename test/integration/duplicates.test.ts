import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDb } from '../helpers/db.ts';
import { fakeVector, FakeEmbeddingProvider } from '../helpers/fake-embed.ts';
import { SqliteBackend } from '../../src/storage/sqlite-backend.ts';
import { readSkillDir } from '../../src/skills/read.ts';
import { pushSkill } from '../../src/skills/registry.ts';
import { contentChecksumOf, findDuplicates } from '../../src/skills/duplicates.ts';

const embedder = new FakeEmbeddingProvider();

function mk(root: string, name: string, description: string, body: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
  return dir;
}

const DESC = 'Turn a document into slides.';
const BODY = 'Identical instructions here.';

/**
 * skillChecksum hashes the raw SKILL.md, which starts with the frontmatter, so a
 * rename changes it. Content identity has to ignore the name or duplicates under
 * different names are undetectable in principle.
 */
test('content checksum ignores the name, unlike the storage checksum', () => {
  const t = tempDb();
  try {
    const a = readSkillDir(mk(t.dir, 'slides-a', DESC, BODY));
    const b = readSkillDir(mk(t.dir, 'slides-b', DESC, BODY));
    assert.notEqual(a.body, b.body, 'bodies differ only by the frontmatter name');
    assert.equal(contentChecksumOf(a), contentChecksumOf(b), 'rename must not change content identity');
  } finally { t.close(); }
});

test('content checksum still distinguishes genuinely different skills', () => {
  const t = tempDb();
  try {
    const a = readSkillDir(mk(t.dir, 'one', DESC, BODY));
    const b = readSkillDir(mk(t.dir, 'two', DESC, 'Completely different instructions.'));
    const c = readSkillDir(mk(t.dir, 'three', 'A different description.', BODY));
    assert.notEqual(contentChecksumOf(a), contentChecksumOf(b), 'body change missed');
    assert.notEqual(contentChecksumOf(a), contentChecksumOf(c), 'description change missed');
  } finally { t.close(); }
});

test('an identical skill under a different name is reported', async () => {
  const t = tempDb();
  try {
    const backend = new SqliteBackend(t.db);
    await pushSkill(t.db, embedder, readSkillDir(mk(t.dir, 'slides-a', DESC, BODY)), {});

    const b = readSkillDir(mk(t.dir, 'slides-b', DESC, BODY));
    const warnings = await findDuplicates(backend, b, fakeVector('slides-b'));

    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.equal(warnings[0]!.kind, 'identical');
    assert.equal(warnings[0]!.existing, 'slides-a');
  } finally { t.close(); }
});

test('a genuinely distinct skill raises nothing', async () => {
  const t = tempDb();
  try {
    const backend = new SqliteBackend(t.db);
    await pushSkill(t.db, embedder, readSkillDir(mk(t.dir, 'slides', DESC, BODY)), {});

    const other = readSkillDir(mk(t.dir, 'lint', 'Run the linter over changed files.', 'Different work.'));
    assert.deepEqual(await findDuplicates(backend, other, fakeVector('lint')), []);
  } finally { t.close(); }
});

test('a skill is never reported as a duplicate of itself', async () => {
  const t = tempDb();
  try {
    const backend = new SqliteBackend(t.db);
    const dir = mk(t.dir, 'solo', DESC, BODY);
    await pushSkill(t.db, embedder, readSkillDir(dir), {});
    assert.deepEqual(await findDuplicates(backend, readSkillDir(dir), fakeVector('solo')), []);
  } finally { t.close(); }
});

test('duplicate detection is a warning, not a block', async () => {
  const t = tempDb();
  try {
    await pushSkill(t.db, embedder, readSkillDir(mk(t.dir, 'fork-a', DESC, BODY)), {});
    // A fork under a new name is legitimate and must still be storable.
    const res = await pushSkill(t.db, embedder, readSkillDir(mk(t.dir, 'fork-b', DESC, BODY)), {});
    assert.equal(res.status, 'created');
    assert.equal((await new SqliteBackend(t.db).listSkills()).length, 2);
  } finally { t.close(); }
});
