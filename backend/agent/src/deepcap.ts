import { MongoServerError } from 'mongodb';
import { env } from './env.js';
import { db } from './db.js';
import { utcDayKey, utcDayStart } from './stats.js';

/**
 * The deep-search spend gate (DESIGN.md, State): one counter per user per UTC day, and a
 * slot is RESERVED with one atomic operation before anything is spent, so two concurrent
 * deep searches at 4 of 5 cannot both get through. It lives here, in the agent, next to the
 * spending: a cap on the gateway is a cap you bypass by calling the agent directly.
 */
interface DeepUsage {
  _id: string;
  userId: string;
  day: string;
  count: number;
}

const usage = async () => (await db()).collection<DeepUsage>('deepUsage');
const keyOf = (userId: string) => `${userId}:${utcDayKey()}`;

/** When today's cap lifts: the next UTC midnight. */
export const resetsAt = () => new Date(utcDayStart().getTime() + 24 * 3600_000).toISOString();

/** Take one deep search from today's allowance. False when the cap is reached. Throws if Mongo is down: fail closed. */
export async function reserveDeep(userId: string): Promise<boolean> {
  try {
    const row = await (await usage()).findOneAndUpdate(
      { _id: keyOf(userId), count: { $lt: env.deepDailyCap } },
      { $inc: { count: 1 }, $setOnInsert: { userId, day: utcDayKey() } },
      { upsert: true, returnDocument: 'after' }
    );
    return row !== null;
  } catch (err) {
    // The filter missed because count >= cap, so the upsert collided with the existing row.
    if (err instanceof MongoServerError && err.code === 11000) return false;
    throw err;
  }
}

/** Give the slot back: only for a deep search that failed before it spent anything. */
export async function releaseDeep(userId: string): Promise<void> {
  await (await usage()).updateOne({ _id: keyOf(userId), count: { $gt: 0 } }, { $inc: { count: -1 } });
}

export async function deepUsedToday(userId: string): Promise<number> {
  return (await (await usage()).findOne({ _id: keyOf(userId) }))?.count ?? 0;
}
