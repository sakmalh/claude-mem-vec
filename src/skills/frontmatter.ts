export interface Frontmatter {
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
}

export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrontmatterError';
  }
}

/**
 * Minimal YAML-frontmatter reader for SKILL.md.
 *
 * Deliberately not a YAML parser: skill frontmatter in practice is flat scalars
 * plus the occasional block scalar, and a real YAML dependency would be the
 * largest attack surface in the project for no gain. Anything it cannot parse is
 * rejected loudly rather than guessed at.
 */
export function parseFrontmatter(source: string): Frontmatter {
  const text = source.replace(/^﻿/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new FrontmatterError('SKILL.md must begin with a --- frontmatter block');

  const fields = parseBlock(match[1]!);
  const name = fields.get('name')?.trim();
  const description = fields.get('description')?.trim();

  if (!name) throw new FrontmatterError('frontmatter is missing "name"');
  if (!description) throw new FrontmatterError('frontmatter is missing "description"');
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    throw new FrontmatterError(
      `invalid skill name ${JSON.stringify(name)}: use lowercase letters, digits and hyphens (max 64)`,
    );
  }

  const rawTags = fields.get('tags')?.trim() ?? '';
  const tags = rawTags
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((t) => t.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);

  return { name, description, tags };
}

function parseBlock(block: string): Map<string, string> {
  const fields = new Map<string, string>();
  const lines = block.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;

    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
    if (!kv) continue;

    const key = kv[1]!;
    let value = kv[2]!;

    // Block scalars (| and >) continue onto following indented lines.
    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const folded = value.startsWith('>');
      const parts: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) {
        parts.push(lines[++i]!.trim());
      }
      value = parts.join(folded ? ' ' : '\n');
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }

    fields.set(key, value);
  }
  return fields;
}
