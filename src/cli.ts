#!/usr/bin/env node
import { readdirSync, existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { loadConfig, projectFromCwd } from './config.ts';
import { LocalEmbeddingProvider } from './embed/local.ts';
import { readSkillDir } from './skills/read.ts';
import { SkillBodyChangedError, type Scope } from './skills/registry.ts';
import { materializeSkill } from './skills/materialize.ts';
import { decideHints, maxDistanceFor } from './skills/hints.ts';
import { skillChunks } from './skills/chunks.ts';
import {
  readHintLog, logPath, hubShares, hubWeightsFromLog, conversion, readFetchLog, HUB_MIN_SAMPLE,
  appendFetchLog, fetchEntry, fetchLogPath, FETCH_LOG_SINCE_KEY, type FetchVia,
} from './skills/hint-log.ts';
import { skipPrompt } from './skills/prompt-filter.ts';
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

/**
 * Flags that never take a value. Declared, because otherwise `push --force dir`
 * consumes `dir` as the flag's argument: the directory silently vanishes from the
 * push and the flag reads as a string rather than `true`, so it never takes effect.
 */
const BOOLEAN_FLAGS = new Set(['force', 'untrusted', 'version', 'help', 'json']);

function parseArgs(argv: readonly string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq !== -1 ? a.slice(2, eq) : a.slice(2);
    if (eq !== -1) flags[name] = a.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
    else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) flags[name] = argv[++i]!;
    else flags[name] = true;
  }
  return { positional, flags };
}

/** Opens the registry. Every command goes through this, so there is one code path. */
const open = (): Promise<StorageBackend> => openBackend(embedder.model, config);

const VERSION = '0.1.0';

const USAGE = `cmv — claude-mem-vec v${VERSION}

  skills push <dir...>     Add or update skills (--scope project --project X --tags a,b --force)
                           --untrusted marks them as third-party in hints and listings
  skills list              List registered skills (--scope --project)
  skills show <name>       Show one skill
  skills search <query>    Search the registry
  skills why <prompt>      Explain which skills would be hinted, and why (--json)
  skills pull <name> [dir] Write a skill to .claude/skills/<name>/
  skills rm <name>
  skills enable|disable <name>
  skills stats             Fetch counts per skill
  skills hubs              Skills that get shortlisted on everything, and their rank weight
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
      const res = await backend.upsertSkill({
        source: src,
        embedder,
        scope,
        project,
        tags: tags ?? src.frontmatter.tags,
        origin: dir,
        // Skills fetched from a third-party catalogue are marked so the hint block
        // can label them: their descriptions are strangers' text rendered next to
        // system content, and `local` claims a provenance a clone does not have.
        sourceType: flags['untrusted'] === true ? 'imported' : 'local',
        force: flags['force'] === true,
      });
      const shadow = res.shadowsGlobal ? '  [shadows a global skill]' : '';
      console.log(`${res.status.padEnd(9)} ${res.name} v${res.version}${shadow}`);

      // Reported after the push, not before: duplicates are worth knowing about but
      // are never a reason to refuse a legitimate fork or variant.
      if (res.status !== 'unchanged') {
        // The whole-description chunk, which is what duplicate detection compares.
        const [vector] = await embedder.embed(
          skillChunks(src.frontmatter.name, src.frontmatter.description).slice(0, 1),
        );
        const dupes = vector ? await findDuplicates(backend, src, vector) : [];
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
  // Chunked per skill, so this is a loop rather than one flat batch: the chunk count
  // varies with how many sentences a description has.
  for (const skill of skills) {
    const vectors = await embedder.embed(skillChunks(skill.name, skill.description));
    await backend.replaceVectors(skill.id, vectors, embedder.model);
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
async function cmdLog(args: string[]): Promise<void> {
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
      console.log(`    nearest (gate ${e.threshold.toFixed(3)}): ${near}`);
    }
  }
  const fired = entries.filter((e) => e.fired).length;
  console.log(`\n${fired} of ${entries.length} prompts got a hint  ·  ${logPath(config.dataDir)}`);

  // The whole log, not the window shown: conversion is a rate, and a rate over the
  // last twenty prompts is mostly zero by accident. But only from the moment loads
  // started being recorded — shortlists before that have nothing to match against.
  // (An earlier version folded in each skill's last_fetched_at from the database to
  // cover that era; it dated one load per skill into a period with no load log, and
  // its duplicate check compared timestamps taken by two separate clock reads, so it
  // would have double-counted every real load. cmv skills stats keeps the lifetime view.)
  const backend = await open();
  const since = await backend.getMeta(FETCH_LOG_SINCE_KEY);
  await backend.close();
  if (since === null) {
    console.log('conversion: load logging has not started yet, so the rate is not measurable');
    console.log('  (it starts the first time the MCP server, the Skill-tool hook, skills pull or skills show runs on this build)');
    return;
  }
  const c = conversion(readHintLog(config.dataDir, 100_000), readFetchLog(config.dataDir), { since });
  const pct = (n: number, d: number): string => (d === 0 ? 'n/a' : `${((n / d) * 100).toFixed(1)}%`);
  const byVia = ['mcp', 'skill', 'pull', 'show'].map((v) => `${v} ${c.byVia[v] ?? 0}`).join(', ');
  console.log(`conversion since ${since.slice(0, 16).replace('T', ' ')} (when load logging began):`);
  console.log(`  ${c.shortlists} shortlists  ·  ${c.loads} loads (${byVia})  ·  ${fetchLogPath(config.dataDir)}`);
  console.log(`  ${c.hintedFirst} of ${c.loads} loads were hinted first (${pct(c.hintedFirst, c.loads)})`);
  console.log(`  ${c.converted} of ${c.shortlists} shortlists were followed by a load they named within 30 min (${pct(c.converted, c.shortlists)})`);
  if (c.hintedFirst > 0) {
    console.log(`  project matched on ${c.projectMatched} of ${c.hintedFirst} credited loads`);
  }
}

/**
 * A body leaving the registry is a load, whichever door it went through. Written
 * to the same log the MCP server writes, so `cmv log` sees all of them.
 */
async function noteFetch(backend: StorageBackend, skillId: number, name: string, via: FetchVia): Promise<void> {
  const at = new Date().toISOString();
  await backend.setMetaIfAbsent(FETCH_LOG_SINCE_KEY, at);
  // `show` is a person reading at the terminal, not Claude loading — stats stays
  // "which skills Claude actually loaded".
  if (via !== 'show') await backend.recordFetch(skillId);
  appendFetchLog(config.dataDir, fetchEntry({ project: projectFromCwd(process.cwd()), name, via }));
}

/**
 * The skills that fire on everything. A description about Claude, agents or plans
 * is near every prompt in a Claude Code session, and the log makes that visible: a
 * skill in half the shortlists is not telling you anything about this prompt.
 */
function cmdHubs(): void {
  const entries = readHintLog(config.dataDir, 100_000);
  const shares = hubShares(entries);
  const fired = entries.filter((e) => !e.prompt.startsWith('[tool:') && e.fired).length;
  if (shares.length === 0) { console.log('no fired shortlists in the log yet'); return; }

  console.log(`over ${fired} fired shortlists${fired < HUB_MIN_SAMPLE ? ` (weights apply from ${HUB_MIN_SAMPLE})` : ''}:\n`);
  console.log(`  ${'skill'.padEnd(36)} ${'fires'.padStart(5)}  ${'share'.padStart(5)}  weight`);
  for (const s of shares.slice(0, 25)) {
    console.log(
      `  ${s.name.padEnd(36)} ${String(s.fires).padStart(5)}  ${(s.share * 100).toFixed(0).padStart(4)}%  ${s.weight.toFixed(2)}`,
    );
  }
  console.log('\nweight multiplies the fused rank score; 1.00 is no change. CMV_HUB_DEMOTE=off disables it.');
  console.log('a skill you never want offered: cmv skills disable <name>');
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
      // A worker serving an older build answers every hook from code that is no
      // longer on disk, which looks like nothing being wrong at all.
      const health = res.ok ? ((await res.json()) as { stale?: boolean }) : null;
      const note = health?.stale === true
        ? `responding on ${config.workerPort} — running an older build, retires on its next request`
        : `responding on ${config.workerPort}`;
      line(res.ok, 'worker', res.ok ? note : `HTTP ${res.status}`);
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

async function cmdWhy(prompt: string, json = false): Promise<void> {
  if (!prompt.trim()) throw new Error('usage: cmv skills why "<prompt>"');
  if (!json) console.log(`prompt: ${JSON.stringify(prompt)}\n`);
  if (skipPrompt(prompt)) {
    if (json) { console.log(JSON.stringify({ skipped: true, hints: [] })); return; }
    console.log('  a single word, or machine output (a system tag, a log line, a traceback) — the hook skips it');
    return;
  }
  const backend = await open();
  const weights = config.hubDemote ? hubWeightsFromLog(config.dataDir) : new Map<string, number>();
  const decision = await decideHints(backend, embedder, prompt, {
    project: projectFromCwd(process.cwd()),
    maxDistance: config.hintMaxDistance,
    hubWeights: weights,
    margin: config.hintMargin,
    // The worker passes config.hintLimit (worker/server.ts); this omitted it and fell
    // back to DEFAULT_HINT_LIMIT, so `why` reported 8 entries while the hook injected
    // CMV_SKILL_HINT_LIMIT of them. A command whose whole job is "explain what would
    // be hinted" has to read the same knobs the hinting path reads.
    limit: config.hintLimit,
  });
  const hints = decision.hints;
  const skillCount = await backend.enabledSkillCount();
  const gate = config.hintMaxDistance ?? maxDistanceFor(skillCount);

  // --json exists so a caller can offer the *gated* list rather than a raw search.
  // search_skills has no gate and no margin: it returns whatever limit it is given,
  // so a picker built on it presents eight options with two real ones. This is the
  // same decideHints the hook runs, descriptions included, in one call.
  if (json) {
    console.log(JSON.stringify({
      skipped: false,
      gate,
      cutoff: decision.cutoff,
      nearest: decision.nearest,
      hints: hints.map((h) => ({
        name: h.name,
        description: h.description,
        distance: h.distance,
        score: h.score,
        untrusted: h.untrusted,
        shadowsGlobal: h.shadowsGlobal,
      })),
    }));
    await backend.close();
    return;
  }

  if (hints.length === 0) {
    console.log('  no skills pass the relevance gate — nothing would be injected');
  } else {
    console.log(`  gate: ${gate.toFixed(4)} at ${skillCount} skills; each entry below passes it on its own`);
    if (decision.cutoff < gate) {
      console.log(`  cutoff: ${decision.cutoff.toFixed(4)} — nearest ${decision.nearest?.toFixed(4)} + margin ${config.hintMargin}; entries must be within reach of the leader, not merely under the gate`);
    }
    console.log('  would inject, ranked by RRF over both arms (× hub weight):');
    for (const h of hints) {
      const w = weights.get(h.name);
      const weighted = w === undefined ? '' : `  ×${w.toFixed(2)}`;
      console.log(`    ${h.name.padEnd(28)} distance=${h.distance?.toFixed(4) ?? 'n/a'}  score=${h.score.toFixed(4)}${weighted}`);
    }
  }
  // The rejected tail is what makes the threshold tunable, so show it.
  const v = (await embedder.embed([prompt]))[0];
  if (v) {
    console.log('\n  nearest by vector distance (what the gate reads):');
    for (const hit of (await backend.vectorSkillRank(v, 6))) {
      const skill = await backend.getSkillById(hit.id);
      const mark = (hit.distance ?? 1) <= gate ? '+' : '-';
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
  if (group === 'log') return cmdLog(rest.length ? rest : positional.slice(1));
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
    case 'why': return cmdWhy(rest.join(' '), flags['json'] === true);
    case 'hubs': return cmdHubs();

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
      await noteFetch(backend, skill.id, skill.name, 'show');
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
      // A pull is a load: get_skill's own output tells the model to run it for the
      // bundled files, and the materialized copy becomes a native Skill from here on.
      await noteFetch(backend, skill.id, skill.name, 'pull');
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
