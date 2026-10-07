/**
 * LUMINA agent service — the AI backend. PROVIDED SKELETON: YOU BUILD THIS OUT.
 * This is where the real work is. Provider keys live only in this process.
 *
 * What is already here: the server, /health (Mongo ping + which model, provider and
 * vector backend are live), and a 501 for every other route.
 *
 * What you build (README Part 1, in this order — each step is testable with curl -N):
 *   1. the QUICK loop: plan → choose tool → observe → repeat → answer, with web_search
 *      and fetch_page, streaming trace → sources → token → done. sources BEFORE the
 *      first token. Disable compression on this route and flush after every event.
 *   2. the search cache: in-process LRU over the searchCache collection (TTL index),
 *      key = sha256(normalized query + provider). searchCached only when every hit.
 *   3. threads + messages, so a follow-up sees the thread.
 *   4. memory: save_memory / recall_memory over the memories vector index; GET /memory,
 *      DELETE /memory/:id.
 *   5. the run log: one runs/<requestId>.json per answer, in the RunLog shape from the
 *      contract. Ten lines. The gates read it, so it is not optional.
 *   6. spaces + the jobs worker: upload → GridFS → parse → chunk → embed → upsert →
 *      read-your-write probe → indexed.
 *   7. hybrid retrieval: $vectorSearch + $search fused with RRF, page locators.
 *   8. DEEP search (depth: "deep"): plan_research decomposes the question into 3–6
 *      sub-questions, you stream a `plan` event BEFORE retrieving anything, research each
 *      sub-question, then merge the results into ONE citation numbering and synthesise.
 *      Every trace step and every source carries the subQuestion it served. Deep runs
 *      under the wider caps (maxToolCallsDeep, maxWallClockSecDeep) and behind
 *      DEEP_DAILY_CAP → 429 {error, resetsAt}.
 *
 * Three rules to hold on to while you write it:
 *   - Fail loud. A provider exception ends the run with terminated:"error" and a 502.
 *     Never a try/catch that returns a plausible answer. (Live Translate served English
 *     for weeks because of exactly that catch.)
 *   - Grounded or nothing. A citation that does not resolve to something retrieved in
 *     THIS request is an automatic fail.
 *   - Depth is opted into, never drifted into. A quick search may not call plan_research,
 *     however much the model would like to. Deep costs several times more, and a product
 *     that escalates itself is a product with an unbounded bill.
 */
import express from 'express';
import multer from 'multer';
import pino from 'pino';
import { mkdirSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import {
  AskBody,
  CreateSpaceBody,
  CreateSpaceResponse,
  CreateThreadBody,
  CreateThreadResponse,
  HealthResponse,
  MAX_UPLOAD_BYTES,
  UploadDocumentResponse,
  REQUEST_HEADER,
  ROUTES,
  USER_HEADER,
  newId
} from '@lumina/contract';
import { env } from './env.js';
import { pingDb } from './db.js';
import { runQuick } from './quick.js';
import { warmParsePool } from './parsepool.js';
import { llm } from './llm.js';
import { getStats } from './stats.js';
import { deepUsedToday, releaseDeep, reserveDeep, resetsAt as deepResetsAt } from './deepcap.js';
import { runDeep } from './deep.js';
import { acceptUpload, createSpace, findSpace, kindOf, listDocuments, listSpaces } from './spaces.js';
import { list as listMemories, remove as removeMemory } from './memory.js';
import { createThread, findThread, getThread, listThreads, recentHistory, saveAnswer, saveQuestion } from './threads.js';

const log = pino({ level: env.logLevel });
const app = express();

app.disable('x-powered-by');
app.use((req, res, next) =>
  req.path.endsWith('/documents') && req.method === 'POST'
    ? next()
    : express.json({ limit: '1mb' })(req, res, next)
);

mkdirSync(env.runsDir, { recursive: true });

// ---------------------------------------------------------------- /health (implemented)

app.get('/health', async (_req, res) => {
  const dbStatus = await pingDb();
  const body: HealthResponse = {
    status: dbStatus === 'ok' ? 'ok' : 'degraded',
    model: env.llmModel,
    searchProvider: env.searchProvider,
    vectorStore: env.vectorBackend,
    db: dbStatus,
    ai: { status: 'ok' }
  };
  res.status(dbStatus === 'ok' ? 200 : 503).json(body);
});

// ---------------------------------------------------------------- request id + user

app.use((req, res, next) => {
  const requestId = req.header(REQUEST_HEADER) || newId('req');
  res.locals.requestId = requestId;
  res.set(REQUEST_HEADER, requestId);
  next();
});

/**
 * Only the gateway may call the agent (DESIGN.md, Q3). Private networking is the real wall;
 * this is the second one, and the one that still holds on a laptop or a misconfigured
 * network. Unset GATEWAY_SECRET (local dev) means no check. /health stays open for probes.
 */
const secret = Buffer.from(env.gatewaySecret);
app.use((req, res, next) => {
  if (!secret.length || req.path === '/health') return next();
  const given = Buffer.from(req.header('x-gateway-secret') ?? '');
  if (given.length === secret.length && timingSafeEqual(given, secret)) return next();
  res.status(403).json({ error: 'the agent service only accepts calls from the gateway', status: 403 });
});

/** X-User-Id or 401. The gateway checks it too; the agent does not trust that it did. */
function userOf(req: express.Request, res: express.Response): string | null {
  const userId = req.header(USER_HEADER)?.trim();
  if (!userId) {
    res.status(401).json({ error: 'X-User-Id header is required', status: 401, requestId: res.locals.requestId });
    return null;
  }
  return userId;
}

// ---------------------------------------------------------------- threads

app.post('/threads', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    const body = CreateThreadBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((i) => i.message).join('; '), status: 400 });
      return;
    }
    const threadId = newId('thr');
    await createThread(userId, threadId, body.data.title);
    res.status(201).json(CreateThreadResponse.parse({ threadId }));
  } catch (err) {
    next(err);
  }
});

app.get('/threads', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    res.json(await listThreads(userId));
  } catch (err) {
    next(err);
  }
});

app.get('/threads/:threadId', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    const thread = await findThread(userId, req.params.threadId);
    if (!thread) {
      res.status(404).json({ error: `no thread ${req.params.threadId}`, status: 404 });
      return;
    }
    res.json(await getThread(thread));
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- memory

app.get('/memory', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    res.json(await listMemories(userId));
  } catch (err) {
    next(err);
  }
});

app.delete('/memory/:memoryId', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    if (!(await removeMemory(userId, req.params.memoryId))) {
      res.status(404).json({ error: `no memory ${req.params.memoryId}`, status: 404 });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- spaces & documents

app.post('/spaces', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    const body = CreateSpaceBody.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((i) => i.message).join('; '), status: 400 });
      return;
    }
    res.status(201).json(CreateSpaceResponse.parse(await createSpace(userId, body.data.name)));
  } catch (err) {
    next(err);
  }
});

app.get('/spaces', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    res.json(await listSpaces(userId));
  } catch (err) {
    next(err);
  }
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } }).single('file');

app.post('/spaces/:spaceId/documents', (req, res, next) => {
  const userId = userOf(req, res);
  if (!userId) return;
  upload(req, res, async (err: unknown) => {
    try {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `file too large: limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`, status: 413 });
        return;
      }
      if (err) {
        res.status(400).json({ error: `upload failed: ${(err as Error).message}`, status: 400 });
        return;
      }
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'no file: send it as multipart field "file"', status: 400 });
        return;
      }
      if (!kindOf(file.mimetype, file.originalname)) {
        res.status(400).json({ error: `unsupported file type ${file.mimetype}: upload PDF, Markdown or plain text`, status: 400 });
        return;
      }
      // acceptUpload checks the Space in parallel with storing the file (the 202 budget).
      const accepted = await acceptUpload(userId, req.params.spaceId, file);
      if (!accepted) {
        res.status(404).json({ error: `no space ${req.params.spaceId}`, status: 404 });
        return;
      }
      res.status(202).json(UploadDocumentResponse.parse({ docId: accepted.docId, status: 'pending' }));
    } catch (e) {
      next(e);
    }
  });
});

app.get('/spaces/:spaceId/documents', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    if (!(await findSpace(userId, req.params.spaceId))) {
      res.status(404).json({ error: `no space ${req.params.spaceId}`, status: 404 });
      return;
    }
    res.json(await listDocuments(req.params.spaceId));
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- stats

app.get('/stats', async (req, res, next) => {
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    res.json(await getStats(await deepUsedToday(userId)));
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- ask

app.post('/threads/:threadId/ask', async (req, res, next) => {
  // TTFT and latency are measured from here, when the request arrived, not when the loop began.
  const startedAt = Date.now();
  try {
    const userId = userOf(req, res);
    if (!userId) return;
    const body = AskBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: body.error.issues.map((i) => i.message).join('; '), status: 400 });
      return;
    }
    const { mode, spaceId } = body.data;
    if (mode === 'docs' && !spaceId) {
      res.status(400).json({ error: 'mode "docs" needs a spaceId', status: 400 });
      return;
    }
    const { threadId } = req.params;
    // Thread, history and Space in one round trip; history is discarded if the thread is not theirs.
    const [thread, history, space] = await Promise.all([
      findThread(userId, threadId),
      recentHistory(threadId),
      spaceId ? findSpace(userId, spaceId) : Promise.resolve(null)
    ]);
    if (!thread) {
      res.status(404).json({ error: `no thread ${threadId}`, status: 404 });
      return;
    }
    if (spaceId && !space) {
      res.status(404).json({ error: `no space ${spaceId}`, status: 404 });
      return;
    }
    const ask = { requestId: res.locals.requestId as string, userId, threadId, query: body.data.query, history, startedAt, mode, spaceId };

    if (body.data.depth === 'deep') {
      // The spend gate, here next to the spending: reserve before anything is spent. If the
      // counter cannot be read, fail closed: no reservation, no deep search.
      if (!(await reserveDeep(userId))) {
        res.status(429).json({
          error: `deep-search daily limit reached (${env.deepDailyCap} per day)`,
          status: 429,
          resetsAt: deepResetsAt(),
          requestId: res.locals.requestId
        });
        return;
      }
      const savingQuestion = saveQuestion(thread, body.data.query);
      let result = null;
      try {
        result = await runDeep(ask, res);
      } catch (err) {
        // Failed before the plan: nothing was spent, so the allowance comes back.
        if ((err as { beforePlan?: boolean }).beforePlan) await releaseDeep(userId);
        else throw err;
      }
      await savingQuestion;
      if (result) await saveAnswer(thread, result.text, result.sources, result.done, result.subQuestions);
      return;
    }

    // Recorded alongside the answer rather than before it, so it costs no time to first token.
    const savingQuestion = saveQuestion(thread, body.data.query);
    const result = await runQuick(ask, res);
    await savingQuestion;
    if (result) await saveAnswer(thread, result.text, result.sources, result.done);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- everything else: 501

const notImplemented = (route: string) => (_req: express.Request, res: express.Response) => {
  res.status(501).json({ error: `not implemented yet: ${route}. Build it in backend/agent/src/.`, status: 501 });
};

for (const route of ROUTES) {
  if (route.path === '/health' || route.path === '/evals/report.json') continue;
  const method = route.method.toLowerCase() as 'get' | 'post' | 'delete';
  app[method](route.path, notImplemented(`${route.method} ${route.path}`));
}

app.use((req, res) => res.status(404).json({ error: `no route ${req.method} ${req.path}`, status: 404 }));

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  log.error({ err, requestId: res.locals.requestId }, 'agent error');
  // Mid-stream the status line is already sent: end the stream rather than throw again.
  if (res.headersSent) return void res.end();
  res.status(502).json({ error: err.message, status: 502 });
});

app.listen(env.port, () => {
  warmParsePool();
  // Open the connection to OpenAI now (a free call), so the first answer after a deploy
  // does not pay for DNS + TLS on top of its first token.
  void llm().models.list().catch((err: Error) => log.warn({ err: err.message }, 'OpenAI warm-up failed'));
  log.info(
    {
      port: env.port,
      model: env.llmModel,
      searchProvider: env.searchProvider,
      vectorStore: env.vectorBackend,
      caps: {
        quick: { toolCalls: env.maxToolCalls, wallClockSec: env.maxWallClockSec },
        deep: { toolCalls: env.maxToolCallsDeep, wallClockSec: env.maxWallClockSecDeep, dailyCap: env.deepDailyCap }
      }
    },
    'agent up — every route but /health returns 501 until you build it'
  );
});
