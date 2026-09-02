// Shared helpers for the acceptance tests of the spec-tests plan.
// The plan's deliverables are markdown files under ~/.claude (user-level agents
// and skills), so the "surface" is those files: their frontmatter and body.
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Claude Code honours CLAUDE_CONFIG_DIR as the location of ~/.claude; the plan
// writes "~/.claude/..." throughout, so default to the home directory.
export const CLAUDE_DIR: string = process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');

export const AGENT_PATHS = {
  author: join(CLAUDE_DIR, 'agents', 'test-author.md'),
  arbiter: join(CLAUDE_DIR, 'agents', 'test-arbiter.md'),
  reviewer: join(CLAUDE_DIR, 'agents', 'plan-reviewer.md'),
} as const;

export const SKILL_PATHS = {
  specTests: join(CLAUDE_DIR, 'skills', 'spec-tests', 'SKILL.md'),
  reviewAll: join(CLAUDE_DIR, 'skills', 'review-all', 'SKILL.md'),
} as const;

export interface Doc {
  readonly fields: Readonly<Record<string, string>>;
  readonly body: string;
}

export function exists(path: string): boolean {
  return existsSync(path);
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
}

/**
 * Minimal frontmatter reader for the flat `key: value` block that Claude Code
 * agent and skill files start with. Returns null when the file has no
 * frontmatter block at all.
 */
export function parseDoc(path: string): Doc | null {
  const text = readText(path);
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const fields: Record<string, string> = {};
  for (const line of (m[1] ?? '').split('\n')) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] ?? '';
    let value = (kv[2] ?? '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return { fields, body: m[2] ?? '' };
}

/** Parse a frontmatter doc, failing loudly (as a test failure) when the file is absent. */
export function requireDoc(path: string): Doc {
  if (!existsSync(path)) {
    throw new Error(`expected file at ${path}; the plan lists it under "Files" but it does not exist`);
  }
  const doc = parseDoc(path);
  if (doc === null) {
    throw new Error(`${path} has no frontmatter block (--- ... ---)`);
  }
  return doc;
}

/** `tools: Read, Grep, Glob` or `tools: [Read, Grep]` -> sorted list of names. */
export function toolList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .sort();
}

export function sorted(list: readonly string[]): string[] {
  return [...list].sort();
}
