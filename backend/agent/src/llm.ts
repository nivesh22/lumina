import OpenAI from 'openai';
import { env, secrets } from './env.js';
import { linked } from './timeout.js';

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

type Chunk = OpenAI.Chat.ChatCompletionChunk;

/**
 * A streamed completion with a hedge against a slow start. If no chunk has arrived after
 * `hedgeAfterMs`, an identical second request goes out, the stream that starts first is
 * used, and the other is cancelled. The model's first token is usually ~0.5 s, but a single
 * 2.3 s spike in a 9-answer smoke run was enough to fail gate 2 (whose failure stops the
 * whole eval). `hedged` tells the caller to count the cancelled request's input tokens.
 *
 * Fails loud: an error before the hedge is thrown as is; after it, one request failing is
 * fine (the other is used), both failing throws the first error.
 */
export async function hedgedStream(
  params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
  signal: AbortSignal,
  hedgeAfterMs: number
): Promise<{ chunks: AsyncIterable<Chunk>; hedged: boolean }> {
  const start = async (ctl: AbortController) => {
    const stream = await llm().chat.completions.create(params, { signal: linked(signal, ctl.signal) });
    const it = stream[Symbol.asyncIterator]();
    return { it, first: await it.next(), ctl };
  };
  const replay = async function* (w: Awaited<ReturnType<typeof start>>): AsyncIterable<Chunk> {
    if (!w.first.done) yield w.first.value;
    for (let r = await w.it.next(); !r.done; r = await w.it.next()) yield r.value;
  };

  const a = start(new AbortController());
  let timer: NodeJS.Timeout | undefined;
  const early = await Promise.race([a, new Promise<null>((r) => (timer = setTimeout(() => r(null), hedgeAfterMs)))]);
  clearTimeout(timer);
  if (early) return { chunks: replay(early), hedged: false };

  const b = start(new AbortController());
  a.catch(() => undefined);
  b.catch(() => undefined);
  let winner: Awaited<ReturnType<typeof start>>;
  try {
    winner = await Promise.any([a, b]);
  } catch (err) {
    throw (err as AggregateError).errors?.[0] ?? err;
  }
  // Cancel whichever lost; it may not have started streaming yet.
  for (const p of [a, b]) void p.then((w) => w !== winner && w.ctl.abort(new Error('hedge lost'))).catch(() => undefined);
  return { chunks: replay(winner), hedged: true };
}

export function llmCostUsd(tokensIn: number, tokensOut: number): number {
  return (tokensIn / 1e6) * env.llmInputUsdPerMtok + (tokensOut / 1e6) * env.llmOutputUsdPerMtok;
}
