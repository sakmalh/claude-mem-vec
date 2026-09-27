import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { writeFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { loadConfig } from '../config.ts';
import { LocalEmbeddingProvider } from '../embed/local.ts';
import { openBackend } from '../storage/index.ts';
import { decideHints, renderHintBlock } from '../skills/hints.ts';
import { activityQuery } from '../skills/activity.ts';
import { SessionHintBudget } from '../skills/session-hints.ts';
import {
  appendFetchLog, appendHintLog, buildEntry, fetchEntry, FETCH_LOG_SINCE_KEY, hubWeightsFromLog, logPath,
} from '../skills/hint-log.ts';
import { skipPrompt } from '../skills/prompt-filter.ts';
import { ensureToken, originIsSafe, tokenMatches } from './token.ts';

const MAX_BODY_BYTES = 256 * 1024; // S8

/**
 * The worker holds the whole policy in memory, so a rebuild it does not notice is a
 * silent rollback: every hook keeps getting answers from whatever code was running
 * when the daemon started. That happened repeatedly during development — hints were
 * served from a build three hours stale, and the only symptom was measurements that
 * did not match the behaviour.
 *
 * Checked per request rather than watched, because a stale answer is only wrong at
 * the moment it is given, and one stat call is cheaper than a file watcher that has
 * to survive editor rename-and-replace.
 */
const entryPath = fileURLToPath(import.meta.url);
const builtAt = (): number => {
  try { return statSync(entryPath).mtimeMs; } catch { return 0; }
};
const startedWith = builtAt();

/** True once the file this process was loaded from has been rebuilt underneath it. */
const isStale = (): boolean => {
  const now = builtAt();
  return now !== 0 && now !== startedWith;
};

const config = loadConfig();
const token = ensureToken(config.dataDir);
const embedder = new LocalEmbeddingProvider();
const backend = await openBackend(embedder.model, config);
const activityBudget = new SessionHintBudget(config.activityHintBudget);

/**
 * Rank weights derived from the log, re-read when the log changes. The log is
 * appended on every prompt, so "changed" is nearly always true; the stat is cheap
 * and the parse of a 2 MB file is not, hence the minimum interval. A weight that is
 * a minute stale is indistinguishable from a fresh one.
 */
const HUB_REFRESH_MS = 60_000;
let hubCache: { weights: ReadonlyMap<string, number>; mtimeMs: number; readAt: number } | null = null;
const hubWeights = (): ReadonlyMap<string, number> => {
  if (!config.hubDemote) return new Map();
  const now = Date.now();
  if (hubCache && now - hubCache.readAt < HUB_REFRESH_MS) return hubCache.weights;
  let mtimeMs = 0;
  try { mtimeMs = statSync(logPath(config.dataDir)).mtimeMs; } catch { mtimeMs = 0; }
  if (hubCache && hubCache.mtimeMs === mtimeMs) { hubCache = { ...hubCache, readAt: now }; return hubCache.weights; }
  const weights = hubWeightsFromLog(config.dataDir);
  hubCache = { weights, mtimeMs, readAt: now };
  return weights;
};

/** Carries an HTTP status so a malformed request is not reported as a server fault. */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // The parser's own message quotes the offending input back at the caller.
    throw new HttpError(400, 'invalid JSON body');
  }
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
};

const server = createServer((req, res) => {
  void (async () => {
    try {
      if (!originIsSafe(req.headers)) return send(res, 403, { error: 'forbidden origin' });
      if (!tokenMatches(token, req.headers['x-cmv-token'] as string | undefined)) {
        return send(res, 401, { error: 'unauthorized' });
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

      switch (req.url) {
        case '/health':
          return send(res, 200, { ok: true, model: embedder.model, stale: isStale() });

        case '/hints': {
          const body = (await readBody(req)) as { prompt?: unknown; project?: unknown };
          const prompt = typeof body.prompt === 'string' ? body.prompt : '';
          if (prompt.trim().length < 8) return send(res, 200, { block: '', hints: [] });
          if (skipPrompt(prompt)) return send(res, 200, { block: '', hints: [] });

          const project = typeof body.project === 'string' ? body.project : 'unknown';
          const decision = await decideHints(backend, embedder, prompt, {
            project,
            maxDistance: config.hintMaxDistance,
            limit: config.hintLimit,
            hubWeights: hubWeights(),
            margin: config.hintMargin,
          });

          if (config.hintLog) {
            appendHintLog(config.dataDir, buildEntry({ project, prompt, ...decision }));
          }
          return send(res, 200, {
            block: renderHintBlock(decision.hints),
            hints: decision.hints,
          });
        }

        /**
         * Mid-turn hinting. The prompt hook cannot see work that was never described
         * in the prompt, so this reads the tool calls instead.
         *
         * Ordered cheapest-first, because this runs on every tool call: the budget is
         * a map lookup, building the query is string work, and only then does anything
         * touch the model.
         */
        case '/activity': {
          const body = (await readBody(req)) as {
            sessionId?: unknown; project?: unknown;
            toolName?: unknown; toolInput?: unknown; toolResponse?: unknown;
          };
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          const empty = { block: '', hints: [] };
          if (!sessionId || config.activityHintBudget <= 0) return send(res, 200, empty);
          if (!activityBudget.hasBudget(sessionId)) return send(res, 200, empty);

          const query = activityQuery({
            toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
            toolInput: typeof body.toolInput === 'object' && body.toolInput !== null
              ? (body.toolInput as Record<string, unknown>)
              : undefined,
            toolResponse: typeof body.toolResponse === 'string' ? body.toolResponse : undefined,
          });
          if (query === null) return send(res, 200, empty);

          const project = typeof body.project === 'string' ? body.project : 'unknown';
          const decision = await decideHints(backend, embedder, query, {
            project,
            maxDistance: config.hintMaxDistance,
            limit: config.activityHintLimit,
            margin: config.hintMargin,
          });

          // Anything already offered this session is dropped rather than repeated —
          // and if that empties the list, no budget is spent.
          const fresh = decision.hints.filter((h) =>
            activityBudget.unseen(sessionId, [h.name]).length > 0);

          if (config.hintLog) {
            appendHintLog(config.dataDir, buildEntry({
              project, prompt: `[tool:${String(body.toolName)}] ${query}`,
              ...decision, hints: fresh,
            }));
          }
          if (fresh.length === 0) return send(res, 200, empty);
          activityBudget.spend(sessionId, fresh.map((h) => h.name));
          return send(res, 200, { block: renderHintBlock(fresh, 'activity'), hints: fresh });
        }

        /**
         * Claude loaded a skill through Claude Code's own Skill tool. If that name is
         * also in the registry, it is a load the hint may have caused, and conversion
         * has to see it — the first live test loaded `agent-architecture` this way and
         * the log recorded nothing. Only the record is written; no hint comes back.
         */
        case '/loaded': {
          const body = (await readBody(req)) as { name?: unknown; project?: unknown };
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          if (name === '') return send(res, 200, { recorded: false });
          const project = typeof body.project === 'string' ? body.project : 'unknown';
          const skill = await backend.getSkill(name, project);
          if (!skill || !skill.enabled) return send(res, 200, { recorded: false });
          await backend.setMetaIfAbsent(FETCH_LOG_SINCE_KEY, new Date().toISOString());
          await backend.recordFetch(skill.id);
          appendFetchLog(config.dataDir, fetchEntry({ project, name: skill.name, via: 'skill' }));
          return send(res, 200, { recorded: true });
        }

        default:
          return send(res, 404, { error: 'not found' });
      }
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

/**
 * Losing the port is the normal outcome of a race, not an error.
 *
 * Every hook that cannot reach the worker tries to start one, and the model takes
 * a couple of seconds to load — so a burst of prompts spawns several workers and
 * all but one lose. Without this they die on an unhandled EADDRINUSE and dump a
 * stack trace per prompt. The winner is already serving, so the right move is to
 * exit quietly.
 */
/**
 * Retiring after the response, not before it: the request in flight still gets its
 * answer, and the next hook that finds nothing listening starts a fresh worker on the
 * new build. One prompt of silence is the whole cost of picking up a rebuild.
 */
server.on('request', (_req, res) => {
  res.on('finish', () => {
    if (!isStale()) return;
    process.stderr.write('claude-mem-vec: build changed underneath the worker, retiring\n');
    server.close();
    void backend.close().finally(() => process.exit(0));
  });
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    process.stderr.write(`claude-mem-vec: worker already running on ${config.workerPort}\n`);
    void backend.close();
    process.exit(0);
  }
  process.stderr.write(`claude-mem-vec: worker failed to start: ${err.message}\n`);
  void backend.close();
  process.exit(1);
});

server.listen(config.workerPort, config.workerHost, () => {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(config.dataDir, 'worker.pid'), String(process.pid), { mode: 0o600 });
  // Warm the model now so the first hook that arrives is not the one paying 2.3 s.
  void embedder.warmup();
  process.stderr.write(`claude-mem-vec worker on ${config.workerHost}:${config.workerPort}\n`);
});

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => { server.close(); void backend.close(); process.exit(0); });
}
