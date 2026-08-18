#!/usr/bin/env node

// src/hooks/dispatch.ts
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join as join3 } from "node:path";

// src/config.ts
import { homedir } from "node:os";
import { join } from "node:path";

// src/safety/sanitize.ts
var HINT_BLOCK_TAG = "available-skills";
var FENCE = new RegExp(`<\\s*/?\\s*${HINT_BLOCK_TAG}\\s*/?\\s*>`, "gi");

// src/skills/hints.ts
var DEFAULT_MAX_DISTANCE = 0.78;
var DEFAULT_HINT_LIMIT = 3;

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
    hintLog: (env["CMV_HINT_LOG"] ?? "on").toLowerCase() !== "off"
  };
}
var projectFromCwd = (cwd) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? "unknown";

// src/worker/token.ts
import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join as join2 } from "node:path";
function tokenPath(dataDir) {
  return join2(dataDir, "worker.token");
}
function readToken(dataDir) {
  const path = tokenPath(dataDir);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

// src/hooks/dispatch.ts
var HOOK_BUDGET_MS = 3e3;
var config = loadConfig();
function emit(event, additionalContext) {
  process.stdout.write(
    JSON.stringify({
      continue: true,
      suppressOutput: true,
      hookSpecificOutput: { hookEventName: event, additionalContext }
    }) + "\n"
  );
}
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function workerEntry(here) {
  return here.endsWith("dist") ? join3(here, "worker.js") : join3(here, "..", "worker", "server.ts");
}
function startWorker() {
  const here = dirname(fileURLToPath(import.meta.url));
  const child = spawn(process.execPath, [workerEntry(here)], {
    detached: true,
    stdio: "ignore",
    env: process.env
  });
  child.unref();
}
async function userPromptSubmit(input) {
  const prompt = input.prompt ?? "";
  if (prompt.trim().length < 8) return "";
  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return "";
  const token = readToken(config.dataDir);
  if (token === null) {
    startWorker();
    return "";
  }
  const res = await fetch(
    `http://${config.workerHost}:${config.workerPort}/hints`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-cmv-token": token },
      body: JSON.stringify({ prompt, project }),
      signal: AbortSignal.timeout(HOOK_BUDGET_MS)
    }
  );
  if (!res.ok) return "";
  const body = await res.json();
  return typeof body.block === "string" ? body.block : "";
}
async function main() {
  const event = process.argv[2] ?? "UserPromptSubmit";
  let context = "";
  try {
    const input = await readStdin();
    if (event === "UserPromptSubmit") context = await userPromptSubmit(input);
  } catch {
    context = "";
    startWorkerQuietly();
  }
  emit(event, context);
}
function startWorkerQuietly() {
  try {
    startWorker();
  } catch {
  }
}
main().catch(() => {
  emit(process.argv[2] ?? "UserPromptSubmit", "");
  process.exit(0);
});
