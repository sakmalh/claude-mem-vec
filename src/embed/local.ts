import { EMBEDDING_DIM, EMBEDDING_MODEL, type EmbeddingProvider } from './index.ts';

type Extractor = (
  texts: readonly string[],
  opts: { pooling: 'mean'; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

/**
 * all-MiniLM-L6-v2 via transformers.js. Roughly 2.3 s to load and 6 ms per embed,
 * so the model is loaded once and kept for the process lifetime — never inside a
 * hook process, which must return in milliseconds.
 */
export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly model = EMBEDDING_MODEL;
  readonly dim = EMBEDDING_DIM;

  #extractor: Promise<Extractor> | null = null;

  #load(): Promise<Extractor> {
    this.#extractor ??= import('@huggingface/transformers').then(
      (m) => m.pipeline('feature-extraction', EMBEDDING_MODEL) as unknown as Promise<Extractor>,
    );
    return this.#extractor;
  }

  /** Warm the model without embedding anything, so the first real call is fast. */
  async warmup(): Promise<void> {
    await this.#load();
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const extractor = await this.#load();
    // normalize:true gives unit vectors, so downstream cosine is a plain dot product
    // and sqlite-vec's cosine metric agrees with our in-process scoring.
    const out = await extractor(texts, { pooling: 'mean', normalize: true });
    return out.tolist().map((v) => {
      if (v.length !== EMBEDDING_DIM) {
        throw new Error(`Expected ${EMBEDDING_DIM} dims, got ${v.length}`);
      }
      return Float32Array.from(v);
    });
  }
}
