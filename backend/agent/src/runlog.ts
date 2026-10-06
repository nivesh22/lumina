import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pino from 'pino';
import { COLLECTIONS, RunLog, type RunDoc } from '@lumina/contract';
import { env } from './env.js';
import { db } from './db.js';

const log = pino({ level: env.logLevel });

/**
 * One run log per answer, in two places (DESIGN.md, State): the `runs` collection is the
 * record everywhere, and runs/<requestId>.json is the local copy quality/check.mjs reads.
 * Validated against the contract first, so a malformed log fails here and not in a gate.
 */
export async function writeRunLog(run: RunLog, meta: Omit<RunDoc, keyof RunLog | 'createdAt'>): Promise<void> {
  // A run log that fails validation is a bug to see in the logs, never a reason to break the
  // answer it describes: this runs before the stream is closed.
  const parsed = RunLog.safeParse(run);
  if (!parsed.success) {
    log.error({ requestId: meta.requestId, issues: parsed.error.issues }, 'run log failed validation; not written');
    return;
  }
  const body = parsed.data;
  const file = writeFile(join(env.runsDir, `${meta.requestId}.json`), JSON.stringify(body, null, 2));
  const doc = (async () => {
    const d = await db();
    await d.collection(COLLECTIONS.runs).insertOne({ ...body, ...meta, createdAt: new Date() });
  })();
  for (const r of await Promise.allSettled([file, doc])) {
    if (r.status === 'rejected') log.error({ err: r.reason, requestId: meta.requestId }, 'run log write failed');
  }
}
