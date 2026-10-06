import { createHash } from 'node:crypto';
import pino from 'pino';
import { COLLECTIONS, type SearchCacheDoc } from '@lumina/contract';
import { env } from './env.js';
import { db } from './db.js';
import { webSearch, type SearchResult } from './search.js';
import { Lru } from './lru.js';

const log = pino({ level: env.logLevel });

const memory = new Lru<SearchResult[]>(500);
const CACHE_READ_TIMEOUT_MS = 1500;

export type CacheTier = 'memory' | 'db' | false;

export interface CachedSearch {
  results: SearchResult[];
  /** Which tier answered, or false for a live provider call. */
  cached: CacheTier;
  /** Set when the cache was skipped on purpose, so the trace can say why. */
  bypass?: string;
}

/** Case, spacing and trailing punctuation do not change what a search means. */
export const normalizeQuery = (q: string) =>
  q
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s?!.]+$/, '')
    .trim();

export const cacheKey = (query: string, provider: string) =>
  createHash('sha256').update(`${normalizeQuery(query)}\n${provider}`).digest('hex');

/**
 * A question about now must not be answered from six hours ago (SPEC 5.2, Should).
 * Deliberately conservative: a false positive costs one live search, a false negative
 * serves stale news.
 */
export function timeSensitive(query: string, now = new Date()): string | undefined {
  const q = query.toLowerCase();
  const word = /\b(today|tonight|yesterday|latest|newest|breaking|right now|currently|this (week|month|year)|news)\b/.exec(q);
  if (word) return `"${word[0]}" asks about now`;
  for (const m of q.matchAll(/\b(19|20)\d{2}\b/g)) {
    if (Number(m[0]) >= now.getFullYear()) return `mentions ${m[0]}`;
  }
  return undefined;
}

/**
 * Two tiers in front of the provider: this process's LRU, then the `searchCache`
 * collection, whose TTL index expires rows at `expiresAt`. The cache is derived state
 * (DESIGN.md, State): if Mongo is down the search goes live and the answer is unaffected,
 * so a cache failure is logged and never thrown. A provider failure is thrown.
 */
export async function cachedSearch(query: string, signal: AbortSignal): Promise<CachedSearch> {
  const bypass = timeSensitive(query);
  if (bypass) return { results: await webSearch(query, signal), cached: false, bypass };

  const key = cacheKey(query, env.searchProvider);
  const fromMemory = memory.get(key);
  if (fromMemory) return { results: fromMemory, cached: 'memory' };

  try {
    // The cache is optional, so it gets a tight budget: a slow Mongo means a live search,
    // never a slow answer. (A live search costs ~0.8 s; waiting longer than that is a loss.)
    const row = await (await db())
      .collection<SearchCacheDoc>(COLLECTIONS.searchCache)
      .findOne({ _id: key, expiresAt: { $gt: new Date() } }, { timeoutMS: CACHE_READ_TIMEOUT_MS });
    if (row) {
      const results = row.results as unknown as SearchResult[];
      memory.set(key, results, new Date(row.expiresAt).getTime());
      return { results, cached: 'db' };
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'search cache read failed; searching live');
  }

  const results = await webSearch(query, signal);
  // An empty result is not worth remembering for six hours.
  if (results.length) {
    const expiresAt = new Date(Date.now() + env.searchCacheTtlSeconds * 1000);
    memory.set(key, results, expiresAt.getTime());
    db()
      .then((d) =>
        d.collection<SearchCacheDoc>(COLLECTIONS.searchCache).replaceOne(
          { _id: key },
          {
            provider: env.searchProvider,
            query: normalizeQuery(query),
            results: results as unknown as Record<string, unknown>[],
            expiresAt,
            createdAt: new Date()
          },
          { upsert: true }
        )
      )
      .catch((err) => log.warn({ err: (err as Error).message }, 'search cache write failed'));
  }
  return { results, cached: false };
}
