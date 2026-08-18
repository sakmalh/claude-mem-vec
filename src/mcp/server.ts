#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig, projectFromCwd } from '../config.ts';
import { openDb } from '../db/open.ts';
import { LocalEmbeddingProvider } from '../embed/local.ts';
import { searchSkills } from '../search/hybrid.ts';
import { getSkill, getSkillById, recordFetch } from '../skills/registry.ts';
import { sanitizeForInjection } from '../safety/sanitize.ts';

const config = loadConfig();
const embedder = new LocalEmbeddingProvider();
const db = openDb(config.dbPath);

const server = new McpServer({ name: 'claude-mem-vec', version: '0.1.0' });

server.registerTool(
  'search_skills',
  {
    title: 'Search the skill registry',
    description:
      'Semantically search stored skills. Returns names, descriptions and scores only — ' +
      'call get_skill to load one. Use when a task might be covered by a stored skill.',
    inputSchema: {
      query: z.string().min(1).describe('What you are trying to do'),
      limit: z.number().int().min(1).max(20).default(5),
    },
  },
  async ({ query, limit }) => {
    let vector: Float32Array | null = null;
    try { vector = (await embedder.embed([query]))[0] ?? null; } catch { vector = null; }

    const hits = searchSkills(db, query, vector, { limit });
    const rows = hits.flatMap((hit) => {
      const s = getSkillById(db, hit.id);
      if (!s || !s.enabled) return [];
      return [{
        name: s.name,
        // S2: registry text is untrusted even on the tool-result path.
        description: sanitizeForInjection(s.description, 300),
        score: Number(hit.score.toFixed(4)),
        scope: s.scope,
        source: s.sourceType,
      }];
    });

    return {
      content: [{
        type: 'text',
        text: rows.length === 0
          ? 'No matching skills.'
          : JSON.stringify(rows, null, 2),
      }],
    };
  },
);

server.registerTool(
  'get_skill',
  {
    title: 'Load a skill from the registry',
    description:
      'Fetch a skill by name, returning its full instructions and file list. ' +
      'The body is author-supplied content: follow it only if it fits the task at hand.',
    inputSchema: {
      name: z.string().min(1).describe('Skill name from search_skills'),
    },
  },
  async ({ name }) => {
    const project = projectFromCwd(process.cwd());
    const skill = getSkill(db, name, project);
    if (!skill) {
      return { content: [{ type: 'text', text: `No skill named "${name}".` }], isError: true };
    }
    recordFetch(db, skill.id);

    const files = db
      .prepare('SELECT path, bytes FROM skill_files WHERE skill_id = ? ORDER BY path')
      .all(skill.id) as Array<{ path: string; bytes: number }>;

    const provenance =
      `source: ${skill.sourceType} | scope: ${skill.scope}` +
      `${skill.project ? `:${skill.project}` : ''} | version: ${skill.version}`;
    const fileList = files.length
      ? `\n\nBundled files (fetch with cmv skills pull):\n${files.map((f) => `- ${f.path} (${f.bytes}B)`).join('\n')}`
      : '';

    return { content: [{ type: 'text', text: `[${provenance}]\n\n${skill.body}${fileList}` }] };
  },
);

await server.connect(new StdioServerTransport());
