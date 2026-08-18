import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

/**
 * S5: the worker is unauthenticated local HTTP otherwise, so any process on the
 * machine could forge observations or read memory back. The token file is 0600 and
 * only readable by the user whose hooks need it.
 */
export function tokenPath(dataDir: string): string {
  return join(dataDir, 'worker.token');
}

export function ensureToken(dataDir: string): string {
  const path = tokenPath(dataDir);
  if (existsSync(path)) return readFileSync(path, 'utf8').trim();

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  writeFileSync(path, token, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}

export function readToken(dataDir: string): string | null {
  const path = tokenPath(dataDir);
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
}

export function tokenMatches(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * S5: reject anything a browser could originate. A page cannot forge an absent
 * Origin header nor a 127.0.0.1 Host, so this closes DNS rebinding against the
 * daemon — an attacker-controlled name resolving to 127.0.0.1 still arrives with
 * its own Host value.
 */
export function originIsSafe(headers: IncomingHttpHeaders): boolean {
  if (headers.origin !== undefined) return false;
  const host = (headers.host ?? '').split(':')[0];
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}
