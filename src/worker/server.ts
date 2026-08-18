import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../config.ts';
import { LocalEmbeddingProvider } from '../embed/local.ts';
import { openBackend } from '../storage/index.ts';
import { decideHints, renderHintBlock } from '../skills/hints.ts';
import { appendHintLog, buildEntry } from '../skills/hint-log.ts';
import { ensureToken, originIsSafe, tokenMatches } from './token.ts';

const MAX_BODY_BYTES = 256 * 1024; // S8

const config = loadConfig();
const token = ensureToken(config.dataDir);
const embedder = new LocalEmbeddingProvider();
const backend = await openBackend(embedder.model, config);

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
          return send(res, 200, { ok: true, model: embedder.model });

        case '/hints': {
          const body = (await readBody(req)) as { prompt?: unknown; project?: unknown };
          const prompt = typeof body.prompt === 'string' ? body.prompt : '';
          if (prompt.trim().length < 8) return send(res, 200, { block: '', hints: [] });

          const project = typeof body.project === 'string' ? body.project : 'unknown';
          const decision = await decideHints(backend, embedder, prompt, {
            project,
            maxDistance: config.hintMaxDistance,
            limit: config.hintLimit,
          });

          if (config.hintLog) {
            appendHintLog(config.dataDir, buildEntry({ project, prompt, ...decision }));
          }
          return send(res, 200, {
            block: renderHintBlock(decision.hints),
            hints: decision.hints,
          });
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
