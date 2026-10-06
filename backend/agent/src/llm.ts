import OpenAI from 'openai';
import { env, secrets } from './env.js';

let client: OpenAI | null = null;

/**
 * The one LLM client. Only OpenAI is wired up; any other LLM_PROVIDER fails loud on the
 * first call rather than quietly answering with a model /health does not name.
 */
export function llm(): OpenAI {
  if (env.llmProvider !== 'openai') {
    throw new Error(`LLM_PROVIDER=${env.llmProvider} is not implemented; set LLM_PROVIDER=openai`);
  }
  if (!secrets.openai) throw new Error('OPENAI_API_KEY is not set');
  client ??= new OpenAI({ apiKey: secrets.openai, maxRetries: 1, timeout: 60_000 });
  return client;
}

export function llmCostUsd(tokensIn: number, tokensOut: number): number {
  return (tokensIn / 1e6) * env.llmInputUsdPerMtok + (tokensOut / 1e6) * env.llmOutputUsdPerMtok;
}
