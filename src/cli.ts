#!/usr/bin/env node
import { readdirSync, existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { loadConfig, projectFromCwd } from './config.ts';
import { LocalEmbeddingProvider } from './embed/local.ts';
import { readSkillDir } from './skills/read.ts';
import { SkillBodyChangedError, type Scope } from './skills/registry.ts';
import { materializeSkill } from './skills/materialize.ts';
import { findHints } from './skills/hints.ts';
import { readHintLog, logPath } from './skills/hint-log.ts';
import { openBackend } from './storage/index.ts';
import type { StorageBackend } from './storage/backend.ts';
import { readToken } from './worker/token.ts';
import { findDuplicates, formatDuplicateWarning } from './skills/duplicates.ts';
import { diffLines, render, summarize } from './skills/diff.ts';
import { importFromClaudeMem } from './db/import-claude-mem.ts';
import { openDb } from './db/open.ts';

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

/** Opens the registry. Every command goes through this, so there is one code path. */
const open = (): Promise<StorageBackend> => openBackend(embedder.model, config);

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

  log [n]                  Recent hint decisions — what fired, what nearly did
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

  const backend = await open();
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
      const src = readSkillDir(dir);
      const vector = (await embedder.embed([`${src.frontmatter.name}\n${src.frontmatter.description}`]))[0];
      if (!vector) throw new Error(`embedding provider returned no vector for ${src.frontmatter.name}`);

      const res = await backend.upsertSkill({
        source: src,
        vector,
        embeddingModel: embedder.model,
        scope,
        project,
        tags: tags ?? src.frontmatter.tags,
        origin: dir,
        sourceType: 'local',
        force: flags['force'] === true,
      });
      const shadow = res.shadowsGlobal ? '  [shadows a global skill]' : '';
      console.log(`${res.status.padEnd(9)} ${res.name} v${res.version}${shadow}`);

      // Reported after the push, not before: duplicates are worth knowing about but
      // are never a reason to refuse a legitimate fork or variant.
      if (res.status !== 'unchanged') {
        const dupes = await findDuplicates(backend, src, vector);
        if (dupes.length > 0) console.error(formatDuplicateWarning(res.name, dupes));
      }
    } catch (err) {
      if (err instanceof SkillBodyChangedError) {
        console.error(`refused   ${basename(dir)}: ${err.message}`);
        process.exitCode = 1;
      } else throw err;
    }
  }
  await backend.close();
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
  const backend = await open();
  const skills = await backend.listSkills();
  if (skills.length === 0) { console.log('registry is empty — nothing to reindex'); return; }

  console.log(`re-embedding ${skills.length} skills with ${embedder.model}`);
  const vectors = await embedder.embed(skills.map((k) => `${k.name}\n${k.description}`));
  for (const [i, skill] of skills.entries()) {
    await backend.replaceVector(skill.id, vectors[i]!, embedder.model);
  }
  console.log(`reindexed ${skills.length} skills`);
  await backend.close();
}

/**
 * Shows what the gate actually decided, prompt by prompt.
 *
 * The injected block is suppressed from the transcript, so without this there is
 * no way to tell "no skill was relevant" from "a skill was offered and ignored" —
 * and no way to see the near-misses that argue for moving the threshold.
 */
function cmdLog(args: string[]): void {
  const limit = Math.min(Math.max(Number(args[0]) || 20, 1), 500);
  const entries = readHintLog(config.dataDir, limit);

  if (entries.length === 0) {
    console.log(`no hint decisions recorded yet (${logPath(config.dataDir)})`);
    console.log('the log fills as you use Claude Code; set CMV_HINT_LOG=off to disable it');
    return;
  }

  for (const e of entries) {
    const when = e.at.slice(5, 16).replace('T', ' ');
    const mark = e.fired ? '✓' : '·';
    const dist = e.nearest === null ? ' n/a ' : e.nearest.toFixed(3);
    console.log(`${mark} ${when}  ${dist}  ${JSON.stringify(e.prompt)}`);
    if (e.fired) {
      console.log(`    injected: ${e.hinted.join(', ')}`);
    } else if (e.nearMisses.length > 0) {
      const near = e.nearMisses.map((m) => `${m.name} ${m.distance.toFixed(3)}`).join(', ');
      console.log(`    nearest (gate ${e.threshold}): ${near}`);
    }
  }
  const fired = entries.filter((e) => e.fired).length;
  console.log(`\n${fired} of ${entries.length} prompts got a hint  ·  ${logPath(config.dataDir)}`);
}

async function cmdDoctor(): Promise<void> {
  const line = (ok: boolean | null, label: string, detail: string): void => {
    const mark = ok === null ? '·' : ok ? '✓' : '✗';
    console.log(`  ${mark} ${label.padEnd(22)} ${detail}`);
  };

  console.log(`cmv v${VERSION}   node ${process.version}\n`);
  line(null, 'data dir', config.dataDir);
  line(null, 'database', config.dbPath);

  let backend: StorageBackend | null = null;
  try {
    backend = await open();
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
  const localDb = openDb(config.dbPath);
  const stats = await importFromClaudeMem(localDb, embedder, src, {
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
  const backend = await open();
  const hints = await findHints(backend, embedder, prompt, {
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
  const v = (await embedder.embed([prompt]))[0];
  if (v) {
    console.log('\n  nearest by vector distance (what the gate reads):');
    for (const hit of (await backend.vectorSkillRank(v, 6))) {
      const skill = await backend.getSkillById(hit.id);
      const mark = (hit.distance ?? 1) <= config.hintMaxDistance ? '+' : '-';
      console.log(`   ${mark} ${(skill?.name ?? '?').padEnd(20)} distance=${hit.distance?.toFixed(4) ?? 'n/a'}`);
    }
  }
  await backend.close();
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
  if (group === 'log') { cmdLog(rest.length ? rest : positional.slice(1)); return; }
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
      const backend = await open();
      const rows = await backend.listSkills({
        ...(typeof flags['scope'] === 'string' ? { scope: flags['scope'] as Scope } : {}),
        ...(typeof flags['project'] === 'string' ? { project: flags['project'] } : {}),
      });
      if (rows.length === 0) { console.log('registry is empty'); await backend.close(); return; }
      for (const skill of rows) {
        const where = skill.scope === 'project' ? `project:${skill.project}` : 'global';
        const off = skill.enabled ? '' : ' (disabled)';
        const trust = skill.sourceType === 'local' ? '' : ` [${skill.sourceType}]`;
        console.log(
          `${skill.name.padEnd(20)} v${String(skill.version).padEnd(3)} ${where.padEnd(16)}` +
            `${trust}${off}  ${skill.description.slice(0, 60)}`,
        );
      }
      await backend.close();
      return;
    }

    case 'show': {
      const backend = await open();
      const skill = await backend.getSkill(rest[0] ?? '', projectFromCwd(process.cwd()));
      if (!skill) { console.error(`no skill named ${rest[0]}`); process.exitCode = 1; await backend.close(); return; }
      console.log(`${skill.name}  v${skill.version}  ${skill.scope}${skill.project ? `:${skill.project}` : ''}  [${skill.sourceType}]`);
      console.log(`tags: ${skill.tags.join(', ') || '—'}\nchecksum: ${skill.checksum.slice(0, 16)}\n`);
      console.log(skill.body);
      await backend.close();
      return;
    }

    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) throw new Error('usage: cmv skills search <query>');
      const backend = await open();
      const hits = await backend.lexicalSkillRank(q, 10);
      if (hits.length === 0) { console.log('no matching skills'); await backend.close(); return; }
      for (const hit of hits) {
        const skill = await backend.getSkillById(hit.id);
        console.log(`${(skill?.name ?? '?').padEnd(20)} score=${hit.score.toFixed(4)}  ${skill?.description.slice(0, 60) ?? ''}`);
      }
      await backend.close();
      return;
    }

    case 'pull': {
      const backend = await open();
      const name = rest[0] ?? '';
      const skill = await backend.getSkill(name, projectFromCwd(process.cwd()));
      if (!skill) { console.error(`no skill named ${name}`); process.exitCode = 1; await backend.close(); return; }
      const dest = rest[1] ?? join(process.cwd(), '.claude', 'skills', skill.name);
      for (const f of await materializeSkill(backend, skill.id, dest)) console.log(`wrote ${f}`);
      await backend.close();
      return;
    }

    case 'rm': {
      const backend = await open();
      const skill = await backend.getSkill(rest[0] ?? '');
      if (!skill) { console.error(`no skill named ${rest[0]}`); process.exitCode = 1; await backend.close(); return; }
      await backend.removeSkill(skill.id);
      console.log(`removed ${skill.name}`);
      await backend.close();
      return;
    }

    case 'enable':
    case 'disable': {
      const backend = await open();
      const skill = await backend.getSkill(rest[0] ?? '');
      if (!skill) { console.error(`no skill named ${rest[0]}`); process.exitCode = 1; await backend.close(); return; }
      await backend.setEnabled(skill.id, sub === 'enable');
      console.log(`${sub}d ${skill.name}`);
      await backend.close();
      return;
    }

    case 'diff': {
      const [name, dir] = rest;
      if (!name || !dir) throw new Error('usage: cmv skills diff <name> <dir>');
      const backend = await open();
      const stored = await backend.getSkill(name, projectFromCwd(process.cwd()));
      if (!stored) { console.error(`no skill named ${name}`); process.exitCode = 1; await backend.close(); return; }

      const incoming = readSkillDir(resolve(dir));
      const lines = diffLines(stored.body, incoming.body);
      const { added, removed } = summarize(lines);
      await backend.close();
      if (added === 0 && removed === 0) { console.log(`${name}: no changes`); return; }

      console.log(`${name}  v${stored.version} -> incoming   +${added} -${removed}\n`);
      console.log(render(lines));
      // Non-zero so a script can gate on "would this change anything".
      process.exitCode = 1;
      return;
    }

    case 'dupes': {
      const backend = await open();
      const skills = await backend.listSkills();
      let found = 0;
      for (const skill of skills) {
        const files = await backend.skillFiles(skill.id);
        const src = {
          frontmatter: { name: skill.name, description: skill.description, tags: skill.tags },
          body: skill.body,
          files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
        };
        const vec = (await embedder.embed([`${skill.name}\n${skill.description}`]))[0];
        if (!vec) continue;
        // Report each pair once.
        const forward = (await findDuplicates(backend, src, vec)).filter((w) => w.existing > skill.name);
        if (forward.length > 0) { console.log(formatDuplicateWarning(skill.name, forward)); found += forward.length; }
      }
      console.log(found === 0 ? 'no duplicates found' : `${found} duplicate pair(s)`);
      await backend.close();
      return;
    }

    case 'stats': {
      const backend = await open();
      for (const r of await backend.skillStats()) {
        console.log(`${r.name.padEnd(20)} ${String(r.fetched).padStart(5)}  ${r.lastFetchedAt ?? 'never'}`);
      }
      await backend.close();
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
