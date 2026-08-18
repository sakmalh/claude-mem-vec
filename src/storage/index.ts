import { loadConfig, type Config } from '../config.ts';
import type { StorageBackend } from './backend.ts';
import { SqliteBackend } from './sqlite-backend.ts';

export type { StorageBackend } from './backend.ts';
export { SqliteBackend } from './sqlite-backend.ts';

/** Opens the registry. One store, one file, no configuration required. */
export async function openBackend(
  embeddingModel: string,
  config: Config = loadConfig(),
): Promise<StorageBackend> {
  const backend = new SqliteBackend(config.dbPath);
  await backend.init(embeddingModel);
  return backend;
}
