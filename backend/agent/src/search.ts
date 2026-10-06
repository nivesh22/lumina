import { env, secrets } from './env.js';
import { deadline, withTimeout } from './timeout.js';

export interface SearchResult {
  title: string;
  url: string;
  /** The provider's own snippet. Never cited: answers are built from fetched page text. */
  snippet: string;
}

const SEARCH_TIMEOUT_MS = 8000;

/** SEARCH_PROVIDER picks the backend; nothing else in the agent knows which one is live. */
export async function webSearch(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  // A timer-driven deadline (see timeout.ts), plus withTimeout so the call settles even if
  // the provider stalls in a way the abort does not reach.
  const limit = deadline(signal, SEARCH_TIMEOUT_MS, `search timed out after ${SEARCH_TIMEOUT_MS} ms`);
  try {
    const call =
      env.searchProvider === 'tavily'
        ? tavily(query, limit.signal)
        : env.searchProvider === 'serpapi'
          ? serpapi(query, limit.signal)
          : Promise.reject(new Error(`unknown SEARCH_PROVIDER ${String(env.searchProvider)}`));
    return await withTimeout(call, SEARCH_TIMEOUT_MS + 1000, `search timed out after ${SEARCH_TIMEOUT_MS} ms`);
  } finally {
    limit.done();
  }
}

async function tavily(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  if (!secrets.tavily) throw new Error('TAVILY_API_KEY is not set');
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.tavily}` },
    body: JSON.stringify({ query, max_results: 8, search_depth: env.tavilySearchDepth }),
    signal
  });
  if (!res.ok) throw new Error(`tavily ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { results?: { title?: string; url: string; content?: string }[] };
  return (body.results ?? []).map((r) => ({ title: r.title || r.url, url: r.url, snippet: r.content ?? '' }));
}

async function serpapi(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  if (!secrets.serpapi) throw new Error('SERPAPI_API_KEY is not set');
  const url = new URL('https://serpapi.com/search.json');
  url.search = new URLSearchParams({ engine: 'google', q: query, num: '8', api_key: secrets.serpapi }).toString();
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`serpapi ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as {
    error?: string;
    organic_results?: { title?: string; link: string; snippet?: string }[];
  };
  if (body.error) throw new Error(`serpapi: ${body.error}`);
  return (body.organic_results ?? []).map((r) => ({ title: r.title || r.link, url: r.link, snippet: r.snippet ?? '' }));
}
