import { EMBEDDING_DIMS } from '@lumina/contract';
import { env } from './env.js';
import { llm } from './llm.js';

/** Embeddings for memory and documents. Always OpenAI (text-embedding-3-small), whatever the LLM. */
export async function embed(texts: string[], signal?: AbortSignal): Promise<{ vectors: number[][]; tokens: number }> {
  if (!texts.length) return { vectors: [], tokens: 0 };
  const res = await llm().embeddings.create({ model: env.embeddingModel, input: texts }, { signal });
  const vectors = res.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  if (vectors.some((v) => v.length !== EMBEDDING_DIMS)) {
    throw new Error(`${env.embeddingModel} returned ${vectors[0]?.length} dims; the indexes expect ${EMBEDDING_DIMS}`);
  }
  return { vectors, tokens: res.usage.total_tokens };
}

export const embeddingCostUsd = (tokens: number) => (tokens / 1e6) * env.embeddingUsdPerMtok;
