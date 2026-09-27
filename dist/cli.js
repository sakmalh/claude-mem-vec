#!/usr/bin/env node

// src/cli.ts
import { readdirSync as readdirSync2, existsSync as existsSync4, statSync as statSync2 } from "node:fs";
import { basename, join as join5, resolve as resolve2 } from "node:path";
import { homedir as homedir2 } from "node:os";

// src/config.ts
import { homedir } from "node:os";
import { join } from "node:path";

// src/safety/sanitize.ts
var HINT_BLOCK_TAG = "available-skills";
var FENCE = new RegExp(`<\\s*/?\\s*${HINT_BLOCK_TAG}\\s*/?\\s*>`, "gi");
function sanitizeForInjection(raw, maxLength = 200) {
  const flattened = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(FENCE, "[tag removed]").replace(/\s+/g, " ").trim();
  return flattened.length <= maxLength ? flattened : flattened.slice(0, maxLength - 1).trimEnd() + "\u2026";
}

// src/skills/hints.ts
var CALIBRATED_MAX_DISTANCE = 0.78;
var CALIBRATED_AT_SKILLS = 19;
var DISTANCE_PER_DECADE = 0.12;
var MIN_MAX_DISTANCE = 0.45;
var MAX_MAX_DISTANCE = 0.85;
function maxDistanceFor(skillCount) {
  if (skillCount <= 0) return CALIBRATED_MAX_DISTANCE;
  const decades = Math.log10(skillCount / CALIBRATED_AT_SKILLS);
  const scaled = CALIBRATED_MAX_DISTANCE - DISTANCE_PER_DECADE * decades;
  return Math.min(MAX_MAX_DISTANCE, Math.max(MIN_MAX_DISTANCE, scaled));
}
var DEFAULT_HINT_LIMIT = 8;
var DEFAULT_ACTIVITY_HINT_LIMIT = 1;
var DEFAULT_HINT_MARGIN = 0.25;
async function decideHints(backend, embedder2, prompt, opts = {}) {
  const limit = Math.min(opts.limit ?? DEFAULT_HINT_LIMIT, 10);
  const maxDistance = opts.maxDistance ?? maxDistanceFor(await backend.enabledSkillCount());
  let vector = null;
  try {
    vector = (await embedder2.embed([prompt]))[0] ?? null;
  } catch {
    vector = null;
  }
  if (!vector) return { hints: [], nearest: null, threshold: maxDistance, cutoff: maxDistance, nearMisses: [] };
  const nearest = await backend.nearestSkillDistance(vector);
  if (nearest === null || nearest > maxDistance) {
    const near = await backend.vectorSkillRank(vector, 3);
    const nearMisses = [];
    for (const hit of near) {
      const skill = await backend.getSkillById(hit.id);
      if (skill && hit.distance !== null) nearMisses.push({ name: skill.name, distance: hit.distance });
    }
    return { hints: [], nearest, threshold: maxDistance, cutoff: maxDistance, nearMisses };
  }
  const candidates = await backend.fusedSkillRank(prompt, vector, limit * 4);
  const globalNames = new Set((await backend.listSkills({ scope: "global" })).map((s) => s.name));
  const entryGate = opts.entryGate ?? true;
  const cutoff = Math.min(maxDistance, nearest + (opts.margin ?? DEFAULT_HINT_MARGIN));
  const passes = (c) => !entryGate || c.distance !== null && c.distance <= cutoff;
  const weights = opts.hubWeights;
  const seen = /* @__PURE__ */ new Set();
  const ranked = [];
  for (const c of candidates) {
    if (!passes(c)) continue;
    const skill = await backend.getSkillById(c.id);
    if (!skill || !skill.enabled) continue;
    if (seen.has(skill.name)) continue;
    if (skill.scope === "project" && skill.project !== (opts.project ?? null)) continue;
    seen.add(skill.name);
    ranked.push({ skill, c, score: c.score * (weights?.get(skill.name) ?? 1) });
  }
  ranked.sort((a, b) => b.score - a.score);
  const hints = ranked.slice(0, limit).map(({ skill, c, score }) => ({
    name: sanitizeForInjection(skill.name, 64),
    description: sanitizeForInjection(skill.description, 200),
    score,
    distance: c.distance ?? nearest,
    shadowsGlobal: skill.scope === "project" && globalNames.has(skill.name),
    untrusted: skill.sourceType !== "local"
  }));
  return { hints, nearest, threshold: maxDistance, cutoff, nearMisses: [] };
}

// src/config.ts
var int = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
var list = (v, fallback) => v === void 0 ? fallback : v.split(",").map((s) => s.trim()).filter(Boolean);
var DEFAULT_SKIP_TOOLS = [
  "ListMcpResourcesTool",
  "SlashCommand",
  "Skill",
  "TodoWrite",
  "AskUserQuestion"
];
function loadConfig(env = process.env) {
  const dataDir = env["CMV_DATA_DIR"] ?? join(homedir(), ".claude-mem-vec");
  return {
    dataDir,
    dbPath: env["CMV_DB_PATH"] ?? join(dataDir, "memory.db"),
    // Haiku: this runs on every tool call, so the cost profile rules. Override with
    // CMV_MODEL (e.g. claude-opus-5) if you would rather pay for richer summaries.
    model: env["CMV_MODEL"] ?? "claude-haiku-4-5",
    // 37711, because claude-mem holds 37700 and both may run side by side.
    workerPort: int(env["CMV_WORKER_PORT"], 37711),
    workerHost: "127.0.0.1",
    skipTools: list(env["CMV_SKIP_TOOLS"], DEFAULT_SKIP_TOOLS),
    contextObservations: int(env["CMV_CONTEXT_OBSERVATIONS"], 30),
    hintLimit: int(env["CMV_SKILL_HINT_LIMIT"], DEFAULT_HINT_LIMIT),
    hintMaxDistance: env["CMV_SKILL_HINT_THRESHOLD"] === void 0 ? void 0 : Number(env["CMV_SKILL_HINT_THRESHOLD"]),
    hintMargin: env["CMV_SKILL_HINT_MARGIN"] === void 0 ? DEFAULT_HINT_MARGIN : int(env["CMV_SKILL_HINT_MARGIN"], DEFAULT_HINT_MARGIN),
    // 0 disables mid-turn hinting entirely, which is the escape hatch for anyone who
    // finds any interruption worse than a missed skill.
    activityHintBudget: Number(env["CMV_ACTIVITY_HINT_BUDGET"] ?? 3),
    activityHintLimit: Number(env["CMV_ACTIVITY_HINT_LIMIT"] ?? DEFAULT_ACTIVITY_HINT_LIMIT),
    excludedProjects: list(env["CMV_EXCLUDED_PROJECTS"], []),
    hintLog: (env["CMV_HINT_LOG"] ?? "on").toLowerCase() !== "off",
    hubDemote: (env["CMV_HUB_DEMOTE"] ?? "on").toLowerCase() !== "off",
    hintShow: ["1", "on", "true"].includes((env["CMV_HINT_SHOW"] ?? "").toLowerCase())
  };
}
var projectFromCwd = (cwd) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? "unknown";

// src/embed/index.ts
var EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
var EMBEDDING_DIM = 384;

// src/embed/local.ts
var LocalEmbeddingProvider = class {
  model = EMBEDDING_MODEL;
  dim = EMBEDDING_DIM;
  #extractor = null;
  #load() {
    this.#extractor ??= import("@huggingface/transformers").then(
      (m) => m.pipeline("feature-extraction", EMBEDDING_MODEL)
    );
    return this.#extractor;
  }
  /** Warm the model without embedding anything, so the first real call is fast. */
  async warmup() {
    await this.#load();
  }
  async embed(texts) {
    if (texts.length === 0) return [];
    const extractor = await this.#load();
    const out = await extractor(texts, { pooling: "mean", normalize: true });
    return out.tolist().map((v) => {
      if (v.length !== EMBEDDING_DIM) {
        throw new Error(`Expected ${EMBEDDING_DIM} dims, got ${v.length}`);
      }
      return Float32Array.from(v);
    });
  }
};

// src/skills/read.ts
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join as join2, relative, sep as sep2 } from "node:path";

// src/safety/paths.ts
import { isAbsolute, normalize, resolve, sep } from "node:path";
var UnsafePathError = class extends Error {
  path;
  constructor(path, reason) {
    super(`Unsafe skill file path ${JSON.stringify(path)}: ${reason}`);
    this.name = "UnsafePathError";
    this.path = path;
  }
};
function assertSafeRelativePath(p) {
  if (p.length === 0) throw new UnsafePathError(p, "empty");
  if (p.length > 255) throw new UnsafePathError(p, "too long");
  if (/%[0-9a-f]{2}/i.test(p)) throw new UnsafePathError(p, "percent-encoded");
  if (p.includes("\0")) throw new UnsafePathError(p, "null byte");
  if (isAbsolute(p) || p.startsWith("/") || p.startsWith("\\")) {
    throw new UnsafePathError(p, "absolute");
  }
  if (/^[a-z]:/i.test(p)) throw new UnsafePathError(p, "windows drive letter");
  const segments = p.split(/[\\/]/);
  if (segments.includes("..")) throw new UnsafePathError(p, "parent traversal");
  if (segments.some((s) => s === "" || s === ".")) {
    throw new UnsafePathError(p, "empty or dot segment");
  }
  if (normalize(p) !== p.split("\\").join("/")) {
    throw new UnsafePathError(p, "not normalized");
  }
  return p;
}
function resolveWithin(destDir, relPath) {
  assertSafeRelativePath(relPath);
  const base = resolve(destDir);
  const full = resolve(base, relPath);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new UnsafePathError(relPath, `escapes ${base}`);
  }
  return full;
}

// src/skills/frontmatter.ts
var FrontmatterError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "FrontmatterError";
  }
};
function parseFrontmatter(source) {
  const text = source.replace(/^﻿/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new FrontmatterError("SKILL.md must begin with a --- frontmatter block");
  const fields = parseBlock(match[1]);
  const name = fields.get("name")?.trim();
  const description = fields.get("description")?.trim();
  if (!name) throw new FrontmatterError('frontmatter is missing "name"');
  if (!description) throw new FrontmatterError('frontmatter is missing "description"');
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    throw new FrontmatterError(
      `invalid skill name ${JSON.stringify(name)}: use lowercase letters, digits and hyphens (max 64)`
    );
  }
  const rawTags = fields.get("tags")?.trim() ?? "";
  const tags = rawTags.replace(/^\[|\]$/g, "").split(",").map((t) => t.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  return { name, description, tags };
}
function parseBlock(block) {
  const fields = /* @__PURE__ */ new Map();
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let value = kv[2];
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const folded = value.startsWith(">");
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        parts.push(lines[++i].trim());
      }
      value = parts.join(folded ? " " : "\n");
    } else if (value.startsWith('"') && value.endsWith('"') && value.length > 1 || value.startsWith("'") && value.endsWith("'") && value.length > 1) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n");
    }
    fields.set(key, value);
  }
  return fields;
}

// src/skills/limits.ts
var LIMITS = {
  bodyBytes: 512 * 1024,
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  fileCount: 100,
  descriptionChars: 2e3,
  retainedVersions: 20
};

// src/skills/read.ts
var SKIP_DIRS = /* @__PURE__ */ new Set([".git", "node_modules", "__pycache__", ".DS_Store"]);
function isProbablyText(buf) {
  const sample = buf.subarray(0, 8e3);
  if (sample.includes(0)) return false;
  return Buffer.from(sample.toString("utf8"), "utf8").equals(sample);
}
function readSkillDir(dir) {
  const body = readFileSync(join2(dir, "SKILL.md"), "utf8");
  const frontmatter = parseFrontmatter(body);
  if (Buffer.byteLength(body) > LIMITS.bodyBytes) {
    throw new Error(`SKILL.md exceeds ${LIMITS.bodyBytes} bytes`);
  }
  if (frontmatter.description.length > LIMITS.descriptionChars) {
    throw new Error(`description exceeds ${LIMITS.descriptionChars} characters`);
  }
  const files = [];
  let total = Buffer.byteLength(body);
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = join2(current, entry.name);
      if (lstatSync(abs).isSymbolicLink()) {
        throw new Error(`Refusing to follow symlink in skill directory: ${relative(dir, abs)}`);
      }
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(dir, abs).split(sep2).join("/");
      if (rel === "SKILL.md") continue;
      assertSafeRelativePath(rel);
      const content = readFileSync(abs);
      if (content.byteLength > LIMITS.fileBytes) {
        throw new Error(`${rel} exceeds ${LIMITS.fileBytes} bytes`);
      }
      total += content.byteLength;
      if (total > LIMITS.totalBytes) throw new Error(`skill exceeds ${LIMITS.totalBytes} bytes in total`);
      if (files.length >= LIMITS.fileCount) throw new Error(`skill exceeds ${LIMITS.fileCount} files`);
      files.push({ path: rel, content, encoding: isProbablyText(content) ? "utf8" : "base64" });
    }
  };
  walk(dir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { frontmatter, body, files };
}

// src/skills/registry.ts
import { createHash } from "node:crypto";

// src/db/open.ts
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as sqliteVec from "sqlite-vec";

// src/db/schema.ts
var SCHEMA_VERSION = 2;
var EMBEDDING_DIM2 = 384;
var V1 = `
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE sessions (
  session_id         TEXT PRIMARY KEY,
  project            TEXT NOT NULL,
  cwd                TEXT,
  title              TEXT,
  status             TEXT NOT NULL DEFAULT 'active'
                       CHECK(status IN ('active','completed','failed')),
  prompt_counter     INTEGER NOT NULL DEFAULT 0,
  started_at_epoch   INTEGER NOT NULL,
  completed_at_epoch INTEGER
);
CREATE INDEX ix_sessions_project ON sessions(project, started_at_epoch DESC);

CREATE TABLE observations (
  id                 INTEGER PRIMARY KEY,
  session_id         TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  project            TEXT NOT NULL,
  cwd                TEXT,
  type               TEXT NOT NULL,
  title              TEXT NOT NULL,
  subtitle           TEXT,
  facts              TEXT,
  narrative          TEXT,
  concepts           TEXT,
  files_read         TEXT,
  files_modified     TEXT,
  prompt_number      INTEGER,
  tool_use_id        TEXT,
  content_hash       TEXT NOT NULL,
  generated_by_model TEXT,
  embedding_text     TEXT NOT NULL,
  embedding_model    TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  created_at_epoch   INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_obs_hash    ON observations(project, content_hash);
CREATE INDEX        ix_obs_recent  ON observations(project, created_at_epoch DESC);
CREATE INDEX        ix_obs_session ON observations(session_id);
CREATE INDEX        ix_obs_type    ON observations(project, type);

CREATE VIRTUAL TABLE observations_fts USING fts5(
  title, subtitle, narrative, content='observations', content_rowid='id');

CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
  INSERT INTO observations_fts(rowid, title, subtitle, narrative)
  VALUES (new.id, new.title, new.subtitle, new.narrative);
END;
CREATE TRIGGER observations_ad AFTER DELETE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, title, subtitle, narrative)
  VALUES ('delete', old.id, old.title, old.subtitle, old.narrative);
END;
CREATE TRIGGER observations_au AFTER UPDATE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, title, subtitle, narrative)
  VALUES ('delete', old.id, old.title, old.subtitle, old.narrative);
  INSERT INTO observations_fts(rowid, title, subtitle, narrative)
  VALUES (new.id, new.title, new.subtitle, new.narrative);
END;

CREATE TABLE summaries (
  id               INTEGER PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  project          TEXT NOT NULL,
  request          TEXT,
  investigated     TEXT,
  learned          TEXT,
  completed        TEXT,
  next_steps       TEXT,
  files_read       TEXT,
  files_edited     TEXT,
  embedding_model  TEXT,
  created_at_epoch INTEGER NOT NULL
);
CREATE INDEX ix_summaries_project ON summaries(project, created_at_epoch DESC);

CREATE TABLE prompts (
  id               INTEGER PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  project          TEXT NOT NULL,
  prompt_number    INTEGER NOT NULL,
  text             TEXT NOT NULL,
  created_at_epoch INTEGER NOT NULL,
  UNIQUE(session_id, prompt_number)
);

CREATE TABLE skills (
  id              INTEGER PRIMARY KEY,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL,
  body            TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK(scope IN ('global','project')),
  project         TEXT,
  tags            TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  checksum        TEXT NOT NULL,
  source          TEXT,
  source_type     TEXT NOT NULL DEFAULT 'local'
                    CHECK(source_type IN ('local','imported','shared')),
  enabled         INTEGER NOT NULL DEFAULT 1,
  embedding_model TEXT NOT NULL,
  fetched_count   INTEGER NOT NULL DEFAULT 0,
  last_fetched_at TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
-- A global and a project skill may share a name (project shadows global);
-- two skills at the same scope may not.
CREATE UNIQUE INDEX ux_skills ON skills(name, scope, COALESCE(project,''));

CREATE TABLE skill_files (
  id       INTEGER PRIMARY KEY,
  skill_id INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  path     TEXT NOT NULL,
  content  BLOB NOT NULL,
  encoding TEXT NOT NULL DEFAULT 'utf8' CHECK(encoding IN ('utf8','base64')),
  bytes    INTEGER NOT NULL,
  UNIQUE(skill_id, path)
);

CREATE TABLE skill_versions (
  id         INTEGER PRIMARY KEY,
  skill_id   INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  body       TEXT NOT NULL,
  checksum   TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(skill_id, version)
);

CREATE VIRTUAL TABLE skills_fts USING fts5(
  name, description, tags, content='skills', content_rowid='id');

CREATE TRIGGER skills_ai AFTER INSERT ON skills BEGIN
  INSERT INTO skills_fts(rowid, name, description, tags)
  VALUES (new.id, new.name, new.description, new.tags);
END;
CREATE TRIGGER skills_ad AFTER DELETE ON skills BEGIN
  INSERT INTO skills_fts(skills_fts, rowid, name, description, tags)
  VALUES ('delete', old.id, old.name, old.description, old.tags);
END;
CREATE TRIGGER skills_au AFTER UPDATE ON skills BEGIN
  INSERT INTO skills_fts(skills_fts, rowid, name, description, tags)
  VALUES ('delete', old.id, old.name, old.description, old.tags);
  INSERT INTO skills_fts(rowid, name, description, tags)
  VALUES (new.id, new.name, new.description, new.tags);
END;

CREATE TABLE queue (
  id               INTEGER PRIMARY KEY,
  session_id       TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK(kind IN ('observation','summarize')),
  tool_name        TEXT,
  tool_input       TEXT,
  tool_response    TEXT,
  tool_use_id      TEXT,
  cwd              TEXT,
  project          TEXT NOT NULL,
  prompt_number    INTEGER,
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK(status IN ('pending','processing','failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  claimed_at_epoch INTEGER,
  created_at_epoch INTEGER NOT NULL
);
-- Retried hooks must not enqueue the same tool call twice. NULL tool_use_id is
-- exempt, which is why the index is partial.
CREATE UNIQUE INDEX ux_queue_tool ON queue(session_id, tool_use_id)
  WHERE tool_use_id IS NOT NULL;
CREATE INDEX ix_queue_claim ON queue(status, created_at_epoch);
`;
var VEC_TABLES = `
CREATE VIRTUAL TABLE IF NOT EXISTS observations_vec USING vec0(
  observation_id INTEGER PRIMARY KEY,
  project TEXT PARTITION KEY,
  embedding FLOAT[${EMBEDDING_DIM2}] distance_metric=cosine);

CREATE VIRTUAL TABLE IF NOT EXISTS skills_vec USING vec0(
  skill_id INTEGER PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIM2}] distance_metric=cosine);
`;
var V2 = `
DROP TABLE IF EXISTS skills_vec;
CREATE VIRTUAL TABLE skills_vec USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  skill_id INTEGER,
  chunk_index INTEGER,
  embedding FLOAT[${EMBEDDING_DIM2}] distance_metric=cosine);
`;
var MIGRATIONS = [V1, V2];

// src/db/open.ts
var rowid = (n) => BigInt(n);
function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
function openDb(path, opts = {}) {
  const inMemory = path === ":memory:";
  if (!inMemory) {
    mkdirSync(dirname(path), { recursive: true, mode: 448 });
  }
  const db = new DatabaseSync(path, { allowExtension: true });
  db.enableLoadExtension(true);
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  migrate(db);
  if (!inMemory && !opts.unsafePermissions) {
    chmodSync(dirname(path), 448);
    chmodSync(path, 384);
  }
  return db;
}
function readVersion(db) {
  const hasMeta = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`).get();
  if (!hasMeta) return 0;
  const row = db.prepare(`SELECT v FROM meta WHERE k='schema_version'`).get();
  return Number(row?.v ?? 0);
}
function assertNotNewer(current) {
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema v${current} is newer than this build (v${SCHEMA_VERSION}). Upgrade claude-mem-vec.`
    );
  }
}
function migrate(db) {
  assertNotNewer(readVersion(db));
  if (readVersion(db) < SCHEMA_VERSION) {
    transaction(db, () => {
      const current = readVersion(db);
      assertNotNewer(current);
      for (let v = current; v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v]);
      if (current < SCHEMA_VERSION) {
        db.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('schema_version', ?)`).run(
          String(SCHEMA_VERSION)
        );
      }
    });
  }
  db.exec(VEC_TABLES);
  db.prepare(`INSERT OR IGNORE INTO meta(k, v) VALUES ('embedding_dim', ?)`).run(
    String(EMBEDDING_DIM2)
  );
}
function assertEmbeddingModel(db, model) {
  const row = db.prepare(`SELECT v FROM meta WHERE k='embedding_model'`).get();
  if (!row) {
    db.prepare(`INSERT INTO meta(k, v) VALUES ('embedding_model', ?)`).run(model);
    return;
  }
  if (row.v !== model) {
    throw new Error(
      `Database was built with embedding model "${row.v}" but "${model}" is configured. Re-embed with "cmv reindex" or restore the previous model.`
    );
  }
}

// src/skills/chunks.ts
var MAX_SKILL_CHUNKS = 8;
var CHUNK_ID_STRIDE = 16;
var MIN_CHUNK_CHARS = 12;
var MAX_CHUNK_CHARS = 400;
function skillChunks(name, description) {
  const whole = `${name}
${description}`;
  const sentences = description.split(/(?<=[.!?])\s+|;\s+/).map((s) => s.trim()).filter((s) => s.length >= MIN_CHUNK_CHARS).map((s) => `${name}. ${s}`.slice(0, MAX_CHUNK_CHARS));
  const out = [];
  for (const c of [whole, ...sentences]) {
    if (!out.includes(c)) out.push(c);
    if (out.length >= MAX_SKILL_CHUNKS) break;
  }
  return out;
}
var chunkRowid = (skillId, index) => BigInt(skillId) * BigInt(CHUNK_ID_STRIDE) + BigInt(index);

// src/skills/registry.ts
var SkillBodyChangedError = class extends Error {
  name = "SkillBodyChangedError";
  skill;
  constructor(skill) {
    super(
      `Skill "${skill}" already exists with a different body. A skill body is a set of instructions Claude will follow, so it is never replaced silently. Review with "cmv skills diff ${skill}", then re-run with --force.`
    );
    this.skill = skill;
  }
};
var embeddingTextsFor = (name, description) => skillChunks(name, description);
var skillChecksum = (src) => {
  const h = createHash("sha256").update(src.body);
  for (const f of src.files) h.update(f.path).update(f.content);
  return h.digest("hex");
};
async function pushSkill(db, embedder2, src, opts = {}) {
  const scope = opts.scope ?? "global";
  const project = scope === "project" ? opts.project ?? null : null;
  if (scope === "project" && !project) {
    throw new Error("A project-scoped skill requires a project name");
  }
  const { name, description } = src.frontmatter;
  const tags = opts.tags ?? src.frontmatter.tags;
  const checksum = skillChecksum(src);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const existing = db.prepare(
    `SELECT id, version, checksum, body FROM skills
        WHERE name = ? AND scope = ? AND COALESCE(project,'') = COALESCE(?,'')`
  ).get(name, scope, project);
  if (existing && existing.checksum === checksum) {
    return {
      id: Number(existing.id),
      name,
      version: Number(existing.version),
      status: "unchanged",
      shadowsGlobal: false
    };
  }
  if (existing && existing.body !== src.body && !opts.force) {
    throw new SkillBodyChangedError(name);
  }
  const chunks = embeddingTextsFor(name, description);
  const vectors = await embedder2.embed(chunks);
  if (vectors.length !== chunks.length || vectors.some((v) => !v)) {
    throw new Error(`Embedding provider returned no vector for skill "${name}"`);
  }
  const version = existing ? Number(existing.version) + 1 : 1;
  const result = transaction(db, () => {
    let id;
    if (existing) {
      id = Number(existing.id);
      db.prepare(
        `UPDATE skills SET description=?, body=?, tags=?, version=?, checksum=?,
                           source=?, source_type=?, embedding_model=?, updated_at=?
          WHERE id=?`
      ).run(
        description,
        src.body,
        JSON.stringify(tags),
        version,
        checksum,
        opts.source ?? null,
        opts.sourceType ?? "local",
        embedder2.model,
        now,
        id
      );
    } else {
      db.prepare(
        `INSERT INTO skills(name,description,body,scope,project,tags,version,checksum,
                            source,source_type,embedding_model,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        name,
        description,
        src.body,
        scope,
        project,
        JSON.stringify(tags),
        version,
        checksum,
        opts.source ?? null,
        opts.sourceType ?? "local",
        embedder2.model,
        now,
        now
      );
      id = Number(db.prepare("SELECT last_insert_rowid() AS id").get()["id"]);
    }
    db.prepare(
      `INSERT OR REPLACE INTO skill_versions(skill_id,version,body,checksum,created_at)
       VALUES (?,?,?,?,?)`
    ).run(id, version, src.body, checksum, now);
    db.prepare(
      `DELETE FROM skill_versions WHERE skill_id=? AND version <= ?`
    ).run(id, version - LIMITS.retainedVersions);
    db.prepare("DELETE FROM skill_files WHERE skill_id=?").run(id);
    const insFile = db.prepare(
      `INSERT INTO skill_files(skill_id,path,content,encoding,bytes)
       VALUES (?,?,COALESCE(?, X''),?,?)`
    );
    for (const f of src.files) {
      insFile.run(id, f.path, f.content, f.encoding, f.content.byteLength);
    }
    db.prepare("DELETE FROM skills_vec WHERE skill_id = ?").run(rowid(id));
    const insVec = db.prepare(
      "INSERT INTO skills_vec(chunk_id, skill_id, chunk_index, embedding) VALUES (?,?,?,?)"
    );
    vectors.forEach((v, i) => insVec.run(chunkRowid(id, i), rowid(id), rowid(i), v));
    return id;
  });
  const shadowsGlobal = scope === "project" && db.prepare(`SELECT 1 FROM skills WHERE name=? AND scope='global'`).get(name) !== void 0;
  return {
    id: result,
    name,
    version,
    status: existing ? "updated" : "created",
    shadowsGlobal
  };
}
var toRow = (r) => ({
  id: Number(r["id"]),
  name: String(r["name"]),
  description: String(r["description"]),
  body: String(r["body"]),
  scope: r["scope"],
  project: r["project"] ?? null,
  tags: JSON.parse(r["tags"] ?? "[]"),
  version: Number(r["version"]),
  checksum: String(r["checksum"]),
  sourceType: r["source_type"],
  enabled: Number(r["enabled"]) === 1
});
function getSkill(db, name, project) {
  const row = db.prepare(
    `SELECT * FROM skills
        WHERE name = ?
          AND (scope='global' OR (scope='project' AND project = ?))
        ORDER BY CASE scope WHEN 'project' THEN 0 ELSE 1 END
        LIMIT 1`
  ).get(name, project ?? null);
  return row ? toRow(row) : null;
}
function getSkillById(db, id) {
  const row = db.prepare("SELECT * FROM skills WHERE id = ?").get(id);
  return row ? toRow(row) : null;
}
function listSkills(db, filter = {}) {
  const where = [];
  const params = [];
  if (filter.scope) {
    where.push("scope = ?");
    params.push(filter.scope);
  }
  if (filter.project) {
    where.push("project = ?");
    params.push(filter.project);
  }
  const sql = `SELECT * FROM skills ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY name`;
  return db.prepare(sql).all(...params).map(toRow);
}
function removeSkill(db, id) {
  transaction(db, () => {
    db.prepare("DELETE FROM skills_vec WHERE skill_id = ?").run(rowid(id));
    db.prepare("DELETE FROM skills WHERE id = ?").run(id);
  });
}
function setEnabled(db, id, enabled) {
  db.prepare("UPDATE skills SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
}
function recordFetch(db, id) {
  db.prepare(
    "UPDATE skills SET fetched_count = fetched_count + 1, last_fetched_at = ? WHERE id = ?"
  ).run((/* @__PURE__ */ new Date()).toISOString(), id);
}
function getMeta(db, key) {
  const row = db.prepare("SELECT v FROM meta WHERE k = ?").get(key);
  return row?.v ?? null;
}
function setMetaIfAbsent(db, key, value) {
  db.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES (?, ?)").run(key, value);
}

// src/skills/materialize.ts
import { mkdirSync as mkdirSync2, writeFileSync } from "node:fs";
import { dirname as dirname2 } from "node:path";
async function materializeSkill(backend, id, destDir) {
  const skill = await backend.getSkillById(id);
  if (!skill) throw new Error(`No skill with id ${String(id)}`);
  const written = [];
  const skillMd = resolveWithin(destDir, "SKILL.md");
  mkdirSync2(dirname2(skillMd), { recursive: true });
  writeFileSync(skillMd, skill.body, "utf8");
  written.push(skillMd);
  for (const f of await backend.skillFiles(id)) {
    const target = resolveWithin(destDir, f.path);
    mkdirSync2(dirname2(target), { recursive: true });
    writeFileSync(target, f.content);
    written.push(target);
  }
  return written;
}

// src/skills/hint-log.ts
import { appendFileSync, existsSync, readFileSync as readFileSync2, renameSync, statSync } from "node:fs";
import { join as join3 } from "node:path";
var MAX_BYTES = 2 * 1024 * 1024;
var logPath = (dataDir) => join3(dataDir, "hints.jsonl");
function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync2(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return out;
}
function readHintLog(dataDir, limit = 20) {
  return readJsonl(logPath(dataDir)).slice(-limit).reverse();
}
var isPromptEntry = (e) => !e.prompt.startsWith("[tool:");
var HUB_MIN_SAMPLE = 30;
var HUB_FLOOR = 0.1;
function hubShares(entries) {
  const fired = entries.filter((e) => isPromptEntry(e) && e.fired);
  const counts = /* @__PURE__ */ new Map();
  for (const e of fired) for (const name of e.hinted) counts.set(name, (counts.get(name) ?? 0) + 1);
  const total = fired.length;
  return [...counts].map(([name, fires]) => {
    const share = fires / total;
    const weight = total < HUB_MIN_SAMPLE ? 1 : Math.max(HUB_FLOOR, 1 - share);
    return { name, fires, share, weight };
  }).sort((a, b) => b.fires - a.fires || a.name.localeCompare(b.name));
}
function hubWeights(entries) {
  return new Map(hubShares(entries).filter((h) => h.weight < 1).map((h) => [h.name, h.weight]));
}
function hubWeightsFromLog(dataDir) {
  return hubWeights(readJsonl(logPath(dataDir)));
}
var fetchLogPath = (dataDir) => join3(dataDir, "fetches.jsonl");
var FETCH_LOG_SINCE_KEY = "fetch_log_since";
function fetchEntry(args) {
  return { at: (/* @__PURE__ */ new Date()).toISOString(), project: args.project, name: args.name, via: args.via };
}
var isModelLoad = (f) => f.via === void 0 || f.via !== "show";
function appendFetchLog(dataDir, entry) {
  try {
    if (!existsSync(dataDir)) return;
    appendFileSync(fetchLogPath(dataDir), JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 384 });
  } catch {
  }
}
function readFetchLog(dataDir) {
  return readJsonl(fetchLogPath(dataDir));
}
var CONVERSION_WINDOW_MS = 30 * 60 * 1e3;
function conversion(hints, fetches, opts = {}) {
  const windowMs = opts.windowMs ?? CONVERSION_WINDOW_MS;
  const since = opts.since ?? null;
  const at = (s) => Date.parse(s);
  const inRange = (s) => since === null || at(s) >= at(since);
  const shortlists = hints.filter((e) => isPromptEntry(e) && e.fired && inRange(e.at));
  const counted = fetches.filter((f) => inRange(f.at));
  const loads = counted.filter(isModelLoad);
  const credits = (s, f) => s.hinted.includes(f.name) && at(f.at) >= at(s.at) && at(f.at) - at(s.at) <= windowMs;
  const converted = shortlists.filter((s) => loads.some((f) => credits(s, f))).length;
  const hinted = loads.filter((f) => shortlists.some((s) => credits(s, f)));
  const projectMatched = hinted.filter((f) => f.project !== "unknown" && shortlists.some((s) => credits(s, f) && s.project === f.project)).length;
  const byVia = {};
  for (const f of counted) {
    const via = f.via ?? "mcp";
    byVia[via] = (byVia[via] ?? 0) + 1;
  }
  return {
    since,
    shortlists: shortlists.length,
    converted,
    loads: loads.length,
    hintedFirst: hinted.length,
    byVia,
    projectMatched
  };
}

// src/skills/prompt-filter.ts
var SYSTEM_TAG = /^\s*<(task-notification|system-reminder|local-command-caveat|local-command-stdout|command-name|command-message)\b/i;
var PROGRAM_OUTPUT = [
  /^\s*Traceback \(most recent call last\)/,
  /^\s*(INFO|DEBUG|WARN(ING)?|ERROR|FATAL|TRACE)[: ]/,
  /^\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/,
  // timestamped log line
  /^\s*\(Use `node --trace-warnings/,
  /^\s*\(node:\d+\) /,
  // node process warning
  /^\s*at \S+ \(.+:\d+:\d+\)\s*$/,
  // bare stack frame
  /^\s*\{\s*"[^"]+"\s*:/
  // a JSON object
];
function isMachinePrompt(prompt) {
  if (SYSTEM_TAG.test(prompt)) return true;
  const firstLine = prompt.trimStart().split("\n", 1)[0] ?? "";
  return PROGRAM_OUTPUT.some((re) => re.test(firstLine));
}
function isBarePrompt(prompt) {
  return prompt.trim().split(/\s+/).filter(Boolean).length < 2;
}
var skipPrompt = (prompt) => isBarePrompt(prompt) || isMachinePrompt(prompt);

// src/safety/fts.ts
function toFtsQuery(raw) {
  const terms = raw.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((t) => t.length > 0 && t.length <= 64).slice(0, 32);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
}

// src/search/hybrid.ts
var RRF_K = 60;
var ARM_LIMIT = 50;
var VEC_ARM_LIMIT = ARM_LIMIT * 8;
var clampLimit = (n) => Math.min(Math.max(Math.trunc(n ?? 10), 1), 100);
function searchSkills(db, queryText, queryVector, opts = {}) {
  return fuse(db, {
    // A skill is scored by its closest chunk, not by an average: the whole point of
    // indexing sentences separately is that one matching trigger should count for as
    // much as if the description said nothing else.
    // MATERIALIZED is load-bearing: without it SQLite folds the aggregate into the
    // vec0 scan, and vec0 rejects any KNN query carrying more than a bare
    // `ORDER BY distance`.
    vecSql: `WITH knn AS MATERIALIZED (
               SELECT v.skill_id AS id, v.distance AS distance
                 FROM skills_vec v
                WHERE v.embedding MATCH :qvec AND k = ${VEC_ARM_LIMIT})
             SELECT id, min(distance) AS distance,
                    ROW_NUMBER() OVER (ORDER BY min(distance)) AS rank
               FROM knn GROUP BY id`,
    lexSql: `SELECT f.rowid AS id,
                    ROW_NUMBER() OVER (ORDER BY f.rank) AS rank
               FROM skills_fts f
              WHERE skills_fts MATCH :qtext
              LIMIT ${ARM_LIMIT}`,
    table: "skills",
    extraFilter: "s.enabled = 1",
    queryText,
    queryVector,
    opts
  });
}
function fuse(db, spec) {
  const { opts } = spec;
  const limit = clampLimit(opts.limit);
  const ftsQuery = toFtsQuery(spec.queryText);
  const hasVec = spec.queryVector != null;
  const hasLex = ftsQuery.length > 0;
  if (!hasVec && !hasLex) return [];
  const params = {};
  if (opts.project !== void 0) params["project"] = opts.project;
  if (hasVec) params["qvec"] = spec.queryVector;
  if (hasLex) params["qtext"] = ftsQuery;
  const ctes = [];
  if (hasVec) ctes.push(`vec AS (${spec.vecSql})`);
  if (hasLex) ctes.push(`lex AS (${spec.lexSql})`);
  const sql = `
    WITH ${ctes.join(", ")}
    SELECT s.id AS id,
           ${hasVec ? "vec.rank" : "NULL"} AS vec_rank,
           ${hasLex ? "lex.rank" : "NULL"} AS lex_rank,
           ${hasVec ? "vec.distance" : "NULL"} AS distance,
           ${hasVec ? `COALESCE(1.0/(${RRF_K}+vec.rank),0)` : "0"} +
           ${hasLex ? `COALESCE(1.0/(${RRF_K}+lex.rank),0)` : "0"} AS score
      FROM ${spec.table} s
      ${hasVec ? "LEFT JOIN vec ON vec.id = s.id" : ""}
      ${hasLex ? "LEFT JOIN lex ON lex.id = s.id" : ""}
     WHERE (${[hasVec ? "vec.id IS NOT NULL" : null, hasLex ? "lex.id IS NOT NULL" : null].filter(Boolean).join(" OR ")})
       ${spec.extraFilter ? `AND ${spec.extraFilter}` : ""}
     ORDER BY score DESC, s.id ASC
     LIMIT ${limit}`;
  const rows = db.prepare(sql).all(params);
  const withinGate = (r) => opts.maxDistance === void 0 || r.distance !== null && r.distance <= opts.maxDistance;
  return rows.filter(withinGate).map((r) => ({
    id: Number(r.id),
    score: r.score,
    vecRank: r.vec_rank === null ? null : Number(r.vec_rank),
    lexRank: r.lex_rank === null ? null : Number(r.lex_rank),
    distance: r.distance
  }));
}

// src/storage/sqlite-backend.ts
var asNumber = (id) => {
  const n = typeof id === "number" ? id : Number(id);
  if (!Number.isInteger(n)) throw new Error(`Not a SQLite skill id: ${String(id)}`);
  return n;
};
var SqliteBackend = class {
  kind = "sqlite";
  nativeVectorSearch = true;
  db;
  constructor(dbOrPath) {
    this.db = typeof dbOrPath === "string" ? openDb(dbOrPath) : dbOrPath;
  }
  async init(embeddingModel) {
    assertEmbeddingModel(this.db, embeddingModel);
  }
  async close() {
    this.db.close();
  }
  async upsertSkill(input) {
    const res = await pushSkill(
      this.db,
      input.embedder,
      input.source,
      {
        scope: input.scope,
        project: input.project,
        tags: input.tags,
        source: input.origin,
        sourceType: input.sourceType,
        force: input.force
      }
    );
    return res;
  }
  async getSkill(name, project) {
    return getSkill(this.db, name, project ?? null);
  }
  async getSkillById(id) {
    return getSkillById(this.db, asNumber(id));
  }
  async listSkills(filter = {}) {
    return listSkills(this.db, filter);
  }
  async removeSkill(id) {
    removeSkill(this.db, asNumber(id));
  }
  async setEnabled(id, enabled) {
    setEnabled(this.db, asNumber(id), enabled);
  }
  async recordFetch(id) {
    recordFetch(this.db, asNumber(id));
  }
  async getMeta(key) {
    return getMeta(this.db, key);
  }
  async setMetaIfAbsent(key, value) {
    setMetaIfAbsent(this.db, key, value);
  }
  async skillFiles(id) {
    const rows = this.db.prepare("SELECT path, content, encoding, bytes FROM skill_files WHERE skill_id = ? ORDER BY path").all(asNumber(id));
    return rows.map((r) => ({
      path: r.path,
      content: Buffer.from(r.content),
      encoding: r.encoding,
      bytes: Number(r.bytes)
    }));
  }
  async nearestSkillDistance(vector) {
    const row = this.db.prepare(
      `WITH knn AS MATERIALIZED (
           SELECT v.skill_id AS skill_id, v.distance AS distance
             FROM skills_vec v
            WHERE v.embedding MATCH ? AND k = ${VEC_ARM_LIMIT})
         SELECT min(knn.distance) AS distance
           FROM knn JOIN skills s ON s.id = knn.skill_id
          WHERE s.enabled = 1`
    ).get(vector);
    return row && row.distance !== null ? Number(row.distance) : null;
  }
  async lexicalSkillRank(query, limit) {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const rows = this.db.prepare(
      `SELECT f.rowid AS id, f.rank AS rank FROM skills_fts f
           JOIN skills s ON s.id = f.rowid
          WHERE skills_fts MATCH ? AND s.enabled = 1
          ORDER BY f.rank LIMIT ?`
    ).all(fts, limit);
    return rows.map((r) => ({ id: Number(r.id), score: -Number(r.rank), distance: null }));
  }
  async vectorSkillRank(vector, limit) {
    return searchSkills(this.db, "", vector, { limit }).map((h) => ({
      id: h.id,
      score: h.score,
      distance: h.distance
    }));
  }
  async enabledSkillCount() {
    const row = this.db.prepare("SELECT count(*) AS c FROM skills WHERE enabled = 1").get();
    return Number(row.c);
  }
  async fusedSkillRank(query, vector, limit) {
    return searchSkills(this.db, query, vector, { limit }).map((h) => ({
      id: h.id,
      score: h.score,
      distance: h.distance
    }));
  }
  async skillStats() {
    const rows = this.db.prepare("SELECT name, fetched_count, last_fetched_at FROM skills ORDER BY fetched_count DESC, name").all();
    return rows.map((r) => ({
      name: r.name,
      fetched: Number(r.fetched_count),
      lastFetchedAt: r.last_fetched_at
    }));
  }
  async replaceVectors(id, vectors, embeddingModel) {
    const n = asNumber(id);
    transaction(this.db, () => {
      this.db.prepare("DELETE FROM skills_vec WHERE skill_id = ?").run(rowid(n));
      const ins = this.db.prepare(
        "INSERT INTO skills_vec(chunk_id, skill_id, chunk_index, embedding) VALUES (?,?,?,?)"
      );
      vectors.forEach((v, i) => ins.run(chunkRowid(n, i), rowid(n), rowid(i), v));
      this.db.prepare("UPDATE skills SET embedding_model = ? WHERE id = ?").run(embeddingModel, n);
      this.db.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('embedding_model', ?)`).run(embeddingModel);
    });
  }
};

// src/storage/index.ts
async function openBackend(embeddingModel, config2 = loadConfig()) {
  const backend = new SqliteBackend(config2.dbPath);
  await backend.init(embeddingModel);
  return backend;
}

// src/worker/token.ts
import { chmodSync as chmodSync2, mkdirSync as mkdirSync3, readFileSync as readFileSync3, writeFileSync as writeFileSync2, existsSync as existsSync2 } from "node:fs";
import { join as join4 } from "node:path";
function tokenPath(dataDir) {
  return join4(dataDir, "worker.token");
}
function readToken(dataDir) {
  const path = tokenPath(dataDir);
  return existsSync2(path) ? readFileSync3(path, "utf8").trim() : null;
}

// src/skills/duplicates.ts
import { createHash as createHash2 } from "node:crypto";
var NEAR_DUPLICATE_DISTANCE = 0.08;
function contentChecksum(description, body, files) {
  const withoutFrontmatter = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const h = createHash2("sha256").update(description.trim()).update("\0").update(withoutFrontmatter.trim());
  for (const f of files) h.update(f.path).update(f.content);
  return h.digest("hex");
}
var contentChecksumOf = (src) => contentChecksum(src.frontmatter.description, src.body, src.files);
async function findDuplicates(backend, src, vector) {
  const name = src.frontmatter.name;
  const mine = contentChecksumOf(src);
  const warnings = [];
  const all = await backend.listSkills();
  const others = all.filter((s) => s.name !== name);
  for (const other of others) {
    const files = await backend.skillFiles(other.id);
    if (contentChecksum(other.description, other.body, files) === mine) {
      warnings.push({ kind: "identical", existing: other.name });
    }
  }
  if (warnings.length === 0) {
    const otherNames = new Set(others.map((o) => o.name));
    for (const hit of await backend.vectorSkillRank(vector, 5)) {
      if (hit.distance === null || hit.distance > NEAR_DUPLICATE_DISTANCE) continue;
      const other = await backend.getSkillById(hit.id);
      if (other && otherNames.has(other.name)) {
        warnings.push({ kind: "near", existing: other.name, distance: hit.distance });
      }
    }
  }
  return warnings;
}
function formatDuplicateWarning(name, warnings) {
  return warnings.map(
    (w) => w.kind === "identical" ? `warning: ${name} has the same content as "${w.existing}" under a different name` : `warning: ${name} is nearly identical to "${w.existing}" (distance ${w.distance?.toFixed(3)})`
  ).join("\n");
}

// src/skills/diff.ts
function diffLines(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  const lcs = Array.from(
    { length: a.length + 1 },
    () => new Array(b.length + 1).fill(0)
  );
  for (let i2 = a.length - 1; i2 >= 0; i2--) {
    for (let j2 = b.length - 1; j2 >= 0; j2--) {
      lcs[i2][j2] = a[i2] === b[j2] ? lcs[i2 + 1][j2 + 1] + 1 : Math.max(lcs[i2 + 1][j2], lcs[i2][j2 + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: " ", text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: "-", text: a[i] });
      i++;
    } else {
      out.push({ kind: "+", text: b[j] });
      j++;
    }
  }
  while (i < a.length) out.push({ kind: "-", text: a[i++] });
  while (j < b.length) out.push({ kind: "+", text: b[j++] });
  return out;
}
function summarize(lines) {
  return {
    added: lines.filter((l) => l.kind === "+").length,
    removed: lines.filter((l) => l.kind === "-").length
  };
}
function render(lines, context = 3) {
  const keep = /* @__PURE__ */ new Set();
  lines.forEach((l, idx) => {
    if (l.kind === " ") return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
      keep.add(k);
    }
  });
  const out = [];
  let skipping = false;
  lines.forEach((l, idx) => {
    if (keep.has(idx)) {
      out.push(`${l.kind}${l.text}`);
      skipping = false;
    } else if (!skipping) {
      out.push("\u2026");
      skipping = true;
    }
  });
  return out.join("\n");
}

// src/db/import-claude-mem.ts
import { existsSync as existsSync3 } from "node:fs";

// src/safety/redact.ts
var RULES = [
  { name: "pem", pattern: /-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z]*PRIVATE KEY-----/g },
  { name: "anthropic", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "openai", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: "github", pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/g },
  { name: "slack", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: "google", pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
  { name: "aws-key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: "db-url", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@[^\s/]+/gi },
  { name: "bearer", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { name: "env-assign", pattern: /\b([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*)\s*[=:]\s*["']?([^\s"']{6,})["']?/gi }
];
function redact(input) {
  const hits = [];
  let text = input;
  for (const { name, pattern } of RULES) {
    text = text.replace(pattern, (_match, ...groups) => {
      hits.push(name);
      if (name === "env-assign" && typeof groups[0] === "string") {
        return `${groups[0]}=[REDACTED]`;
      }
      return `[REDACTED:${name}]`;
    });
  }
  return { text, redacted: [...new Set(hits)] };
}

// src/db/import-claude-mem.ts
function observationEmbeddingText(r) {
  const facts = (() => {
    try {
      return JSON.parse(r.facts ?? "[]").join(" ");
    } catch {
      return "";
    }
  })();
  return [r.title, r.subtitle, facts, r.narrative].filter(Boolean).join("\n");
}
async function importFromClaudeMem(db, embedder2, sourcePath, opts = {}) {
  if (!existsSync3(sourcePath)) throw new Error(`No claude-mem database at ${sourcePath}`);
  db.exec(`ATTACH DATABASE '${sourcePath.replace(/'/g, "''")}' AS cm`);
  try {
    const sessions = db.prepare(
      `SELECT DISTINCT s.memory_session_id AS id, s.project, s.custom_title AS title,
                s.started_at_epoch
           FROM cm.sdk_sessions s
          WHERE s.memory_session_id IS NOT NULL`
    ).all();
    const insSession = db.prepare(
      `INSERT OR IGNORE INTO sessions(session_id, project, cwd, title, status, started_at_epoch)
       VALUES (?,?,NULL,?,'completed',?)`
    );
    transaction(db, () => {
      for (const s of sessions) insSession.run(s.id, s.project, s.title, s.started_at_epoch);
    });
    const rows = db.prepare(
      `SELECT o.memory_session_id, o.project, o.type, o.title, o.subtitle, o.facts,
                o.narrative, o.concepts, o.files_read, o.files_modified, o.prompt_number,
                o.content_hash, o.generated_by_model, o.created_at, o.created_at_epoch
           FROM cm.observations o
           JOIN sessions s ON s.session_id = o.memory_session_id
          ORDER BY o.id`
    ).all();
    let imported = 0;
    let skipped = 0;
    let redactedCount = 0;
    const batchSize = opts.batchSize ?? 64;
    const insObs = db.prepare(
      `INSERT OR IGNORE INTO observations(
         session_id, project, cwd, type, title, subtitle, facts, narrative, concepts,
         files_read, files_modified, prompt_number, tool_use_id, content_hash,
         generated_by_model, embedding_text, embedding_model, created_at, created_at_epoch)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)`
    );
    const insVec = db.prepare(
      "INSERT INTO observations_vec(observation_id, project, embedding) VALUES (?,?,?)"
    );
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const prepared = batch.map((r) => {
        const raw = observationEmbeddingText(r);
        const { text, redacted } = redact(raw);
        if (redacted.length > 0) redactedCount++;
        return { row: r, text };
      });
      const vectors = await embedder2.embed(prepared.map((p) => p.text));
      transaction(db, () => {
        for (let k = 0; k < prepared.length; k++) {
          const { row: r, text } = prepared[k];
          const hash = r.content_hash ?? `imported-${i + k}`;
          insObs.run(
            r.memory_session_id,
            r.project,
            null,
            r.type,
            r.title ?? "(untitled)",
            r.subtitle,
            r.facts,
            r.narrative,
            r.concepts,
            r.files_read,
            r.files_modified,
            r.prompt_number,
            hash,
            r.generated_by_model,
            text,
            embedder2.model,
            r.created_at ?? (/* @__PURE__ */ new Date()).toISOString(),
            r.created_at_epoch ?? Date.now()
          );
          const changed = Number(db.prepare("SELECT changes() AS c").get()["c"]);
          if (changed === 0) {
            skipped++;
            continue;
          }
          const id = Number(db.prepare("SELECT last_insert_rowid() AS id").get()["id"]);
          insVec.run(rowid(id), r.project, vectors[k]);
          imported++;
        }
      });
      opts.onProgress?.(Math.min(i + batchSize, rows.length), rows.length);
    }
    return { sessions: sessions.length, observations: imported, skipped, redacted: redactedCount };
  } finally {
    db.exec("DETACH DATABASE cm");
  }
}

// src/cli.ts
var config = loadConfig();
var embedder = new LocalEmbeddingProvider();
var BOOLEAN_FLAGS = /* @__PURE__ */ new Set(["force", "untrusted", "version", "help", "json"]);
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq !== -1 ? a.slice(2, eq) : a.slice(2);
    if (eq !== -1) flags[name] = a.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[name] = argv[++i];
    else flags[name] = true;
  }
  return { positional, flags };
}
var open = () => openBackend(embedder.model, config);
var VERSION = "0.1.0";
var USAGE = `cmv \u2014 claude-mem-vec v${VERSION}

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

  log [n]                  Recent hint decisions \u2014 what fired, what nearly did
  doctor                   Check the install: database, model, worker, registry
  --version                Print the version

  import --from-claude-mem [path]
                           Import observations from a claude-mem database.
                           Reproduces the Part B retrieval evaluation; see
                           docs/retrieval-evaluation.md.
`;
async function cmdPush(dirs, flags) {
  if (dirs.length === 0) throw new Error("usage: cmv skills push <dir...>");
  const scope = flags["scope"] === "project" ? "project" : "global";
  const project = scope === "project" ? String(flags["project"] ?? projectFromCwd(process.cwd())) : null;
  const tags = typeof flags["tags"] === "string" ? flags["tags"].split(",").map((s) => s.trim()).filter(Boolean) : void 0;
  const backend = await open();
  const targets = dirs.flatMap((dir) => {
    const abs = resolve2(dir);
    if (!existsSync4(abs)) throw new Error(`no such directory: ${dir}`);
    if (!statSync2(abs).isDirectory()) throw new Error(`not a directory: ${dir}`);
    if (existsSync4(join5(abs, "SKILL.md"))) return [abs];
    return readdirSync2(abs).map((n) => join5(abs, n)).filter((p) => statSync2(p).isDirectory() && existsSync4(join5(p, "SKILL.md")));
  });
  if (targets.length === 0) throw new Error("no SKILL.md found in the given paths");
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
        sourceType: flags["untrusted"] === true ? "imported" : "local",
        force: flags["force"] === true
      });
      const shadow = res.shadowsGlobal ? "  [shadows a global skill]" : "";
      console.log(`${res.status.padEnd(9)} ${res.name} v${res.version}${shadow}`);
      if (res.status !== "unchanged") {
        const [vector] = await embedder.embed(
          skillChunks(src.frontmatter.name, src.frontmatter.description).slice(0, 1)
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
async function cmdReindex() {
  const backend = await open();
  const skills = await backend.listSkills();
  if (skills.length === 0) {
    console.log("registry is empty \u2014 nothing to reindex");
    return;
  }
  console.log(`re-embedding ${skills.length} skills with ${embedder.model}`);
  for (const skill of skills) {
    const vectors = await embedder.embed(skillChunks(skill.name, skill.description));
    await backend.replaceVectors(skill.id, vectors, embedder.model);
  }
  console.log(`reindexed ${skills.length} skills`);
  await backend.close();
}
async function cmdLog(args) {
  const limit = Math.min(Math.max(Number(args[0]) || 20, 1), 500);
  const entries = readHintLog(config.dataDir, limit);
  if (entries.length === 0) {
    console.log(`no hint decisions recorded yet (${logPath(config.dataDir)})`);
    console.log("the log fills as you use Claude Code; set CMV_HINT_LOG=off to disable it");
    return;
  }
  for (const e of entries) {
    const when = e.at.slice(5, 16).replace("T", " ");
    const mark = e.fired ? "\u2713" : "\xB7";
    const dist = e.nearest === null ? " n/a " : e.nearest.toFixed(3);
    console.log(`${mark} ${when}  ${dist}  ${JSON.stringify(e.prompt)}`);
    if (e.fired) {
      console.log(`    injected: ${e.hinted.join(", ")}`);
    } else if (e.nearMisses.length > 0) {
      const near = e.nearMisses.map((m) => `${m.name} ${m.distance.toFixed(3)}`).join(", ");
      console.log(`    nearest (gate ${e.threshold.toFixed(3)}): ${near}`);
    }
  }
  const fired = entries.filter((e) => e.fired).length;
  console.log(`
${fired} of ${entries.length} prompts got a hint  \xB7  ${logPath(config.dataDir)}`);
  const backend = await open();
  const since = await backend.getMeta(FETCH_LOG_SINCE_KEY);
  await backend.close();
  if (since === null) {
    console.log("conversion: load logging has not started yet, so the rate is not measurable");
    console.log("  (it starts the first time the MCP server, the Skill-tool hook, skills pull or skills show runs on this build)");
    return;
  }
  const c = conversion(readHintLog(config.dataDir, 1e5), readFetchLog(config.dataDir), { since });
  const pct = (n, d) => d === 0 ? "n/a" : `${(n / d * 100).toFixed(1)}%`;
  const byVia = ["mcp", "skill", "pull", "show"].map((v) => `${v} ${c.byVia[v] ?? 0}`).join(", ");
  console.log(`conversion since ${since.slice(0, 16).replace("T", " ")} (when load logging began):`);
  console.log(`  ${c.shortlists} shortlists  \xB7  ${c.loads} loads (${byVia})  \xB7  ${fetchLogPath(config.dataDir)}`);
  console.log(`  ${c.hintedFirst} of ${c.loads} loads were hinted first (${pct(c.hintedFirst, c.loads)})`);
  console.log(`  ${c.converted} of ${c.shortlists} shortlists were followed by a load they named within 30 min (${pct(c.converted, c.shortlists)})`);
  if (c.hintedFirst > 0) {
    console.log(`  project matched on ${c.projectMatched} of ${c.hintedFirst} credited loads`);
  }
}
async function noteFetch(backend, skillId, name, via) {
  const at = (/* @__PURE__ */ new Date()).toISOString();
  await backend.setMetaIfAbsent(FETCH_LOG_SINCE_KEY, at);
  if (via !== "show") await backend.recordFetch(skillId);
  appendFetchLog(config.dataDir, fetchEntry({ project: projectFromCwd(process.cwd()), name, via }));
}
function cmdHubs() {
  const entries = readHintLog(config.dataDir, 1e5);
  const shares = hubShares(entries);
  const fired = entries.filter((e) => !e.prompt.startsWith("[tool:") && e.fired).length;
  if (shares.length === 0) {
    console.log("no fired shortlists in the log yet");
    return;
  }
  console.log(`over ${fired} fired shortlists${fired < HUB_MIN_SAMPLE ? ` (weights apply from ${HUB_MIN_SAMPLE})` : ""}:
`);
  console.log(`  ${"skill".padEnd(36)} ${"fires".padStart(5)}  ${"share".padStart(5)}  weight`);
  for (const s of shares.slice(0, 25)) {
    console.log(
      `  ${s.name.padEnd(36)} ${String(s.fires).padStart(5)}  ${(s.share * 100).toFixed(0).padStart(4)}%  ${s.weight.toFixed(2)}`
    );
  }
  console.log("\nweight multiplies the fused rank score; 1.00 is no change. CMV_HUB_DEMOTE=off disables it.");
  console.log("a skill you never want offered: cmv skills disable <name>");
}
async function cmdDoctor() {
  const line = (ok, label, detail) => {
    const mark = ok === null ? "\xB7" : ok ? "\u2713" : "\u2717";
    console.log(`  ${mark} ${label.padEnd(22)} ${detail}`);
  };
  console.log(`cmv v${VERSION}   node ${process.version}
`);
  line(null, "data dir", config.dataDir);
  line(null, "database", config.dbPath);
  let backend = null;
  try {
    backend = await open();
    const skills = await backend.listSkills();
    const enabled = skills.filter((s) => s.enabled).length;
    line(true, "database", `reachable \u2014 ${skills.length} skills (${enabled} enabled)`);
    line(
      backend.nativeVectorSearch,
      "vector index",
      backend.nativeVectorSearch ? "native" : "in-process scan (no native index)"
    );
  } catch (err) {
    line(false, "database", err instanceof Error ? err.message.slice(0, 60) : String(err));
  }
  try {
    const t0 = Date.now();
    const [v] = await embedder.embed(["health check"]);
    line(!!v, "embedding model", `${embedder.model} \u2014 ${Date.now() - t0}ms, ${v?.length ?? 0} dims`);
  } catch (err) {
    line(false, "embedding model", err instanceof Error ? err.message.slice(0, 60) : String(err));
  }
  const token = readToken(config.dataDir);
  if (!token) {
    line(null, "worker", "not started (starts on first prompt)");
  } else {
    try {
      const res = await fetch(`http://${config.workerHost}:${config.workerPort}/health`, {
        method: "POST",
        headers: { "x-cmv-token": token },
        signal: AbortSignal.timeout(3e3)
      });
      const health = res.ok ? await res.json() : null;
      const note = health?.stale === true ? `responding on ${config.workerPort} \u2014 running an older build, retires on its next request` : `responding on ${config.workerPort}`;
      line(res.ok, "worker", res.ok ? note : `HTTP ${res.status}`);
    } catch {
      line(false, "worker", `not responding on ${config.workerPort} (restarts on next prompt)`);
    }
  }
  await backend?.close();
}
async function cmdImport(flags) {
  const src = typeof flags["from-claude-mem"] === "string" ? flags["from-claude-mem"] : join5(homedir2(), ".claude-mem", "claude-mem.db");
  console.log(`importing from ${src}`);
  const localDb = openDb(config.dbPath);
  const stats = await importFromClaudeMem(localDb, embedder, src, {
    onProgress: (done, total) => {
      if (done % 256 === 0 || done === total) console.log(`  ${done}/${total}`);
    }
  });
  console.log(
    `imported ${stats.observations} observations across ${stats.sessions} sessions (${stats.skipped} already present, ${stats.redacted} had secrets redacted)`
  );
}
async function cmdWhy(prompt, json = false) {
  if (!prompt.trim()) throw new Error('usage: cmv skills why "<prompt>"');
  if (!json) console.log(`prompt: ${JSON.stringify(prompt)}
`);
  if (skipPrompt(prompt)) {
    if (json) {
      console.log(JSON.stringify({ skipped: true, hints: [] }));
      return;
    }
    console.log("  a single word, or machine output (a system tag, a log line, a traceback) \u2014 the hook skips it");
    return;
  }
  const backend = await open();
  const weights = config.hubDemote ? hubWeightsFromLog(config.dataDir) : /* @__PURE__ */ new Map();
  const decision = await decideHints(backend, embedder, prompt, {
    project: projectFromCwd(process.cwd()),
    maxDistance: config.hintMaxDistance,
    hubWeights: weights,
    margin: config.hintMargin,
    // The worker passes config.hintLimit (worker/server.ts); this omitted it and fell
    // back to DEFAULT_HINT_LIMIT, so `why` reported 8 entries while the hook injected
    // CMV_SKILL_HINT_LIMIT of them. A command whose whole job is "explain what would
    // be hinted" has to read the same knobs the hinting path reads.
    limit: config.hintLimit
  });
  const hints = decision.hints;
  const skillCount = await backend.enabledSkillCount();
  const gate = config.hintMaxDistance ?? maxDistanceFor(skillCount);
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
        shadowsGlobal: h.shadowsGlobal
      }))
    }));
    await backend.close();
    return;
  }
  if (hints.length === 0) {
    console.log("  no skills pass the relevance gate \u2014 nothing would be injected");
  } else {
    console.log(`  gate: ${gate.toFixed(4)} at ${skillCount} skills; each entry below passes it on its own`);
    if (decision.cutoff < gate) {
      console.log(`  cutoff: ${decision.cutoff.toFixed(4)} \u2014 nearest ${decision.nearest?.toFixed(4)} + margin ${config.hintMargin}; entries must be within reach of the leader, not merely under the gate`);
    }
    console.log("  would inject, ranked by RRF over both arms (\xD7 hub weight):");
    for (const h of hints) {
      const w = weights.get(h.name);
      const weighted = w === void 0 ? "" : `  \xD7${w.toFixed(2)}`;
      console.log(`    ${h.name.padEnd(28)} distance=${h.distance?.toFixed(4) ?? "n/a"}  score=${h.score.toFixed(4)}${weighted}`);
    }
  }
  const v = (await embedder.embed([prompt]))[0];
  if (v) {
    console.log("\n  nearest by vector distance (what the gate reads):");
    for (const hit of await backend.vectorSkillRank(v, 6)) {
      const skill = await backend.getSkillById(hit.id);
      const mark = (hit.distance ?? 1) <= gate ? "+" : "-";
      console.log(`   ${mark} ${(skill?.name ?? "?").padEnd(20)} distance=${hit.distance?.toFixed(4) ?? "n/a"}`);
    }
  }
  await backend.close();
}
async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [group, sub, ...rest] = positional;
  if (flags["version"] === true || group === "-v") {
    console.log(VERSION);
    return;
  }
  if (flags["help"] === true || group === "-h" || group === void 0) {
    console.log(USAGE);
    return;
  }
  if (group === "log") return cmdLog(rest.length ? rest : positional.slice(1));
  if (group === "doctor") return cmdDoctor();
  if (group === "reindex") return cmdReindex();
  if (group === "import") return cmdImport(flags);
  if (group !== "skills" || sub === void 0) {
    console.error(`unknown command: ${[group, sub].filter(Boolean).join(" ")}
`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  switch (sub) {
    case "push":
      return cmdPush(rest, flags);
    case "why":
      return cmdWhy(rest.join(" "), flags["json"] === true);
    case "hubs":
      return cmdHubs();
    case "list": {
      const backend = await open();
      const rows = await backend.listSkills({
        ...typeof flags["scope"] === "string" ? { scope: flags["scope"] } : {},
        ...typeof flags["project"] === "string" ? { project: flags["project"] } : {}
      });
      if (rows.length === 0) {
        console.log("registry is empty");
        await backend.close();
        return;
      }
      for (const skill of rows) {
        const where = skill.scope === "project" ? `project:${skill.project}` : "global";
        const off = skill.enabled ? "" : " (disabled)";
        const trust = skill.sourceType === "local" ? "" : ` [${skill.sourceType}]`;
        console.log(
          `${skill.name.padEnd(20)} v${String(skill.version).padEnd(3)} ${where.padEnd(16)}${trust}${off}  ${skill.description.slice(0, 60)}`
        );
      }
      await backend.close();
      return;
    }
    case "show": {
      const backend = await open();
      const skill = await backend.getSkill(rest[0] ?? "", projectFromCwd(process.cwd()));
      if (!skill) {
        console.error(`no skill named ${rest[0]}`);
        process.exitCode = 1;
        await backend.close();
        return;
      }
      console.log(`${skill.name}  v${skill.version}  ${skill.scope}${skill.project ? `:${skill.project}` : ""}  [${skill.sourceType}]`);
      console.log(`tags: ${skill.tags.join(", ") || "\u2014"}
checksum: ${skill.checksum.slice(0, 16)}
`);
      console.log(skill.body);
      await noteFetch(backend, skill.id, skill.name, "show");
      await backend.close();
      return;
    }
    case "search": {
      const q = rest.join(" ").trim();
      if (!q) throw new Error("usage: cmv skills search <query>");
      const backend = await open();
      const hits = await backend.lexicalSkillRank(q, 10);
      if (hits.length === 0) {
        console.log("no matching skills");
        await backend.close();
        return;
      }
      for (const hit of hits) {
        const skill = await backend.getSkillById(hit.id);
        console.log(`${(skill?.name ?? "?").padEnd(20)} score=${hit.score.toFixed(4)}  ${skill?.description.slice(0, 60) ?? ""}`);
      }
      await backend.close();
      return;
    }
    case "pull": {
      const backend = await open();
      const name = rest[0] ?? "";
      const skill = await backend.getSkill(name, projectFromCwd(process.cwd()));
      if (!skill) {
        console.error(`no skill named ${name}`);
        process.exitCode = 1;
        await backend.close();
        return;
      }
      const dest = rest[1] ?? join5(process.cwd(), ".claude", "skills", skill.name);
      for (const f of await materializeSkill(backend, skill.id, dest)) console.log(`wrote ${f}`);
      await noteFetch(backend, skill.id, skill.name, "pull");
      await backend.close();
      return;
    }
    case "rm": {
      const backend = await open();
      const skill = await backend.getSkill(rest[0] ?? "");
      if (!skill) {
        console.error(`no skill named ${rest[0]}`);
        process.exitCode = 1;
        await backend.close();
        return;
      }
      await backend.removeSkill(skill.id);
      console.log(`removed ${skill.name}`);
      await backend.close();
      return;
    }
    case "enable":
    case "disable": {
      const backend = await open();
      const skill = await backend.getSkill(rest[0] ?? "");
      if (!skill) {
        console.error(`no skill named ${rest[0]}`);
        process.exitCode = 1;
        await backend.close();
        return;
      }
      await backend.setEnabled(skill.id, sub === "enable");
      console.log(`${sub}d ${skill.name}`);
      await backend.close();
      return;
    }
    case "diff": {
      const [name, dir] = rest;
      if (!name || !dir) throw new Error("usage: cmv skills diff <name> <dir>");
      const backend = await open();
      const stored = await backend.getSkill(name, projectFromCwd(process.cwd()));
      if (!stored) {
        console.error(`no skill named ${name}`);
        process.exitCode = 1;
        await backend.close();
        return;
      }
      const incoming = readSkillDir(resolve2(dir));
      const lines = diffLines(stored.body, incoming.body);
      const { added, removed } = summarize(lines);
      await backend.close();
      if (added === 0 && removed === 0) {
        console.log(`${name}: no changes`);
        return;
      }
      console.log(`${name}  v${stored.version} -> incoming   +${added} -${removed}
`);
      console.log(render(lines));
      process.exitCode = 1;
      return;
    }
    case "dupes": {
      const backend = await open();
      const skills = await backend.listSkills();
      let found = 0;
      for (const skill of skills) {
        const files = await backend.skillFiles(skill.id);
        const src = {
          frontmatter: { name: skill.name, description: skill.description, tags: skill.tags },
          body: skill.body,
          files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding }))
        };
        const vec = (await embedder.embed([`${skill.name}
${skill.description}`]))[0];
        if (!vec) continue;
        const forward = (await findDuplicates(backend, src, vec)).filter((w) => w.existing > skill.name);
        if (forward.length > 0) {
          console.log(formatDuplicateWarning(skill.name, forward));
          found += forward.length;
        }
      }
      console.log(found === 0 ? "no duplicates found" : `${found} duplicate pair(s)`);
      await backend.close();
      return;
    }
    case "stats": {
      const backend = await open();
      for (const r of await backend.skillStats()) {
        console.log(`${r.name.padEnd(20)} ${String(r.fetched).padStart(5)}  ${r.lastFetchedAt ?? "never"}`);
      }
      await backend.close();
      return;
    }
    default:
      console.error(`unknown subcommand: skills ${sub}
`);
      console.error(USAGE);
      process.exitCode = 2;
  }
}
main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
