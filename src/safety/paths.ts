import { isAbsolute, normalize, resolve, sep } from 'node:path';

export class UnsafePathError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`Unsafe skill file path ${JSON.stringify(path)}: ${reason}`);
    this.name = 'UnsafePathError';
    this.path = path;
  }
}

/**
 * S3: skill file paths come from the registry and are used to write to disk, so
 * a hostile entry is an arbitrary-file-write primitive. Validated on push AND on
 * pull — the database is not a trust boundary, because a shared registry (or a
 * direct write to the file) can introduce rows we never validated.
 */
export function assertSafeRelativePath(p: string): string {
  if (p.length === 0) throw new UnsafePathError(p, 'empty');
  if (p.length > 255) throw new UnsafePathError(p, 'too long');

  // Percent-encoding is not meaningful in a filesystem path, and accepting it
  // would let %2e%2e%2f slip past the ".." check on any layer that decodes later.
  if (/%[0-9a-f]{2}/i.test(p)) throw new UnsafePathError(p, 'percent-encoded');
  if (p.includes('\0')) throw new UnsafePathError(p, 'null byte');
  if (isAbsolute(p) || p.startsWith('/') || p.startsWith('\\')) {
    throw new UnsafePathError(p, 'absolute');
  }
  if (/^[a-z]:/i.test(p)) throw new UnsafePathError(p, 'windows drive letter');

  const segments = p.split(/[\\/]/);
  if (segments.includes('..')) throw new UnsafePathError(p, 'parent traversal');
  if (segments.some((s) => s === '' || s === '.')) {
    throw new UnsafePathError(p, 'empty or dot segment');
  }
  if (normalize(p) !== p.split('\\').join('/')) {
    throw new UnsafePathError(p, 'not normalized');
  }
  return p;
}

/**
 * Second gate, applied at write time: even a path that passed validation must
 * resolve to somewhere inside the destination directory.
 */
export function resolveWithin(destDir: string, relPath: string): string {
  assertSafeRelativePath(relPath);
  const base = resolve(destDir);
  const full = resolve(base, relPath);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new UnsafePathError(relPath, `escapes ${base}`);
  }
  return full;
}
