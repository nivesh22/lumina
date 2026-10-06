/**
 * The jobs worker: its own process (`npm run worker`), so a 60-page PDF is never parsed on
 * the thread that is streaming somebody's answer (DESIGN.md, Components).
 *
 * index_document → GridFS read → parse (pdfjs-dist, page-aware) → chunk → embed →
 *                  write chunks → READ-YOUR-WRITE PROBE → status: 'indexed'
 *
 * Crash safety (AGENTS.md, RAG):
 *   - the claim is atomic, so two workers never take the same job;
 *   - a job left `running` with a stale claimedAt (the worker died) goes back to `pending`;
 *   - finished stages are not re-run: once every chunk is written, a retry only probes;
 *   - after MAX_ATTEMPTS the job and its document are `failed`, with the error.
 *
 * "Upserted" is not "searchable": Atlas Search indexes are eventually consistent, so the
 * document is `indexed` only once the vector index returns one of the chunks just written.
 */
import { hostname } from 'node:os';
import { ObjectId } from 'mongodb';
import pino from 'pino';
import {
  COLLECTIONS,
  SEARCH_INDEXES,
  type ChunkDoc,
  type DocumentDoc,
  type JobDoc
} from '@lumina/contract';
import { env } from './env.js';
import { db } from './db.js';
import { embed } from './embed.js';
import { chunk, parsePdf, parseText } from './parse.js';
import { bucket, kindOf } from './spaces.js';

const log = pino({ level: env.logLevel });
const workerId = `${hostname()}:${process.pid}`;

const MAX_ATTEMPTS = 3;
/** A `running` job not touched for this long belongs to a worker that died (DESIGN.md: 5 min). */
const STALE_MS = (Number(process.env.JOB_STALE_SEC) || 300) * 1000;
const POLL_MS = 1000;
const SWEEP_MS = Math.min(30_000, STALE_MS / 2);
const PROBE_TIMEOUT_MS = 60_000;
const EMBED_BATCH = 64;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cols = async () => {
  const d = await db();
  return {
    jobs: d.collection<JobDoc>(COLLECTIONS.jobs),
    documents: d.collection<DocumentDoc>(COLLECTIONS.documents),
    chunks: d.collection<ChunkDoc>(COLLECTIONS.chunks)
  };
};

/** Atomically take the oldest pending job. */
async function claim(): Promise<JobDoc | null> {
  const { jobs } = await cols();
  return jobs.findOneAndUpdate(
    { status: 'pending', kind: 'index_document' },
    { $set: { status: 'running', claimedAt: new Date(), workerId }, $inc: { attempts: 1 } },
    { sort: { createdAt: 1 }, returnDocument: 'after' }
  );
}

/** Return crashed jobs to the queue, or fail the ones that have used up their attempts. */
async function sweep(): Promise<void> {
  const { jobs } = await cols();
  const stale = new Date(Date.now() - STALE_MS);
  const back = await jobs.updateMany(
    { status: 'running', claimedAt: { $lt: stale }, attempts: { $lt: MAX_ATTEMPTS } },
    { $set: { status: 'pending', error: 'the worker stopped mid-job; retrying' }, $unset: { workerId: '' } }
  );
  if (back.modifiedCount) log.warn({ jobs: back.modifiedCount }, 'returned stale jobs to pending');
  for (const job of await jobs.find({ status: 'running', claimedAt: { $lt: stale }, attempts: { $gte: MAX_ATTEMPTS } }).toArray()) {
    await fail(job, `the worker stopped mid-job ${MAX_ATTEMPTS} times`);
  }
}

async function fail(job: JobDoc, error: string): Promise<void> {
  const { jobs, documents } = await cols();
  await jobs.updateOne({ _id: job._id }, { $set: { status: 'failed', error } });
  await documents.updateOne({ _id: String(job.payload.docId) }, { $set: { status: 'failed', error } });
  log.error({ jobId: job._id, docId: job.payload.docId, error }, 'job failed');
}

async function readUpload(fileId: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of (await bucket()).openDownloadStream(new ObjectId(fileId))) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

async function indexDocument(job: JobDoc): Promise<void> {
  const { jobs, documents, chunks } = await cols();
  const docId = String(job.payload.docId);
  const doc = await documents.findOne({ _id: docId });
  if (!doc) throw new Error(`document ${docId} no longer exists`);
  const setDoc = (fields: Partial<DocumentDoc>) => documents.updateOne({ _id: docId }, { $set: fields, $unset: { error: '' } });

  // Stage 1: parse → chunk → embed → write. Skipped on a retry if every chunk is already in.
  let written = typeof job.payload.written === 'number' ? job.payload.written : null;
  if (written === null || (await chunks.countDocuments({ docId })) !== written) {
    await chunks.deleteMany({ docId }); // a crashed attempt's partial write
    await setDoc({ status: 'parsing', pct: 5 });
    const data = await readUpload(doc.fileId);
    const kind = kindOf(doc.mimeType, doc.title);
    if (!kind) throw new Error(`unsupported file type ${doc.mimeType}`);
    const parsed = kind === 'pdf' ? await parsePdf(new Uint8Array(data)) : parseText(data.toString('utf8'), kind === 'markdown');
    const pieces = chunk(parsed.blocks);
    if (!pieces.length) throw new Error('no text could be extracted (a scanned PDF needs OCR first)');

    await setDoc({ status: 'embedding', pct: 15, chunks: 0, ...(parsed.pages ? { pages: parsed.pages } : {}) });
    for (let i = 0; i < pieces.length; i += EMBED_BATCH) {
      const batch = pieces.slice(i, i + EMBED_BATCH);
      const { vectors } = await embed(batch.map((p) => p.text));
      await chunks.insertMany(
        batch.map((p, j) => ({
          _id: `${docId}:${i + j}`,
          docId,
          spaceId: doc.spaceId,
          userId: doc.userId,
          text: p.text,
          locator: p.locator,
          ord: i + j,
          embedding: vectors[j]!,
          createdAt: new Date()
        }))
      );
      await setDoc({ pct: Math.round(15 + (75 * Math.min(pieces.length, i + EMBED_BATCH)) / pieces.length), chunks: i + batch.length });
    }
    written = pieces.length;
    await jobs.updateOne({ _id: job._id }, { $set: { 'payload.written': written } });
  }

  // Stage 2: the read-your-write probe. Only a chunk the index returns makes it `indexed`.
  await setDoc({ status: 'embedding', pct: 92, chunks: written });
  await probe(doc.spaceId, docId);
  await setDoc({ status: 'indexed', pct: 100, chunks: written });
  await jobs.updateOne({ _id: job._id }, { $set: { status: 'done' }, $unset: { error: '' } });
}

/** Query the vector index with a chunk we just wrote until it comes back, with backoff. */
async function probe(spaceId: string, docId: string): Promise<void> {
  const { chunks } = await cols();
  const first = await chunks.findOne({ docId }, { sort: { ord: 1 }, projection: { embedding: 1 } });
  if (!first) throw new Error('probe: no chunk to look for');
  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  for (let wait = 300; ; wait = Math.min(wait * 2, 4000)) {
    const hits = await chunks
      .aggregate<{ docId: string }>([
        {
          $vectorSearch: {
            index: SEARCH_INDEXES.chunksVector,
            path: 'embedding',
            queryVector: first.embedding,
            numCandidates: 50,
            limit: 10,
            filter: { spaceId }
          }
        },
        { $project: { docId: 1 } }
      ])
      .toArray();
    if (hits.some((h) => h.docId === docId)) return;
    if (Date.now() + wait > deadline) throw new Error('index not caught up: the vector index did not return the new chunks within 60 s');
    await sleep(wait);
  }
}

async function run(job: JobDoc): Promise<void> {
  const t0 = Date.now();
  log.info({ jobId: job._id, docId: job.payload.docId, attempt: job.attempts }, 'job started');
  try {
    await indexDocument(job);
    log.info({ jobId: job._id, docId: job.payload.docId, ms: Date.now() - t0 }, 'job done');
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (job.attempts >= MAX_ATTEMPTS) return fail(job, error);
    const { jobs, documents } = await cols();
    await jobs.updateOne({ _id: job._id }, { $set: { status: 'pending', error }, $unset: { workerId: '' } });
    await documents.updateOne(
      { _id: String(job.payload.docId) },
      { $set: { status: 'pending', error: `attempt ${job.attempts} of ${MAX_ATTEMPTS} failed: ${error}; retrying` } }
    );
    log.warn({ jobId: job._id, attempt: job.attempts, error }, 'job failed; will retry');
  }
}

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // Finish the current job, then exit. A hard kill is what the sweeper is for.
    stopping = true;
  });
}

async function main(): Promise<void> {
  log.info({ workerId, maxAttempts: MAX_ATTEMPTS, staleMs: STALE_MS }, 'jobs worker up');
  setInterval(() => sweep().catch((err) => log.error({ err: (err as Error).message }, 'sweep failed')), SWEEP_MS).unref();
  await sweep().catch((err) => log.error({ err: (err as Error).message }, 'sweep failed'));
  // The worker must outlive any one failure. A Mongo outage once killed it from inside run()'s
  // own error handling, and every upload after that sat at `pending` with nothing to pick it
  // up. Now any error is logged and the loop backs off; a job it was holding stays `running`
  // and the sweeper returns it to the queue once its claim goes stale.
  let backoff = POLL_MS;
  while (!stopping) {
    try {
      const job = await claim();
      if (job) await run(job);
      else await sleep(POLL_MS);
      backoff = POLL_MS;
    } catch (err) {
      log.error({ err: (err as Error).message, retryInMs: backoff }, 'worker loop error; is Mongo reachable?');
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
  log.info('jobs worker stopped');
  process.exit(0);
}

void main();
