import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Db } from '../db/open.ts';
import { rowid } from '../db/open.ts';
import type { EmbeddingProvider } from '../embed/index.ts';
import { resolveWithin } from '../safety/paths.ts';
import { LIMITS } from './limits.ts';
import type { SkillSource } from './read.ts';

export type Scope = 'global' | 'project';
export type SourceType = 'local' | 'imported' | 'shared';

export interface SkillRow {
  readonly id: number;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly scope: Scope;
  readonly project: string | null;
  readonly tags: readonly string[];
  readonly version: number;
  readonly checksum: string;
  readonly sourceType: SourceType;
  readonly enabled: boolean;
}

export interface PushOptions {
  readonly scope?: Scope;
  readonly project?: string | null;
  readonly tags?: readonly string[];
  readonly source?: string | null;
  readonly sourceType?: SourceType;
  /** Required to overwrite an existing body — see S1. */
  readonly force?: boolean;
}

export interface PushResult {
  readonly id: number;
  readonly name: string;
  readonly version: number;
  readonly status: 'created' | 'updated' | 'unchanged';
  /** True when a project skill now shadows a global one of the same name. */
  readonly shadowsGlobal: boolean;
}

export class SkillBodyChangedError extends Error {
  override readonly name = 'SkillBodyChangedError';
  readonly skill: string;
  constructor(skill: string) {
    super(
      `Skill "${skill}" already exists with a different body. A skill body is a set of ` +
        `instructions Claude will follow, so it is never replaced silently. ` +
        `Review with "cmv skills diff ${skill}", then re-run with --force.`,
    );
    this.skill = skill;
  }
}

/** Embedded text is name + description only — see the note in docs/decisions. */
export const embeddingTextFor = (name: string, description: string): string =>
  `${name}\n${description}`;

const checksumOf = (src: SkillSource): string => {
  const h = createHash('sha256').update(src.body);
  for (const f of src.files) h.update(f.path).update(f.content);
  return h.digest('hex');
};

export async function pushSkill(
  db: Db,
  embedder: EmbeddingProvider,
  src: SkillSource,
  opts: PushOptions = {},
): Promise<PushResult> {
  const scope: Scope = opts.scope ?? 'global';
  const project = scope === 'project' ? (opts.project ?? null) : null;
  if (scope === 'project' && !project) {
    throw new Error('A project-scoped skill requires a project name');
  }

  const { name, description } = src.frontmatter;
  const tags = opts.tags ?? src.frontmatter.tags;
  const checksum = checksumOf(src);
  const now = new Date().toISOString();

  const existing = db
    .prepare(
      `SELECT id, version, checksum, body FROM skills
        WHERE name = ? AND scope = ? AND COALESCE(project,'') = COALESCE(?,'')`,
    )
    .get(name, scope, project) as
    | { id: number; version: number; checksum: string; body: string }
    | undefined;

  if (existing && existing.checksum === checksum) {
    return {
      id: Number(existing.id),
      name,
      version: Number(existing.version),
      status: 'unchanged',
      shadowsGlobal: false,
    };
  }
  // S1: an unreviewed body swap is the worst form of skill injection.
  if (existing && existing.body !== src.body && !opts.force) {
    throw new SkillBodyChangedError(name);
  }

  const vector = (await embedder.embed([embeddingTextFor(name, description)]))[0];
  if (!vector) throw new Error(`Embedding provider returned no vector for skill "${name}"`);
  const version = existing ? Number(existing.version) + 1 : 1;

  db.exec('BEGIN IMMEDIATE');
  try {
    let id: number;
    if (existing) {
      id = Number(existing.id);
      db.prepare(
        `UPDATE skills SET description=?, body=?, tags=?, version=?, checksum=?,
                           source=?, source_type=?, embedding_model=?, updated_at=?
          WHERE id=?`,
      ).run(
        description, src.body, JSON.stringify(tags), version, checksum,
        opts.source ?? null, opts.sourceType ?? 'local', embedder.model, now, id,
      );
    } else {
      db.prepare(
        `INSERT INTO skills(name,description,body,scope,project,tags,version,checksum,
                            source,source_type,embedding_model,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        name, description, src.body, scope, project, JSON.stringify(tags), version,
        checksum, opts.source ?? null, opts.sourceType ?? 'local', embedder.model, now, now,
      );
      id = Number(db.prepare('SELECT last_insert_rowid() AS id').get()!['id']);
    }

    db.prepare(
      `INSERT OR REPLACE INTO skill_versions(skill_id,version,body,checksum,created_at)
       VALUES (?,?,?,?,?)`,
    ).run(id, version, src.body, checksum, now);
    db.prepare(
      `DELETE FROM skill_versions WHERE skill_id=? AND version <= ?`,
    ).run(id, version - LIMITS.retainedVersions);

    db.prepare('DELETE FROM skill_files WHERE skill_id=?').run(id);
    const insFile = db.prepare(
      'INSERT INTO skill_files(skill_id,path,content,encoding,bytes) VALUES (?,?,?,?,?)',
    );
    for (const f of src.files) {
      insFile.run(id, f.path, f.content, f.encoding, f.content.byteLength);
    }

    // vec0 has no foreign keys, so its rows are replaced by hand. The rowid must
    // be a BigInt: node:sqlite binds plain numbers as REAL and vec0 rejects those.
    db.prepare('DELETE FROM skills_vec WHERE skill_id = ?').run(rowid(id));
    db.prepare('INSERT INTO skills_vec(skill_id, embedding) VALUES (?,?)').run(rowid(id), vector);

    db.exec('COMMIT');

    const shadowsGlobal =
      scope === 'project' &&
      db.prepare(`SELECT 1 FROM skills WHERE name=? AND scope='global'`).get(name) !== undefined;

    return { id, name, version, status: existing ? 'updated' : 'created', shadowsGlobal };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const toRow = (r: Record<string, unknown>): SkillRow => ({
  id: Number(r['id']),
  name: String(r['name']),
  description: String(r['description']),
  body: String(r['body']),
  scope: r['scope'] as Scope,
  project: (r['project'] as string | null) ?? null,
  tags: JSON.parse((r['tags'] as string | null) ?? '[]') as string[],
  version: Number(r['version']),
  checksum: String(r['checksum']),
  sourceType: r['source_type'] as SourceType,
  enabled: Number(r['enabled']) === 1,
});

/** Project-scoped skills shadow global ones of the same name. */
export function getSkill(db: Db, name: string, project?: string | null): SkillRow | null {
  const row = db
    .prepare(
      `SELECT * FROM skills
        WHERE name = ?
          AND (scope='global' OR (scope='project' AND project = ?))
        ORDER BY CASE scope WHEN 'project' THEN 0 ELSE 1 END
        LIMIT 1`,
    )
    .get(name, project ?? null) as Record<string, unknown> | undefined;
  return row ? toRow(row) : null;
}

export function getSkillById(db: Db, id: number): SkillRow | null {
  const row = db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? toRow(row) : null;
}

export function listSkills(db: Db, filter: { scope?: Scope; project?: string } = {}): SkillRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.scope) { where.push('scope = ?'); params.push(filter.scope); }
  if (filter.project) { where.push('project = ?'); params.push(filter.project); }
  const sql = `SELECT * FROM skills ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY name`;
  return (db.prepare(sql).all(...params) as Record<string, unknown>[]).map(toRow);
}

export function removeSkill(db: Db, id: number): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    // skill_files and skill_versions cascade; skills_vec cannot, because vec0
    // virtual tables take no part in foreign keys.
    db.prepare('DELETE FROM skills_vec WHERE skill_id = ?').run(rowid(id));
    db.prepare('DELETE FROM skills WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function setEnabled(db: Db, id: number, enabled: boolean): void {
  db.prepare('UPDATE skills SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

export function recordFetch(db: Db, id: number): void {
  db.prepare(
    'UPDATE skills SET fetched_count = fetched_count + 1, last_fetched_at = ? WHERE id = ?',
  ).run(new Date().toISOString(), id);
}

/**
 * Write a stored skill to disk for the native Skill tool.
 *
 * S3: paths are re-validated here even though push validated them. The database
 * is not a trust boundary — a shared registry, a restored backup, or a direct
 * INSERT can all introduce rows this process never checked.
 */
export function materializeSkill(db: Db, id: number, destDir: string): string[] {
  const skill = getSkillById(db, id);
  if (!skill) throw new Error(`No skill with id ${id}`);

  const written: string[] = [];
  const skillMd = resolveWithin(destDir, 'SKILL.md');
  mkdirSync(dirname(skillMd), { recursive: true });
  writeFileSync(skillMd, skill.body, 'utf8');
  written.push(skillMd);

  const files = db
    .prepare('SELECT path, content, encoding FROM skill_files WHERE skill_id = ? ORDER BY path')
    .all(id) as Array<{ path: string; content: Uint8Array; encoding: string }>;

  for (const f of files) {
    const target = resolveWithin(destDir, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(f.content));
    written.push(target);
  }
  return written;
}
