import { loadConfig, type Config } from '../config.ts';
import type { StorageBackend } from './backend.ts';
import { SqliteBackend } from './sqlite-backend.ts';

export type { StorageBackend } from './backend.ts';
export { SqliteBackend } from './sqlite-backend.ts';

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
    ? new (await import('./mongo-backend.ts')).MongoBackend(config.mongoUri, config.mongoDbName)
    : new SqliteBackend(config.dbPath);
  await backend.init(embeddingModel);
  return backend;
}
