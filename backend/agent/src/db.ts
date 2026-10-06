import { MongoClient, type Db } from 'mongodb';
import { env } from './env.js';

let connecting: Promise<MongoClient> | null = null;

/**
 * One client per process. The driver pools connections; do not open one per request.
 * A failed connect is forgotten, so the next call retries: otherwise one blip at startup
 * leaves a closed client cached and every query fails until the process restarts.
 */
export async function db(): Promise<Db> {
  if (!env.mongoUri) throw new Error('MONGODB_URI is not set — copy .env.example to .env');
  // timeoutMS bounds EVERY operation. The driver's default is to wait forever, and a stuck
  // call ignores the answer's abort signal: in the bench that held requests open for five
  // minutes past the 90 s cap. Now a stuck call throws, and the answer fails loudly (502).
  connecting ??= new MongoClient(env.mongoUri, { serverSelectionTimeoutMS: 5000, timeoutMS: env.mongoTimeoutMs })
    .connect()
    .catch((err) => {
      connecting = null;
      throw err;
    });
  return (await connecting).db(env.mongoDb);
}

export async function pingDb(): Promise<'ok' | 'down'> {
  try {
    await (await db()).command({ ping: 1 });
    return 'ok';
  } catch {
    return 'down';
  }
}
