import { createHash } from 'node:crypto';
import { EMBEDDING_DIM, type EmbeddingProvider } from '../../src/embed/index.ts';

/**
 * Deterministic stand-in for the real model: unit vectors derived from a hash of
 * the text. Keeps unit and integration tests off the 90 MB ONNX model and makes
 * them reproducible. It carries no semantics, so retrieval *quality* is measured
 * separately in test/eval with the real provider.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = 'fake-deterministic';
  readonly dim = EMBEDDING_DIM;

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((t) => fakeVector(t));
  }
}

export function fakeVector(text: string): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIM);
  // Four hash rounds give enough bytes to fill 384 float slots.
  let bytes = Buffer.alloc(0);
  for (let round = 0; bytes.length < EMBEDDING_DIM * 2; round++) {
    bytes = Buffer.concat([bytes, createHash('sha256').update(`${round}:${text}`).digest()]);
  }
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    vec[i] = (bytes.readUInt16LE(i * 2) / 65535) * 2 - 1;
  }
  const norm = Math.hypot(...vec) || 1;
  for (let i = 0; i < EMBEDDING_DIM; i++) vec[i] = vec[i]! / norm;
  return vec;
}
