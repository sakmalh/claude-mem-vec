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

// src/hooks/dispatch.ts
var HOOK_BUDGET_MS = 3e3;
var ACTIVITY_BUDGET_MS = 1500;
var MAX_RESPONSE_CHARS = 2e3;
var ACTIVITY_TOOLS = /* @__PURE__ */ new Set(["Bash"]);
var config = loadConfig();
var NOTHING = { context: "", hinted: [] };
function emit(event, result) {
  const out = {
    continue: true,
    suppressOutput: !config.hintShow,
    hookSpecificOutput: { hookEventName: event, additionalContext: result.context }
  };
  if (config.hintShow && result.hinted.length > 0) {
    out["systemMessage"] = `cmv shortlist: ${result.hinted.join(", ")}`;
  }
  process.stdout.write(JSON.stringify(out) + "\n");
}
function fromWorker(body) {
  const context = typeof body.block === "string" ? body.block : "";
  const hinted = Array.isArray(body.hints) ? body.hints.flatMap((h) => h && typeof h === "object" && typeof h.name === "string" ? [h.name] : []) : [];
  return { context, hinted };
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
  if (prompt.trim().length < 8) return NOTHING;
  if (skipPrompt(prompt)) return NOTHING;
  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return NOTHING;
  const token = readToken(config.dataDir);
  if (token === null) {
    startWorker();
    return NOTHING;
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
  if (!res.ok) return NOTHING;
  return fromWorker(await res.json());
}
async function postToolUse(event, input) {
  if (!input.session_id || !ACTIVITY_TOOLS.has(input.tool_name ?? "")) return NOTHING;
  const failure = failureText(event, input);
  if (failure === "") return NOTHING;
  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return NOTHING;
  const token = readToken(config.dataDir);
  if (token === null) return NOTHING;
  const res = await fetch(
    `http://${config.workerHost}:${config.workerPort}/activity`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-cmv-token": token },
      body: JSON.stringify({
        sessionId: input.session_id,
        project,
        toolName: input.tool_name,
        toolInput: input.tool_input,
        // Only the tail matters (errors land last) and the body cap is 256 KB.
        toolResponse: failure.slice(-MAX_RESPONSE_CHARS)
      }),
      signal: AbortSignal.timeout(ACTIVITY_BUDGET_MS)
    }
  );
  if (!res.ok) return NOTHING;
  return fromWorker(await res.json());
}
function invokedSkillName(input) {
  const raw = input.tool_input?.["skill"];
  if (typeof raw !== "string") return null;
  const bare = raw.trim().split(":").pop()?.trim() ?? "";
  return bare === "" ? null : bare;
}
async function skillLoaded(input) {
  const name = invokedSkillName(input);
  if (name === null) return NOTHING;
  const project = projectFromCwd(input.cwd ?? process.cwd());
  if (config.excludedProjects.includes(project)) return NOTHING;
  const token = readToken(config.dataDir);
  if (token === null) return NOTHING;
  await fetch(
    `http://${config.workerHost}:${config.workerPort}/loaded`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-cmv-token": token },
      body: JSON.stringify({ name, project }),
      signal: AbortSignal.timeout(ACTIVITY_BUDGET_MS)
    }
  );
  return NOTHING;
}
function failureText(event, input) {
  if (event === "PostToolUseFailure") {
    if (input.is_interrupt === true) return "";
    return typeof input.error === "string" ? input.error : "";
  }
  return typeof input.tool_response === "string" ? input.tool_response : "";
}
async function main() {
  const event = process.argv[2] ?? "UserPromptSubmit";
  let result = NOTHING;
  try {
    const input = await readStdin();
    if (event === "UserPromptSubmit") result = await userPromptSubmit(input);
    else if (event === "PostToolUse" && input.tool_name === "Skill") result = await skillLoaded(input);
    else if (event === "PostToolUse" || event === "PostToolUseFailure") result = await postToolUse(event, input);
  } catch {
    result = NOTHING;
    if (event === "UserPromptSubmit") startWorkerQuietly();
  }
  emit(event, result);
}
function startWorkerQuietly() {
  try {
    startWorker();
  } catch {
  }
}
main().catch(() => {
  emit(process.argv[2] ?? "UserPromptSubmit", NOTHING);
  process.exit(0);
});
