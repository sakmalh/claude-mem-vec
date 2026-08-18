import { loadConfig, type Config } from '../config.ts';
import type { StorageBackend } from './backend.ts';
import { SqliteBackend } from './sqlite-backend.ts';

export type { StorageBackend } from './backend.ts';
export { SqliteBackend } from './sqlite-backend.ts';

/**
 * The MongoDB driver is an optional peer dependency, so the default SQLite install
 * does not download it. Anyone opting into MongoDB gets a instruction rather than
 * a bare module-not-found stack.
 */
async function loadMongoBackend(): Promise<typeof import('./mongo-backend.ts').MongoBackend> {
  try {
    return (await import('./mongo-backend.ts')).MongoBackend;
  } catch (err) {
    throw new Error(
      'CMV_MONGODB_URI is set, but the MongoDB driver is not installed.\n' +
        'It is an optional dependency so the default SQLite install stays small.\n' +
        'Install it with:  npm install mongodb\n' +
        `(underlying error: ${err instanceof Error ? err.message.split('\n')[0] : String(err)})`,
    );
  }
}

/**
 * Selects a backend from configuration.
 *
 * SQLite unless CMV_MONGODB_URI is set, so the default path needs no setup and
 * pulls in no driver. The MongoDB backend is imported lazily for the same reason —
 * a user on the default path should never pay to load it.
 */
export async function openBackend(
  embeddingModel: string,
  config: Config = loadConfig(),
): Promise<StorageBackend> {
  const backend: StorageBackend = config.mongoUri
    ? new (await loadMongoBackend())(config.mongoUri, config.mongoDbName)
    : new SqliteBackend(config.dbPath);
  await backend.init(embeddingModel);
  return backend;
}
