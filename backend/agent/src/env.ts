import { config } from 'dotenv';
import { resolve } from 'node:path';

// The single .env at the assignment root. Provider keys are read HERE and nowhere else.
config({ path: resolve(process.cwd(), '../../.env') });
config({ path: resolve(process.cwd(), '.env') });

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
export const env = {
  port: num(process.env.PORT_AGENT ?? process.env.PORT, 8000),
  mongoUri: process.env.MONGODB_URI ?? '',
  mongoDb: process.env.MONGODB_DB ?? 'lumina',
  /** The longest any one database operation may take. Longer than a big insertMany or GridFS read, far shorter than "forever". */
  mongoTimeoutMs: num(process.env.MONGO_TIMEOUT_MS, 15000),
  vectorBackend: (process.env.VECTOR_BACKEND ?? 'atlas-vector-search') as
    | 'atlas-vector-search'
    | 'mongo-cosine-scan',

  llmProvider: process.env.LLM_PROVIDER ?? 'anthropic',
  llmModel: process.env.LLM_MODEL ?? 'claude-sonnet-5',

  // Prices for costUsd in `done` and the run log. Defaults are gpt-4o-mini's list price;
  // set them to your provider's published rates. They must match what /stats reports.
  llmInputUsdPerMtok: num(process.env.LLM_INPUT_USD_PER_MTOK, 0.15),
  llmOutputUsdPerMtok: num(process.env.LLM_OUTPUT_USD_PER_MTOK, 0.6),
  searchUsdPerCall: num(process.env.SEARCH_USD_PER_CALL, 0.008),
  embeddingUsdPerMtok: num(process.env.EMBEDDING_USD_PER_MTOK, 0.02),

  searchProvider: (process.env.SEARCH_PROVIDER ?? 'tavily') as 'tavily' | 'serpapi',
  // Measured on 3 queries: basic ~1.4 s, fast ~0.8 s, ultra-fast ~0.5 s. The first-token
  // budget is 2.5 s, and the search is the first thing on that clock.
  tavilySearchDepth: process.env.TAVILY_SEARCH_DEPTH ?? 'fast',
  searchCacheTtlSeconds: num(process.env.SEARCH_CACHE_TTL_SECONDS, 21600),

  embeddingModel: process.env.EMBEDDING_MODEL ?? 'text-embedding-3-small',

  // Retrieval over a Space (SPEC 5.4: top-k and thresholds are config, not code).
  /** Candidates each half of hybrid retrieval returns before fusion. */
  ragCandidates: num(process.env.RAG_CANDIDATES, 20),
  /** Document sources per answer. The bench scores recall@5 and grounding on the top 5. */
  ragTopK: num(process.env.RAG_TOP_K, 5),
  /** The k in reciprocal rank fusion, 1 / (k + rank). 60 is the usual default. */
  rrfK: num(process.env.RRF_K, 60),
  // mode=auto router. Atlas reports cosine as (1 + cos) / 2, so scores sit high. Measured on
  // the gold corpus: gold questions' best match 0.67–0.88, unrelated web questions 0.54–0.61.
  /** A best vector match at or above this answers from the Space alone... */
  autoDocsOnlyScore: num(process.env.AUTO_DOCS_ONLY_SCORE, 0.66),
  /** ...at or above this, from the Space and the web together; below it, from the web. */
  autoDocsScore: num(process.env.AUTO_DOCS_SCORE, 0.62),

  // Deep search is the expensive gear, so its limits are configuration, not code.
  deepSubQuestionsMin: num(process.env.DEEP_SUB_QUESTIONS_MIN, 3),
  deepSubQuestionsMax: num(process.env.DEEP_SUB_QUESTIONS_MAX, 6),
  deepDailyCap: num(process.env.DEEP_DAILY_CAP, 5),

  // The hard caps from AGENTS.md. Raising these to make a gate pass is the failure mode
  // the caps exist to catch. Two gears, two envelopes.
  maxToolCalls: num(process.env.MAX_TOOL_CALLS, 8),
  maxWallClockSec: num(process.env.MAX_WALL_CLOCK_SEC, 90),
  maxToolCallsDeep: num(process.env.MAX_TOOL_CALLS_DEEP, 24),
  maxWallClockSecDeep: num(process.env.MAX_WALL_CLOCK_SEC_DEEP, 240),

  /** When set, every route but /health requires this in X-Gateway-Secret. Unset in local dev. */
  gatewaySecret: process.env.GATEWAY_SECRET ?? '',

  logLevel: process.env.LOG_LEVEL ?? 'info',
  /** Where the per-answer run logs land. quality/check.mjs reads this folder. */
  runsDir: resolve(process.cwd(), '../../runs')
} as const;

/** Never log or return these. /health names the model; it never echoes a key. */
export const secrets = {
  anthropic: process.env.ANTHROPIC_API_KEY ?? '',
  openai: process.env.OPENAI_API_KEY ?? '',
  tavily: process.env.TAVILY_API_KEY ?? '',
  serpapi: process.env.SERPAPI_API_KEY ?? ''
} as const;
