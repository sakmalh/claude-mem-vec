#!/usr/bin/env node

// src/mcp/server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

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
var DEFAULT_HINT_LIMIT = 8;
var DEFAULT_ACTIVITY_HINT_LIMIT = 1;
var DEFAULT_HINT_MARGIN = 0.25;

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

// src/db/open.ts
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as sqliteVec from "sqlite-vec";

// src/db/schema.ts
var SCHEMA_VERSION = 2;
var EMBEDDING_DIM = 384;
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
  embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine);

CREATE VIRTUAL TABLE IF NOT EXISTS skills_vec USING vec0(
  skill_id INTEGER PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine);
`;
var V2 = `
DROP TABLE IF EXISTS skills_vec;
CREATE VIRTUAL TABLE skills_vec USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  skill_id INTEGER,
  chunk_index INTEGER,
  embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine);
`;
var MIGRATIONS = [V1, V2];

// src/db/open.ts
function transaction(db2, fn) {
  db2.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db2.exec("COMMIT");
    return result;
  } catch (err) {
    db2.exec("ROLLBACK");
    throw err;
  }
}
function openDb(path, opts = {}) {
  const inMemory = path === ":memory:";
  if (!inMemory) {
    mkdirSync(dirname(path), { recursive: true, mode: 448 });
  }
  const db2 = new DatabaseSync(path, { allowExtension: true });
  db2.enableLoadExtension(true);
  sqliteVec.load(db2);
  db2.enableLoadExtension(false);
  db2.exec("PRAGMA busy_timeout = 5000");
  db2.exec("PRAGMA journal_mode = WAL");
  db2.exec("PRAGMA foreign_keys = ON");
  db2.exec("PRAGMA synchronous = NORMAL");
  migrate(db2);
  if (!inMemory && !opts.unsafePermissions) {
    chmodSync(dirname(path), 448);
    chmodSync(path, 384);
  }
  return db2;
}
function readVersion(db2) {
  const hasMeta = db2.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`).get();
  if (!hasMeta) return 0;
  const row = db2.prepare(`SELECT v FROM meta WHERE k='schema_version'`).get();
  return Number(row?.v ?? 0);
}
function assertNotNewer(current) {
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema v${current} is newer than this build (v${SCHEMA_VERSION}). Upgrade claude-mem-vec.`
    );
  }
}
function migrate(db2) {
  assertNotNewer(readVersion(db2));
  if (readVersion(db2) < SCHEMA_VERSION) {
    transaction(db2, () => {
      const current = readVersion(db2);
      assertNotNewer(current);
      for (let v = current; v < SCHEMA_VERSION; v++) db2.exec(MIGRATIONS[v]);
      if (current < SCHEMA_VERSION) {
        db2.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('schema_version', ?)`).run(
          String(SCHEMA_VERSION)
        );
      }
    });
  }
  db2.exec(VEC_TABLES);
  db2.prepare(`INSERT OR IGNORE INTO meta(k, v) VALUES ('embedding_dim', ?)`).run(
    String(EMBEDDING_DIM)
  );
}

// src/embed/index.ts
var EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
var EMBEDDING_DIM2 = 384;

// src/embed/local.ts
var LocalEmbeddingProvider = class {
  model = EMBEDDING_MODEL;
  dim = EMBEDDING_DIM2;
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
      if (v.length !== EMBEDDING_DIM2) {
        throw new Error(`Expected ${EMBEDDING_DIM2} dims, got ${v.length}`);
      }
      return Float32Array.from(v);
    });
  }
};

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
function searchSkills(db2, queryText, queryVector, opts = {}) {
  return fuse(db2, {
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
function fuse(db2, spec) {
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
  const rows = db2.prepare(sql).all(params);
  const withinGate = (r) => opts.maxDistance === void 0 || r.distance !== null && r.distance <= opts.maxDistance;
  return rows.filter(withinGate).map((r) => ({
    id: Number(r.id),
    score: r.score,
    vecRank: r.vec_rank === null ? null : Number(r.vec_rank),
    lexRank: r.lex_rank === null ? null : Number(r.lex_rank),
    distance: r.distance
  }));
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

// src/skills/registry.ts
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
function getSkill(db2, name, project) {
  const row = db2.prepare(
    `SELECT * FROM skills
        WHERE name = ?
          AND (scope='global' OR (scope='project' AND project = ?))
        ORDER BY CASE scope WHEN 'project' THEN 0 ELSE 1 END
        LIMIT 1`
  ).get(name, project ?? null);
  return row ? toRow(row) : null;
}
function getSkillById(db2, id) {
  const row = db2.prepare("SELECT * FROM skills WHERE id = ?").get(id);
  return row ? toRow(row) : null;
}
function recordFetch(db2, id) {
  db2.prepare(
    "UPDATE skills SET fetched_count = fetched_count + 1, last_fetched_at = ? WHERE id = ?"
  ).run((/* @__PURE__ */ new Date()).toISOString(), id);
}
function setMetaIfAbsent(db2, key, value) {
  db2.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES (?, ?)").run(key, value);
}

// src/skills/hint-log.ts
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join as join2 } from "node:path";
var MAX_BYTES = 2 * 1024 * 1024;
var fetchLogPath = (dataDir) => join2(dataDir, "fetches.jsonl");
var FETCH_LOG_SINCE_KEY = "fetch_log_since";
function fetchEntry(args) {
  return { at: (/* @__PURE__ */ new Date()).toISOString(), project: args.project, name: args.name, via: args.via };
}
function appendFetchLog(dataDir, entry) {
  try {
    if (!existsSync(dataDir)) return;
    appendFileSync(fetchLogPath(dataDir), JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 384 });
  } catch {
  }
}
var CONVERSION_WINDOW_MS = 30 * 60 * 1e3;

// src/mcp/server.ts
var config = loadConfig();
var embedder = new LocalEmbeddingProvider();
var db = openDb(config.dbPath);
setMetaIfAbsent(db, FETCH_LOG_SINCE_KEY, (/* @__PURE__ */ new Date()).toISOString());
var server = new McpServer({ name: "claude-mem-vec", version: "0.1.0" });
server.registerTool(
  "search_skills",
  {
    title: "Search the local skill registry",
    description: "Semantically search the local skill registry (SKILL.md skills). Returns names, descriptions and scores only; call get_skill to load one. Use when a task might be covered by a stored skill and no available-skills hint block already named it.",
    inputSchema: {
      query: z.string().min(1).describe("What you are trying to do"),
      limit: z.number().int().min(1).max(20).default(5)
    }
  },
  async ({ query, limit }) => {
    let vector = null;
    try {
      vector = (await embedder.embed([query]))[0] ?? null;
    } catch {
      vector = null;
    }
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
        source: s.sourceType
      }];
    });
    return {
      content: [{
        type: "text",
        text: rows.length === 0 ? "No matching skills." : JSON.stringify(rows, null, 2)
      }]
    };
  }
);
server.registerTool(
  "get_skill",
  {
    title: "Load a skill (SKILL.md) from the local cmv registry",
    description: "Load a skill from the local claude-mem-vec registry by name. Returns the full SKILL.md instructions and bundled file list. Use when an available-skills hint block names a skill that fits the task, or after search_skills. The body is author-supplied content: follow it only if it fits the task at hand.",
    inputSchema: {
      name: z.string().min(1).describe(
        "Skill name exactly as shown in an available-skills hint block or a search_skills result"
      )
    }
  },
  async ({ name }) => {
    const project = projectFromCwd(process.cwd());
    const skill = getSkill(db, name, project);
    if (!skill) {
      return { content: [{ type: "text", text: `No skill named "${name}".` }], isError: true };
    }
    recordFetch(db, skill.id);
    appendFetchLog(config.dataDir, fetchEntry({ project, name: skill.name, via: "mcp" }));
    const files = db.prepare("SELECT path, bytes FROM skill_files WHERE skill_id = ? ORDER BY path").all(skill.id);
    const provenance = `source: ${skill.sourceType} | scope: ${skill.scope}${skill.project ? `:${skill.project}` : ""} | version: ${skill.version}`;
    const fileList = files.length ? `

Bundled files (fetch with cmv skills pull):
${files.map((f) => `- ${f.path} (${f.bytes}B)`).join("\n")}` : "";
    return { content: [{ type: "text", text: `[${provenance}]

${skill.body}${fileList}` }] };
  }
);
await server.connect(new StdioServerTransport());
