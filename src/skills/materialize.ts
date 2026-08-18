import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveWithin } from '../safety/paths.ts';
import type { SkillId, StorageBackend } from '../storage/backend.ts';

/**
 * Writes a stored skill to disk for the native Skill tool.
 *
 * S3: paths are re-validated here even though push validated them. The store is
 * not a trust boundary - a shared registry, a restored backup, or a direct write
 * can all introduce rows this process never checked.
 */
export async function materializeSkill(
  backend: StorageBackend,
  id: SkillId,
  destDir: string,
): Promise<string[]> {
  const skill = await backend.getSkillById(id);
  if (!skill) throw new Error(`No skill with id ${String(id)}`);

  const written: string[] = [];
  const skillMd = resolveWithin(destDir, 'SKILL.md');
  mkdirSync(dirname(skillMd), { recursive: true });
  writeFileSync(skillMd, skill.body, 'utf8');
  written.push(skillMd);

  for (const f of await backend.skillFiles(id)) {
    const target = resolveWithin(destDir, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content);
    written.push(target);
  }
  return written;
}
