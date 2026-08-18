#!/usr/bin/env node
import { readdirSync, existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { loadConfig, projectFromCwd } from './config.ts';
import { openDb, assertEmbeddingModel, rowid, transaction } from './db/open.ts';
import { LocalEmbeddingProvider } from './embed/local.ts';
import { readSkillDir } from './skills/read.ts';
import {
  pushSkill, getSkill, getSkillById, listSkills, removeSkill, materializeSkill,
  setEnabled, SkillBodyChangedError, type Scope,
} from './skills/registry.ts';
import { findHints } from './skills/hints.ts';
import { openBackend } from './storage/index.ts';
import { readToken } from './worker/token.ts';
import { findDuplicates, formatDuplicateWarning } from './skills/duplicates.ts';
import { diffLines, render, summarize } from './skills/diff.ts';
import { importFromClaudeMem } from './db/import-claude-mem.ts';
import { SqliteBackend } from './storage/sqlite-backend.ts';
import { searchSkills } from './search/hybrid.ts';

const config = loadConfig();
const embedder = new LocalEmbeddingProvider();

interface Flags { [k: string]: string | boolean }

function parseArgs(argv: readonly string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) flags[a.slice(2)] = argv[++i]!;
    else flags[a.slice(2)] = true;
  }
  return { positional, flags };
}

const db = () => {
  const d = openDb(config.dbPath);
  assertEmbeddingModel(d, embedder.model);
  return d;
};

const VERSION = '0.1.0';

const USAGE = `cmv — claude-mem-vec v${VERSION}

  skills push <dir...>     Add or update skills (--scope project --project X --tags a,b --force)
  skills list              List registered skills (--scope --project)
  skills show <name>       Show one skill
  skills search <query>    Search the registry
  skills why <prompt>      Explain which skills would be hinted, and why
  skills pull <name> [dir] Write a skill to .claude/skills/<name>/
  skills rm <name>
  skills enable|disable <name>
  skills stats             Fetch counts per skill
  skills dupes             Find skills that say the same thing under different names
  skills diff <name> <dir> Show what pushing <dir> would change (review before --force)
  reindex                  Re-embed every skill with the current model

  doctor                   Check the install: database, model, worker, registry
  --version                Print the version

  import --from-claude-mem [path]
                           Import observations from a claude-mem database.
                           Reproduces the Part B retrieval evaluation; see
                           docs/retrieval-evaluation.md.
`;

async function cmdPush(dirs: string[], flags: Flags): Promise<void> {
  if (dirs.length === 0) throw new Error('usage: cmv skills push <dir...>');
  const scope: Scope = flags['scope'] === 'project' ? 'project' : 'global';
  const project = scope === 'project'
    ? String(flags['project'] ?? projectFromCwd(process.cwd()))
    : null;
  const tags = typeof flags['tags'] === 'string'
    ? flags['tags'].split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const d = db();
  // A directory of skill directories is the common case (a plugin's skills/ folder).
  const targets = dirs.flatMap((dir) => {
    const abs = resolve(dir);
    if (!existsSync(abs)) throw new Error(`no such directory: ${dir}`);
    if (!statSync(abs).isDirectory()) throw new Error(`not a directory: ${dir}`);
    if (existsSync(join(abs, 'SKILL.md'))) return [abs];
    return readdirSync(abs)
      .map((n) => join(abs, n))
      .filter((p) => statSync(p).isDirectory() && existsSync(join(p, 'SKILL.md')));
  });
  if (targets.length === 0) throw new Error('no SKILL.md found in the given paths');

  for (const dir of targets) {
    try {
      const res = await pushSkill(d, embedder, readSkillDir(dir), {
        scope, project, source: dir,
        ...(tags ? { tags } : {}),
        ...(flags['force'] === true ? { force: true } : {}),
      });
      const shadow = res.shadowsGlobal ? '  [shadows a global skill]' : '';
      console.log(`${res.status.padEnd(9)} ${res.name} v${res.version}${shadow}`);

      // Reported after the push, not before: duplicates are worth knowing about but
      // are never a reason to refuse a legitimate fork or variant.
      if (res.status !== 'unchanged') {
        const src = readSkillDir(dir);
        const vec = (await embedder.embed([`${res.name}\n${src.frontmatter.description}`]))[0];
        if (vec) {
          const dupes = await findDuplicates(new SqliteBackend(d), src, vec);
          if (dupes.length > 0) console.error(formatDuplicateWarning(res.name, dupes));
        }
      }
    } catch (err) {
      if (err instanceof SkillBodyChangedError) {
        console.error(`refused   ${basename(dir)}: ${err.message}`);
        process.exitCode = 1;
      } else throw err;
    }
  }
}

/**
 * The first thing to run when something is wrong. Reports what is actually true
 * rather than what should be, and never throws — a diagnostic that dies on the
 * first problem cannot report the rest.
 */
/**
 * Re-embeds every skill with the currently configured model.
 *
 * Vectors from different models are not comparable, so a model change invalidates
 * the whole registry; assertEmbeddingModel refuses to open until this has run.
 */
async function cmdReindex(): Promise<void> {
  const d = openDb(config.dbPath);
  const rows = d.prepare('SELECT id, name, description FROM skills ORDER BY id').all() as Array<{
    id: number; name: string; description: string;
  }>;
  if (rows.length === 0) { console.log('registry is empty — nothing to reindex'); return; }

  console.log(`re-embedding ${rows.length} skills with ${embedder.model}`);
  const vectors = await embedder.embed(rows.map((r) => `${r.name}\n${r.description}`));

  transaction(d, () => {
    const del = d.prepare('DELETE FROM skills_vec WHERE skill_id = ?');
    const ins = d.prepare('INSERT INTO skills_vec(skill_id, embedding) VALUES (?,?)');
    rows.forEach((r, i) => { del.run(rowid(r.id)); ins.run(rowid(r.id), vectors[i]!); });
    d.prepare('UPDATE skills SET embedding_model = ?').run(embedder.model);
    d.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('embedding_model', ?)`).run(embedder.model);
  });
  console.log(`reindexed ${rows.length} skills`);
  d.close();
}

async function cmdDoctor(): Promise<void> {
  const line = (ok: boolean | null, label: string, detail: string): void => {
    const mark = ok === null ? '·' : ok ? '✓' : '✗';
    console.log(`  ${mark} ${label.padEnd(22)} ${detail}`);
  };

  console.log(`cmv v${VERSION}   node ${process.version}\n`);
  line(null, 'data dir', config.dataDir);
  line(null, 'backend', config.mongoUri ? `mongodb (${config.mongoDbName})` : `sqlite (${config.dbPath})`);

  let backend: Awaited<ReturnType<typeof openBackend>> | null = null;
  try {
    backend = await openBackend(embedder.model, config);
    const skills = await backend.listSkills();
    const enabled = skills.filter((s) => s.enabled).length;
    line(true, 'database', `reachable — ${skills.length} skills (${enabled} enabled)`);
    line(backend.nativeVectorSearch, 'vector index',
      backend.nativeVectorSearch ? 'native' : 'in-process scan (no native index)');
  } catch (err) {
    line(false, 'database', err instanceof Error ? err.message.slice(0, 60) : String(err));
  }

  try {
    const t0 = Date.now();
    const [v] = await embedder.embed(['health check']);
    line(!!v, 'embedding model', `${embedder.model} — ${Date.now() - t0}ms, ${v?.length ?? 0} dims`);
  } catch (err) {
    line(false, 'embedding model', err instanceof Error ? err.message.slice(0, 60) : String(err));
  }

  const token = readToken(config.dataDir);
  if (!token) {
    line(null, 'worker', 'not started (starts on first prompt)');
  } else {
    try {
      const res = await fetch(`http://${config.workerHost}:${config.workerPort}/health`, {
        method: 'POST',
        headers: { 'x-cmv-token': token },
        signal: AbortSignal.timeout(3000),
      });
      line(res.ok, 'worker', res.ok ? `responding on ${config.workerPort}` : `HTTP ${res.status}`);
    } catch {
      // A stale token with no listener is the signature of a crashed worker.
      line(false, 'worker', `not responding on ${config.workerPort} (restarts on next prompt)`);
    }
  }

  await backend?.close();
}

async function cmdImport(flags: Flags): Promise<void> {
  const src =
    typeof flags['from-claude-mem'] === 'string'
      ? flags['from-claude-mem']
      : join(homedir(), '.claude-mem', 'claude-mem.db');

  console.log(`importing from ${src}`);
  const stats = await importFromClaudeMem(db(), embedder, src, {
    onProgress: (done, total) => {
      if (done % 256 === 0 || done === total) console.log(`  ${done}/${total}`);
    },
  });
  console.log(
    `imported ${stats.observations} observations across ${stats.sessions} sessions ` +
      `(${stats.skipped} already present, ${stats.redacted} had secrets redacted)`,
  );
}

async function cmdWhy(prompt: string): Promise<void> {
  if (!prompt.trim()) throw new Error('usage: cmv skills why "<prompt>"');
  const d = db();
  const hints = await findHints(new SqliteBackend(d), embedder, prompt, {
    project: projectFromCwd(process.cwd()),
  });
  console.log(`prompt: ${JSON.stringify(prompt)}\n`);
  if (hints.length === 0) {
    console.log('  no skills pass the relevance gate — nothing would be injected');
  } else {
    // The gate is one decision for the whole prompt (nearest vector distance);
    // ranking within it is BM25. Printing the gate distance per row would repeat
    // the same number and imply a per-skill measurement that does not exist.
    console.log(`  gate: nearest distance ${hints[0]?.distance?.toFixed(4) ?? 'n/a'} <= ${config.hintMaxDistance}`);
    console.log('  would inject, ranked by BM25:');
    for (const h of hints) {
      console.log(`    ${h.name.padEnd(20)} score=${h.score.toFixed(4)}`);
    }
  }
  // The rejected tail is what makes the threshold tunable, so show it.
  const v = (await embedder.embed([prompt]))[0] ?? null;
  const all = searchSkills(d, prompt, v, { limit: 8 });
  console.log('\n  nearest by vector distance (what the gate reads):');
  for (const hit of all.slice(0, 6)) {
    const s = getSkillById(d, hit.id);
    const mark = (hit.distance ?? 1) <= config.hintMaxDistance ? '+' : '-';
    console.log(`   ${mark} ${(s?.name ?? '?').padEnd(20)} distance=${hit.distance?.toFixed(4) ?? 'n/a'}`);
  }
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [group, sub, ...rest] = positional;

  // --version/--help arrive as flags; -v/-h stay positional, since parseArgs only
  // treats a double dash as a flag marker.
  if (flags['version'] === true || group === '-v') { console.log(VERSION); return; }
  if (flags['help'] === true || group === '-h' || group === undefined) {
    console.log(USAGE);
    return;
  }
  if (group === 'doctor') return cmdDoctor();
  if (group === 'reindex') return cmdReindex();
  if (group === 'import') return cmdImport(flags);
  if (group !== 'skills' || sub === undefined) {
    console.error(`unknown command: ${[group, sub].filter(Boolean).join(' ')}\n`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  switch (sub) {
    case 'push': return cmdPush(rest, flags);
    case 'why': return cmdWhy(rest.join(' '));

    case 'list': {
      const rows = listSkills(db(), {
        ...(typeof flags['scope'] === 'string' ? { scope: flags['scope'] as Scope } : {}),
        ...(typeof flags['project'] === 'string' ? { project: flags['project'] } : {}),
      });
      if (rows.length === 0) { console.log('registry is empty'); return; }
      for (const s of rows) {
        const where = s.scope === 'project' ? `project:${s.project}` : 'global';
        const flag = s.enabled ? '' : ' (disabled)';
        const trust = s.sourceType === 'local' ? '' : ` [${s.sourceType}]`;
        console.log(`${s.name.padEnd(20)} v${String(s.version).padEnd(3)} ${where.padEnd(16)}${trust}${flag}  ${s.description.slice(0, 60)}`);
      }
      return;
    }

    case 'show': {
      const s = getSkill(db(), rest[0] ?? '', projectFromCwd(process.cwd()));
      if (!s) { console.error(`no skill named ${rest[0]}`); process.exitCode = 1; return; }
      console.log(`${s.name}  v${s.version}  ${s.scope}${s.project ? `:${s.project}` : ''}  [${s.sourceType}]`);
      console.log(`tags: ${s.tags.join(', ') || '—'}\nchecksum: ${s.checksum.slice(0, 16)}\n`);
      console.log(s.body);
      return;
    }

    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) throw new Error('usage: cmv skills search <query>');
      const d = db();
      const v = (await embedder.embed([q]))[0] ?? null;
      const hits = searchSkills(d, q, v, { limit: 10 });
      if (hits.length === 0) { console.log('no matching skills'); return; }
      for (const hit of hits) {
        const s = getSkillById(d, hit.id);
        console.log(`${(s?.name ?? '?').padEnd(20)} score=${hit.score.toFixed(4)}  ${s?.description.slice(0, 60) ?? ''}`);
      }
      return;
    }

    case 'pull': {
      const d = db();
      const name = rest[0] ?? '';
      const s = getSkill(d, name, projectFromCwd(process.cwd()));
      if (!s) { console.error(`no skill named ${name}`); process.exitCode = 1; return; }
      const dest = rest[1] ?? join(process.cwd(), '.claude', 'skills', s.name);
      for (const f of materializeSkill(d, s.id, dest)) console.log(`wrote ${f}`);
      return;
    }

    case 'rm': {
      const d = db();
      const s = getSkill(d, rest[0] ?? '');
      if (!s) { console.error(`no skill named ${rest[0]}`); process.exitCode = 1; return; }
      removeSkill(d, s.id);
      console.log(`removed ${s.name}`);
      return;
    }

    case 'enable':
    case 'disable': {
      const d = db();
      const s = getSkill(d, rest[0] ?? '');
      if (!s) { console.error(`no skill named ${rest[0]}`); process.exitCode = 1; return; }
      setEnabled(d, s.id, sub === 'enable');
      console.log(`${sub}d ${s.name}`);
      return;
    }

    case 'diff': {
      const [name, dir] = rest;
      if (!name || !dir) throw new Error('usage: cmv skills diff <name> <dir>');
      const d = db();
      const stored = getSkill(d, name, projectFromCwd(process.cwd()));
      if (!stored) { console.error(`no skill named ${name}`); process.exitCode = 1; return; }

      const incoming = readSkillDir(resolve(dir));
      const lines = diffLines(stored.body, incoming.body);
      const { added, removed } = summarize(lines);
      if (added === 0 && removed === 0) { console.log(`${name}: no changes`); return; }

      console.log(`${name}  v${stored.version} -> incoming   +${added} -${removed}\n`);
      console.log(render(lines));
      // Non-zero so a script can gate on "would this change anything".
      process.exitCode = 1;
      return;
    }

    case 'dupes': {
      const d = db();
      const backend = new SqliteBackend(d);
      const skills = await backend.listSkills();
      let found = 0;
      for (const s of skills) {
        const files = await backend.skillFiles(s.id);
        const src = {
          frontmatter: { name: s.name, description: s.description, tags: s.tags },
          body: s.body,
          files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
        };
        const vec = (await embedder.embed([`${s.name}\n${s.description}`]))[0];
        if (!vec) continue;
        const dupes = await findDuplicates(backend, src, vec);
        // Report each pair once.
        const forward = dupes.filter((w) => w.existing > s.name);
        if (forward.length > 0) { console.log(formatDuplicateWarning(s.name, forward)); found += forward.length; }
      }
      console.log(found === 0 ? 'no duplicates found' : `${found} duplicate pair(s)`);
      return;
    }

    case 'stats': {
      const rows = db()
        .prepare('SELECT name, fetched_count, last_fetched_at FROM skills ORDER BY fetched_count DESC')
        .all() as Array<{ name: string; fetched_count: number; last_fetched_at: string | null }>;
      for (const r of rows) {
        console.log(`${r.name.padEnd(20)} ${String(r.fetched_count).padStart(5)}  ${r.last_fetched_at ?? 'never'}`);
      }
      return;
    }

    default:
      console.error(`unknown subcommand: skills ${sub}\n`);
      console.error(USAGE);
      process.exitCode = 2;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
