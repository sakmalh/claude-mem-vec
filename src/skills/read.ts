import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { assertSafeRelativePath } from '../safety/paths.ts';
import { parseFrontmatter, type Frontmatter } from './frontmatter.ts';
import { LIMITS } from './limits.ts';

export interface SkillFile {
  readonly path: string;
  readonly content: Buffer;
  readonly encoding: 'utf8' | 'base64';
}

export interface SkillSource {
  readonly frontmatter: Frontmatter;
  readonly body: string;
  readonly files: readonly SkillFile[];
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store']);

/** Heuristic split so text files stay diffable in the DB and binaries survive intact. */
function isProbablyText(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8000);
  if (sample.includes(0)) return false;
  return Buffer.from(sample.toString('utf8'), 'utf8').equals(sample);
}

export function readSkillDir(dir: string): SkillSource {
  const body = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const frontmatter = parseFrontmatter(body);

  if (Buffer.byteLength(body) > LIMITS.bodyBytes) {
    throw new Error(`SKILL.md exceeds ${LIMITS.bodyBytes} bytes`);
  }
  if (frontmatter.description.length > LIMITS.descriptionChars) {
    throw new Error(`description exceeds ${LIMITS.descriptionChars} characters`);
  }

  const files: SkillFile[] = [];
  let total = Buffer.byteLength(body);

  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = join(current, entry.name);

      // S3: a symlink inside a skill directory is a read primitive pointing at
      // anything on disk — ~/.ssh, /etc/shadow. lstat, never stat.
      if (lstatSync(abs).isSymbolicLink()) {
        throw new Error(`Refusing to follow symlink in skill directory: ${relative(dir, abs)}`);
      }
      if (entry.isDirectory()) { walk(abs); continue; }
      if (!entry.isFile()) continue;

      const rel = relative(dir, abs).split(sep).join('/');
      if (rel === 'SKILL.md') continue;
      assertSafeRelativePath(rel);

      const content = readFileSync(abs);
      if (content.byteLength > LIMITS.fileBytes) {
        throw new Error(`${rel} exceeds ${LIMITS.fileBytes} bytes`);
      }
      total += content.byteLength;
      if (total > LIMITS.totalBytes) throw new Error(`skill exceeds ${LIMITS.totalBytes} bytes in total`);
      if (files.length >= LIMITS.fileCount) throw new Error(`skill exceeds ${LIMITS.fileCount} files`);

      files.push({ path: rel, content, encoding: isProbablyText(content) ? 'utf8' : 'base64' });
    }
  };
  walk(dir);

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { frontmatter, body, files };
}
