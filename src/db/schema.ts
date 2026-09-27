/**
 * Schema definition and migrations.
 *
 * Every integer column is declared INTEGER so that node:sqlite's number binding
 * (which produces SQLite REAL for all JS numbers) is coerced back to an integer
 * by column affinity. Affinity-less columns would silently store REAL — the same
 * defect claude-mem had to repair in its schema v46.
 */

export const SCHEMA_VERSION = 2;

/** Fixed by the embedding model (all-MiniLM-L6-v2). Changing it invalidates every stored vector. */
export const EMBEDDING_DIM = 384;

const V1 = `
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

/** vec0 tables are created separately: they need the extension loaded, and they
 *  take no part in foreign keys, so their rows are cleaned up explicitly. */
export const VEC_TABLES = `
CREATE VIRTUAL TABLE IF NOT EXISTS observations_vec USING vec0(
  observation_id INTEGER PRIMARY KEY,
  project TEXT PARTITION KEY,
  embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine);

CREATE VIRTUAL TABLE IF NOT EXISTS skills_vec USING vec0(
  skill_id INTEGER PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine);
`;

/**
 * A skill is indexed by several vectors rather than one — the whole description plus
 * each of its sentences — so `skills_vec` gains a chunk rowid and carries skill_id and
 * chunk_index as metadata columns. See skills/chunks.ts for why.
 *
 * chunk_index 0 is always the whole description. The gate reads only that one; ranking
 * reads them all. Keeping the distinction in the index rather than in the caller is
 * what stops the two from drifting apart.
 *
 * The old vectors cannot be migrated: they are means over whole descriptions, which is
 * exactly the thing being replaced. The table is recreated empty and `cmv doctor`
 * reports the gap until `cmv reindex` refills it.
 */
const V2 = `
DROP TABLE IF EXISTS skills_vec;
CREATE VIRTUAL TABLE skills_vec USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  skill_id INTEGER,
  chunk_index INTEGER,
  embedding FLOAT[${EMBEDDING_DIM}] distance_metric=cosine);
`;

export const MIGRATIONS: readonly string[] = [V1, V2];
