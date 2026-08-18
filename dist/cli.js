#!/usr/bin/env node
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/skills/limits.ts
var LIMITS;
var init_limits = __esm({
  "src/skills/limits.ts"() {
    "use strict";
    LIMITS = {
      bodyBytes: 512 * 1024,
      fileBytes: 2 * 1024 * 1024,
      totalBytes: 8 * 1024 * 1024,
      fileCount: 100,
      descriptionChars: 2e3,
      retainedVersions: 20
    };
  }
});

// src/db/schema.ts
var SCHEMA_VERSION, EMBEDDING_DIM2, V1, VEC_TABLES, MIGRATIONS;
var init_schema = __esm({
  "src/db/schema.ts"() {
    "use strict";
    SCHEMA_VERSION = 1;
    EMBEDDING_DIM2 = 384;
    V1 = `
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
    VEC_TABLES = `
CREATE VIRTUAL TABLE IF NOT EXISTS observations_vec USING vec0(
  observation_id INTEGER PRIMARY KEY,
  project TEXT PARTITION KEY,
  embedding FLOAT[${EMBEDDING_DIM2}] distance_metric=cosine);

CREATE VIRTUAL TABLE IF NOT EXISTS skills_vec USING vec0(
  skill_id INTEGER PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIM2}] distance_metric=cosine);
`;
    MIGRATIONS = [V1];
  }
});

// src/db/open.ts
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as sqliteVec from "sqlite-vec";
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
var rowid;
var init_open = __esm({
  "src/db/open.ts"() {
    "use strict";
    init_schema();
    rowid = (n) => BigInt(n);
  }
});

// src/skills/registry.ts
import { createHash } from "node:crypto";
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
  const vector = (await embedder2.embed([embeddingTextFor(name, description)]))[0];
  if (!vector) throw new Error(`Embedding provider returned no vector for skill "${name}"`);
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
      "INSERT INTO skill_files(skill_id,path,content,encoding,bytes) VALUES (?,?,?,?,?)"
    );
    for (const f of src.files) {
      insFile.run(id, f.path, f.content, f.encoding, f.content.byteLength);
    }
    db.prepare("DELETE FROM skills_vec WHERE skill_id = ?").run(rowid(id));
    db.prepare("INSERT INTO skills_vec(skill_id, embedding) VALUES (?,?)").run(rowid(id), vector);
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
var SkillBodyChangedError, embeddingTextFor, skillChecksum, toRow;
var init_registry = __esm({
  "src/skills/registry.ts"() {
    "use strict";
    init_open();
    init_limits();
    SkillBodyChangedError = class extends Error {
      name = "SkillBodyChangedError";
      skill;
      constructor(skill) {
        super(
          `Skill "${skill}" already exists with a different body. A skill body is a set of instructions Claude will follow, so it is never replaced silently. Review with "cmv skills diff ${skill}", then re-run with --force.`
        );
        this.skill = skill;
      }
    };
    embeddingTextFor = (name, description) => `${name}
${description}`;
    skillChecksum = (src) => {
      const h = createHash("sha256").update(src.body);
      for (const f of src.files) h.update(f.path).update(f.content);
      return h.digest("hex");
    };
    toRow = (r) => ({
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
  }
});

// src/storage/mongo-backend.ts
var mongo_backend_exports = {};
__export(mongo_backend_exports, {
  MongoBackend: () => MongoBackend
});
import { Binary, MongoClient, ObjectId } from "mongodb";
var VECTOR_INDEX, toRow2, MongoBackend;
var init_mongo_backend = __esm({
  "src/storage/mongo-backend.ts"() {
    "use strict";
    init_limits();
    init_registry();
    VECTOR_INDEX = "skills_vec";
    toRow2 = (d) => ({
      id: d._id.toHexString(),
      name: d.name,
      description: d.description,
      body: d.body,
      scope: d.scope,
      project: d.project,
      tags: d.tags,
      version: d.version,
      checksum: d.checksum,
      sourceType: d.source_type,
      enabled: d.enabled
    });
    MongoBackend = class {
      kind = "mongo";
      #client;
      #db;
      #skills;
      #native = false;
      constructor(uri, dbName = "claude_mem_vec") {
        this.#client = new MongoClient(uri);
        this.#db = this.#client.db(dbName);
        this.#skills = this.#db.collection("skills");
      }
      /** True once a queryable $vectorSearch index exists; otherwise scoring is in-process. */
      get nativeVectorSearch() {
        return this.#native;
      }
      async init(embeddingModel) {
        await this.#client.connect();
        await this.#skills.createIndex(
          { name: 1, scope: 1, project: 1 },
          { unique: true, name: "ux_name_scope_project" }
        );
        await this.#skills.createIndex(
          { name: "text", description: "text", tags: "text" },
          { name: "ix_text", weights: { name: 3, description: 2, tags: 1 } }
        );
        const meta = this.#db.collection("meta");
        const existing = await meta.findOne({ _id: "embedding_model" });
        if (!existing) {
          await meta.insertOne({ _id: "embedding_model", value: embeddingModel });
        } else if (existing.value !== embeddingModel) {
          throw new Error(
            `Database was built with embedding model "${existing.value}" but "${embeddingModel}" is configured.`
          );
        }
        this.#native = await this.#ensureVectorIndex();
      }
      /**
       * Atlas ships a search node; a plain mongod does not, and rejects the command.
       * Failure here is expected deployment variation, not an error — the brute-force
       * path covers it.
       */
      async #ensureVectorIndex() {
        try {
          await this.#db.createCollection("skills").catch(() => void 0);
          const existing = await this.#skills.listSearchIndexes().toArray();
          if (!existing.some((i) => i.name === VECTOR_INDEX)) {
            await this.#skills.createSearchIndex({
              name: VECTOR_INDEX,
              type: "vectorSearch",
              definition: {
                fields: [
                  { type: "vector", path: "embedding", numDimensions: 384, similarity: "cosine" },
                  { type: "filter", path: "enabled" }
                ]
              }
            });
          }
          for (let i = 0; i < 60; i++) {
            const indexes = await this.#skills.listSearchIndexes().toArray();
            if (indexes.find((x) => x.name === VECTOR_INDEX)?.queryable === true) return true;
            await new Promise((r) => setTimeout(r, 1e3));
          }
          return false;
        } catch (err) {
          process.stderr.write(
            `claude-mem-vec: $vectorSearch unavailable, scoring vectors in-process (${err instanceof Error ? err.message.slice(0, 80) : String(err)})
`
          );
          return false;
        }
      }
      async close() {
        await this.#client.close();
      }
      async upsertSkill(input) {
        const { name, description } = input.source.frontmatter;
        const project = input.scope === "project" ? input.project : null;
        const checksum = skillChecksum(input.source);
        const now = /* @__PURE__ */ new Date();
        const existing = await this.#skills.findOne({ name, scope: input.scope, project });
        if (existing && existing.checksum === checksum) {
          return {
            id: existing._id.toHexString(),
            name,
            version: existing.version,
            status: "unchanged",
            shadowsGlobal: false
          };
        }
        if (existing && existing.body !== input.source.body && !input.force) {
          throw new SkillBodyChangedError(name);
        }
        const version = existing ? existing.version + 1 : 1;
        const files = input.source.files.map((f) => ({
          path: f.path,
          content: new Binary(f.content),
          encoding: f.encoding,
          bytes: f.content.byteLength
        }));
        const history = [
          ...existing?.versions ?? [],
          { version, body: input.source.body, checksum, created_at: now }
        ].slice(-LIMITS.retainedVersions);
        const doc = {
          name,
          description,
          body: input.source.body,
          scope: input.scope,
          project,
          tags: [...input.tags],
          version,
          checksum,
          source: input.origin,
          source_type: input.sourceType,
          enabled: existing?.enabled ?? true,
          embedding: Binary.fromFloat32Array(input.vector),
          embedding_model: input.embeddingModel,
          files,
          versions: history,
          fetched_count: existing?.fetched_count ?? 0,
          last_fetched_at: existing?.last_fetched_at ?? null,
          created_at: existing?.created_at ?? now,
          updated_at: now
        };
        const res = await this.#skills.findOneAndUpdate(
          { name, scope: input.scope, project },
          { $set: doc },
          { upsert: true, returnDocument: "after" }
        );
        const id = res._id;
        const shadowsGlobal = input.scope === "project" && await this.#skills.countDocuments({ name, scope: "global" }) > 0;
        return {
          id: id.toHexString(),
          name,
          version,
          status: existing ? "updated" : "created",
          shadowsGlobal
        };
      }
      /** Project-scoped skills shadow global ones of the same name. */
      async getSkill(name, project) {
        const candidates = await this.#skills.find({ name, $or: [{ scope: "global" }, { scope: "project", project: project ?? null }] }).toArray();
        if (candidates.length === 0) return null;
        const preferred = candidates.find((c) => c.scope === "project") ?? candidates.find((c) => c.scope === "global");
        return preferred ? toRow2(preferred) : null;
      }
      async getSkillById(id) {
        if (!ObjectId.isValid(String(id))) return null;
        const doc = await this.#skills.findOne({ _id: new ObjectId(String(id)) });
        return doc ? toRow2(doc) : null;
      }
      async listSkills(filter = {}) {
        const q = {};
        if (filter.scope) q["scope"] = filter.scope;
        if (filter.project) q["project"] = filter.project;
        const docs = await this.#skills.find(q).sort({ name: 1 }).toArray();
        return docs.map(toRow2);
      }
      async removeSkill(id) {
        await this.#skills.deleteOne({ _id: new ObjectId(String(id)) });
      }
      /**
       * Disabling is treated as a safety operation, so it does not return until the
       * change is visible to ranking.
       *
       * Atlas Search reflects updates asynchronously (~1s). Returning early would leave
       * a window in which a skill the user just disabled is still hinted — the exact
       * situation where "I turned that off" needs to be true immediately. SQLite has no
       * such window, and this keeps the two backends behaving the same way.
       */
      async setEnabled(id, enabled) {
        await this.#skills.updateOne({ _id: new ObjectId(String(id)) }, { $set: { enabled } });
        await this.#awaitIndexState(id, enabled, 15e3);
      }
      async recordFetch(id) {
        await this.#skills.updateOne(
          { _id: new ObjectId(String(id)) },
          { $inc: { fetched_count: 1 }, $set: { last_fetched_at: /* @__PURE__ */ new Date() } }
        );
      }
      async skillFiles(id) {
        const doc = await this.#skills.findOne({ _id: new ObjectId(String(id)) });
        return (doc?.files ?? []).map((f) => ({
          path: f.path,
          content: Buffer.from(f.content.buffer),
          encoding: f.encoding,
          bytes: f.bytes
        })).sort((a, b) => a.path.localeCompare(b.path));
      }
      async nearestSkillDistance(vector) {
        const [top] = await this.vectorSkillRank(vector, 1);
        return top?.distance ?? null;
      }
      async lexicalSkillRank(query, limit) {
        if (!query.trim()) return [];
        const docs = await this.#skills.find(
          { $text: { $search: query }, enabled: true },
          { projection: { score: { $meta: "textScore" } } }
        ).sort({ score: { $meta: "textScore" } }).limit(limit).toArray();
        return docs.map((d) => ({
          id: d._id.toHexString(),
          score: d.score,
          distance: null
        }));
      }
      async vectorSkillRank(vector, limit) {
        return this.#native ? this.#nativeRank(vector, limit) : this.#bruteForceRank(vector, limit);
      }
      async #nativeRank(vector, limit) {
        const docs = await this.#skills.aggregate([
          {
            $vectorSearch: {
              index: VECTOR_INDEX,
              path: "embedding",
              queryVector: Array.from(vector),
              numCandidates: Math.max(limit * 10, 100),
              limit,
              filter: { enabled: true }
            }
          },
          { $project: { _id: 1, score: { $meta: "vectorSearchScore" } } }
        ]).toArray();
        return docs.map((d) => ({
          id: d._id.toHexString(),
          score: d.score,
          distance: 1 - (2 * d.score - 1)
        }));
      }
      async skillStats() {
        const docs = await this.#skills.find({}, { projection: { name: 1, fetched_count: 1, last_fetched_at: 1 } }).sort({ fetched_count: -1, name: 1 }).toArray();
        return docs.map((d) => ({
          name: d.name,
          fetched: d.fetched_count,
          lastFetchedAt: d.last_fetched_at ? d.last_fetched_at.toISOString() : null
        }));
      }
      async replaceVector(id, vector, embeddingModel) {
        await this.#skills.updateOne(
          { _id: new ObjectId(String(id)) },
          { $set: { embedding: Binary.fromFloat32Array(vector), embedding_model: embeddingModel } }
        );
        await this.#db.collection("meta").updateOne({ _id: "embedding_model" }, { $set: { value: embeddingModel } }, { upsert: true });
        await this.#awaitIndexState(id, true, 15e3);
      }
      /**
       * Polls until a document's presence in the vector index matches `present`.
       *
       * Atlas Search indexes asynchronously — roughly a second on Atlas Local — for
       * inserts and updates alike. Brute-force scoring reads the collection directly
       * and is already consistent, so it short-circuits.
       */
      async #awaitIndexState(id, present, timeoutMs) {
        if (!this.#native) return true;
        const target = String(id);
        const doc = await this.#skills.findOne({ _id: new ObjectId(target) });
        if (!doc) return !present;
        const probe = doc.embedding.toFloat32Array();
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hits = await this.#nativeRank(probe, 50);
          if (hits.some((h) => String(h.id) === target) === present) return true;
          await new Promise((r) => setTimeout(r, 250));
        }
        return false;
      }
      async waitForVectorConsistency(id, timeoutMs = 15e3) {
        return this.#awaitIndexState(id, true, timeoutMs);
      }
      /** Plain mongod has no $vectorSearch, so vectors are scored in-process. */
      async #bruteForceRank(vector, limit) {
        const docs = await this.#skills.find({ enabled: true }, { projection: { _id: 1, embedding: 1 } }).toArray();
        const scored = docs.map((d) => {
          const stored = d.embedding.toFloat32Array();
          let sim = 0;
          for (let i = 0; i < stored.length; i++) sim += stored[i] * vector[i];
          return { id: d._id.toHexString(), score: sim, distance: 1 - sim };
        });
        scored.sort((a, b) => a.distance - b.distance);
        return scored.slice(0, limit);
      }
    };
  }
});

// src/cli.ts
import { readdirSync as readdirSync2, existsSync as existsSync3, statSync } from "node:fs";
import { basename, join as join4, resolve as resolve2 } from "node:path";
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
var DEFAULT_MAX_DISTANCE = 0.78;
var DEFAULT_HINT_LIMIT = 3;
async function findHints(backend, embedder2, prompt, opts = {}) {
  const limit = Math.min(opts.limit ?? DEFAULT_HINT_LIMIT, 10);
  const maxDistance = opts.maxDistance ?? DEFAULT_MAX_DISTANCE;
  let vector = null;
  try {
    vector = (await embedder2.embed([prompt]))[0] ?? null;
  } catch {
    vector = null;
  }
  if (!vector) return [];
  const nearest = await backend.nearestSkillDistance(vector);
  if (nearest === null || nearest > maxDistance) return [];
  const lexical = await backend.lexicalSkillRank(prompt, limit * 4);
  const candidates = lexical.length > 0 ? lexical : await backend.vectorSkillRank(vector, limit * 4);
  const globalNames = new Set((await backend.listSkills({ scope: "global" })).map((s) => s.name));
  const seen = /* @__PURE__ */ new Set();
  const hints = [];
  for (const c of candidates) {
    const skill = await backend.getSkillById(c.id);
    if (!skill || !skill.enabled) continue;
    if (seen.has(skill.name)) continue;
    if (skill.scope === "project" && skill.project !== (opts.project ?? null)) continue;
    seen.add(skill.name);
    hints.push({
      name: sanitizeForInjection(skill.name, 64),
      description: sanitizeForInjection(skill.description, 200),
      score: c.score,
      distance: c.distance ?? nearest,
      shadowsGlobal: skill.scope === "project" && globalNames.has(skill.name),
      untrusted: skill.sourceType !== "local"
    });
    if (hints.length >= limit) break;
  }
  return hints;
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
    hintMaxDistance: Number(env["CMV_SKILL_HINT_THRESHOLD"] ?? DEFAULT_MAX_DISTANCE),
    excludedProjects: list(env["CMV_EXCLUDED_PROJECTS"], []),
    mongoUri: env["CMV_MONGODB_URI"],
    mongoDbName: env["CMV_MONGODB_DB"] ?? "claude_mem_vec"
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

// src/skills/read.ts
init_limits();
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

// src/cli.ts
init_registry();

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

// src/storage/sqlite-backend.ts
init_open();

// src/safety/fts.ts
function toFtsQuery(raw) {
  const terms = raw.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((t) => t.length > 0 && t.length <= 64).slice(0, 32);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
}

// src/search/hybrid.ts
var RRF_K = 60;
var ARM_LIMIT = 50;
var clampLimit = (n) => Math.min(Math.max(Math.trunc(n ?? 10), 1), 100);
function searchSkills(db, queryText, queryVector, opts = {}) {
  return fuse(db, {
    vecSql: `SELECT v.skill_id AS id, v.distance,
                    ROW_NUMBER() OVER (ORDER BY v.distance) AS rank
               FROM skills_vec v
              WHERE v.embedding MATCH :qvec AND k = ${ARM_LIMIT}`,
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
init_registry();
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
      { model: input.embeddingModel, dim: input.vector.length, embed: async () => [input.vector] },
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
    const row = this.db.prepare("SELECT distance FROM skills_vec WHERE embedding MATCH ? AND k = 1").get(vector);
    return row ? Number(row.distance) : null;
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
  async skillStats() {
    const rows = this.db.prepare("SELECT name, fetched_count, last_fetched_at FROM skills ORDER BY fetched_count DESC, name").all();
    return rows.map((r) => ({
      name: r.name,
      fetched: Number(r.fetched_count),
      lastFetchedAt: r.last_fetched_at
    }));
  }
  async replaceVector(id, vector, embeddingModel) {
    const n = asNumber(id);
    transaction(this.db, () => {
      this.db.prepare("DELETE FROM skills_vec WHERE skill_id = ?").run(rowid(n));
      this.db.prepare("INSERT INTO skills_vec(skill_id, embedding) VALUES (?,?)").run(rowid(n), vector);
      this.db.prepare("UPDATE skills SET embedding_model = ? WHERE id = ?").run(embeddingModel, n);
      this.db.prepare(`INSERT OR REPLACE INTO meta(k, v) VALUES ('embedding_model', ?)`).run(embeddingModel);
    });
  }
  /** vec0 writes inside the same transaction as the row, so there is nothing to wait for. */
  async waitForVectorConsistency() {
    return true;
  }
};

// src/storage/index.ts
async function loadMongoBackend() {
  try {
    return (await Promise.resolve().then(() => (init_mongo_backend(), mongo_backend_exports))).MongoBackend;
  } catch (err) {
    throw new Error(
      `CMV_MONGODB_URI is set, but the MongoDB driver is not installed.
It is an optional dependency so the default SQLite install stays small.
Install it with:  npm install mongodb
(underlying error: ${err instanceof Error ? err.message.split("\n")[0] : String(err)})`
    );
  }
}
async function openBackend(embeddingModel, config2 = loadConfig()) {
  const backend = config2.mongoUri ? new (await loadMongoBackend())(config2.mongoUri, config2.mongoDbName) : new SqliteBackend(config2.dbPath);
  await backend.init(embeddingModel);
  return backend;
}

// src/worker/token.ts
import { chmodSync as chmodSync2, mkdirSync as mkdirSync3, readFileSync as readFileSync2, writeFileSync as writeFileSync2, existsSync } from "node:fs";
import { join as join3 } from "node:path";
function tokenPath(dataDir) {
  return join3(dataDir, "worker.token");
}
function readToken(dataDir) {
  const path = tokenPath(dataDir);
  return existsSync(path) ? readFileSync2(path, "utf8").trim() : null;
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
init_open();
import { existsSync as existsSync2 } from "node:fs";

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
  if (!existsSync2(sourcePath)) throw new Error(`No claude-mem database at ${sourcePath}`);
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
init_open();
var config = loadConfig();
var embedder = new LocalEmbeddingProvider();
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
    if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
    else flags[a.slice(2)] = true;
  }
  return { positional, flags };
}
var open = () => openBackend(embedder.model, config);
var VERSION = "0.1.0";
var USAGE = `cmv \u2014 claude-mem-vec v${VERSION}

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
async function cmdPush(dirs, flags) {
  if (dirs.length === 0) throw new Error("usage: cmv skills push <dir...>");
  const scope = flags["scope"] === "project" ? "project" : "global";
  const project = scope === "project" ? String(flags["project"] ?? projectFromCwd(process.cwd())) : null;
  const tags = typeof flags["tags"] === "string" ? flags["tags"].split(",").map((s) => s.trim()).filter(Boolean) : void 0;
  const backend = await open();
  const targets = dirs.flatMap((dir) => {
    const abs = resolve2(dir);
    if (!existsSync3(abs)) throw new Error(`no such directory: ${dir}`);
    if (!statSync(abs).isDirectory()) throw new Error(`not a directory: ${dir}`);
    if (existsSync3(join4(abs, "SKILL.md"))) return [abs];
    return readdirSync2(abs).map((n) => join4(abs, n)).filter((p) => statSync(p).isDirectory() && existsSync3(join4(p, "SKILL.md")));
  });
  if (targets.length === 0) throw new Error("no SKILL.md found in the given paths");
  for (const dir of targets) {
    try {
      const src = readSkillDir(dir);
      const vector = (await embedder.embed([`${src.frontmatter.name}
${src.frontmatter.description}`]))[0];
      if (!vector) throw new Error(`embedding provider returned no vector for ${src.frontmatter.name}`);
      const res = await backend.upsertSkill({
        source: src,
        vector,
        embeddingModel: embedder.model,
        scope,
        project,
        tags: tags ?? src.frontmatter.tags,
        origin: dir,
        sourceType: "local",
        force: flags["force"] === true
      });
      const shadow = res.shadowsGlobal ? "  [shadows a global skill]" : "";
      console.log(`${res.status.padEnd(9)} ${res.name} v${res.version}${shadow}`);
      if (res.status !== "unchanged") {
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
async function cmdReindex() {
  const backend = await open();
  const skills = await backend.listSkills();
  if (skills.length === 0) {
    console.log("registry is empty \u2014 nothing to reindex");
    return;
  }
  console.log(`re-embedding ${skills.length} skills with ${embedder.model}`);
  const vectors = await embedder.embed(skills.map((k) => `${k.name}
${k.description}`));
  for (const [i, skill] of skills.entries()) {
    await backend.replaceVector(skill.id, vectors[i], embedder.model);
  }
  console.log(`reindexed ${skills.length} skills`);
  await backend.close();
}
async function cmdDoctor() {
  const line = (ok, label, detail) => {
    const mark = ok === null ? "\xB7" : ok ? "\u2713" : "\u2717";
    console.log(`  ${mark} ${label.padEnd(22)} ${detail}`);
  };
  console.log(`cmv v${VERSION}   node ${process.version}
`);
  line(null, "data dir", config.dataDir);
  line(null, "backend", config.mongoUri ? `mongodb (${config.mongoDbName})` : `sqlite (${config.dbPath})`);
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
      line(res.ok, "worker", res.ok ? `responding on ${config.workerPort}` : `HTTP ${res.status}`);
    } catch {
      line(false, "worker", `not responding on ${config.workerPort} (restarts on next prompt)`);
    }
  }
  await backend?.close();
}
async function cmdImport(flags) {
  const src = typeof flags["from-claude-mem"] === "string" ? flags["from-claude-mem"] : join4(homedir2(), ".claude-mem", "claude-mem.db");
  if (config.mongoUri) {
    throw new Error("cmv import reads and writes the local SQLite database; unset CMV_MONGODB_URI to run it");
  }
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
async function cmdWhy(prompt) {
  if (!prompt.trim()) throw new Error('usage: cmv skills why "<prompt>"');
  const backend = await open();
  const hints = await findHints(backend, embedder, prompt, {
    project: projectFromCwd(process.cwd())
  });
  console.log(`prompt: ${JSON.stringify(prompt)}
`);
  if (hints.length === 0) {
    console.log("  no skills pass the relevance gate \u2014 nothing would be injected");
  } else {
    console.log(`  gate: nearest distance ${hints[0]?.distance?.toFixed(4) ?? "n/a"} <= ${config.hintMaxDistance}`);
    console.log("  would inject, ranked by BM25:");
    for (const h of hints) {
      console.log(`    ${h.name.padEnd(20)} score=${h.score.toFixed(4)}`);
    }
  }
  const v = (await embedder.embed([prompt]))[0];
  if (v) {
    console.log("\n  nearest by vector distance (what the gate reads):");
    for (const hit of await backend.vectorSkillRank(v, 6)) {
      const skill = await backend.getSkillById(hit.id);
      const mark = (hit.distance ?? 1) <= config.hintMaxDistance ? "+" : "-";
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
      return cmdWhy(rest.join(" "));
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
      const dest = rest[1] ?? join4(process.cwd(), ".claude", "skills", skill.name);
      for (const f of await materializeSkill(backend, skill.id, dest)) console.log(`wrote ${f}`);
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
