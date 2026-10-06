import pino from 'pino';
import { COLLECTIONS, StatsResponse, type RequestDoc } from '@lumina/contract';
import { env } from './env.js';
import { db } from './db.js';

const log = pino({ level: env.logLevel });

/** One per answer, written by the loop that produced it. ttftMs and searchCached ride along for /stats. */
export type RequestRow = RequestDoc & { ttftMs?: number; searchCached?: boolean };

export async function recordRequest(row: Omit<RequestRow, 'createdAt'>): Promise<void> {
  try {
    await (await db()).collection<RequestRow>(COLLECTIONS.requests).insertOne({ ...row, createdAt: new Date() });
  } catch (err) {
    // The run log and the pino line still hold the answer; /stats just undercounts it.
    log.error({ err: (err as Error).message, requestId: row.requestId }, 'requests row write failed');
  }
}

/** The start of today in UTC: the window /stats and the deep-search cap both count in. */
export const utcDayStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
export const utcDayKey = (now = new Date()) => utcDayStart(now).toISOString().slice(0, 10);

/**
 * Today's numbers, from the same rows the run logs describe, so they reconcile. Service-wide,
 * except deepToday, which is this user's spend against their own cap.
 */
export async function getStats(deepToday: number): Promise<StatsResponse> {
  const rows = await (await db())
    .collection<RequestRow>(COLLECTIONS.requests)
    .find({ createdAt: { $gte: utcDayStart() } }, { projection: { terminated: 1, costUsd: 1, ttftMs: 1, searchCached: 1, depth: 1 } })
    .toArray();
  const answers = rows.filter((r) => r.terminated && r.terminated !== 'error');
  const quick = answers.filter((r) => r.depth !== 'deep');
  const ttfts = quick.map((r) => r.ttftMs ?? 0).sort((a, b) => a - b);
  const p95 = ttfts.length ? ttfts[Math.min(ttfts.length - 1, Math.ceil(0.95 * ttfts.length) - 1)]! : 0;
  const cached = quick.filter((r) => r.searchCached).length;
  return StatsResponse.parse({
    requests: rows.length,
    answers: answers.length,
    searchCacheHitRatePct: quick.length ? Math.round((cached / quick.length) * 1000) / 10 : 0,
    ttftP95Ms: p95,
    costUsdToday: Math.round(rows.reduce((s, r) => s + (r.costUsd ?? 0), 0) * 1e6) / 1e6,
    deepToday,
    deepDailyCap: env.deepDailyCap
  });
}
