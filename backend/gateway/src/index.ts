/**
 * LUMINA gateway — the software backend, and the only service the browser talks to.
 *
 *   1. X-User-Id enforcement           → 401 without it, on every route but /health
 *   2. zod validation from @lumina/contract → 400 on a bad body, with the zod message
 *   3. a per-user rate limit           → 429 on the expensive routes (ask, upload)
 *   4. the proxy to the agent service, and SSE pass-through for /threads/:id/ask
 *   5. 502 for any upstream failure    → never a 2xx when the agent threw
 *
 * Routes the agent has not built yet still answer 501, because the agent says so and the
 * gateway relays it: the UI's "not implemented yet" stays an honest progress bar.
 * No provider key is ever read here.
 */
import express from 'express';
import cors from 'cors';
import pino from 'pino';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { ZodTypeAny } from 'zod';
import {
  AskBody,
  CreateSpaceBody,
  CreateThreadBody,
  HealthResponse,
  MAX_UPLOAD_BYTES,
  REQUEST_HEADER,
  USER_HEADER
} from '@lumina/contract';
import { env } from './env.js';
import { RateLimiter } from './ratelimit.js';
import { proxyJson, proxyStream, proxyUpload } from './proxy.js';

const log = pino({ level: env.logLevel });
const app = express();
const limiter = new RateLimiter(env.rateLimitPerMinute);
setInterval(() => limiter.sweep(), 5 * 60_000).unref();

type Handler = (req: express.Request, res: express.Response, next: express.NextFunction) => unknown;
/** Express 4 does not catch a rejected promise; route it to the 502 handler instead. */
const wrap =
  (fn: Handler): express.RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

app.disable('x-powered-by');
app.use(cors({ origin: env.corsOrigins, credentials: false, exposedHeaders: [REQUEST_HEADER] }));

// One request id, reused if the caller sent one, generated if not, forwarded to the agent
// service and logged by both. This is what makes one request greppable end to end.
app.use((req, res, next) => {
  const id = (req.header(REQUEST_HEADER) ?? `req_${randomUUID().slice(0, 12)}`).trim();
  res.locals.requestId = id;
  res.setHeader(REQUEST_HEADER, id);
  next();
});

// One flat line per request when it finishes (or the client leaves a stream):
// method, route, status, ms, requestId, userId (AGENTS.md). No headers, no bodies.
app.use((req, res, next) => {
  const t0 = Date.now();
  let logged = false;
  const line = () => {
    if (logged) return;
    logged = true;
    log.info(
      {
        method: req.method,
        route: req.route?.path ?? req.path,
        status: res.statusCode,
        ms: Date.now() - t0,
        requestId: res.locals.requestId,
        userId: req.header(USER_HEADER) ?? null
      },
      'request'
    );
  };
  res.on('finish', line);
  res.on('close', line);
  next();
});

// JSON everywhere except the multipart upload route, which is streamed through untouched.
app.use((req, res, next) =>
  req.path.endsWith('/documents') && req.method === 'POST'
    ? next()
    : express.json({ limit: '1mb' })(req, res, next)
);

// ---------------------------------------------------------------- open routes

app.get('/health', async (_req, res) => {
  let ai: { status: 'ok' | 'down' } & Record<string, unknown> = { status: 'down' };
  try {
    const upstream = await fetch(`${env.agentUrl}/health`, { signal: AbortSignal.timeout(3000) });
    const body = (await upstream.json()) as Record<string, unknown>;
    ai = { ...body, status: upstream.ok ? 'ok' : 'down' };
  } catch (err) {
    // Health tells the truth about a dead dependency. It never pretends.
    ai = { status: 'down', error: (err as Error).message };
  }

  const body: HealthResponse = {
    status: ai.status === 'ok' ? 'ok' : 'degraded',
    model: String(ai.model ?? 'unset'),
    searchProvider: (ai.searchProvider as HealthResponse['searchProvider']) ?? 'tavily',
    vectorStore: (ai.vectorStore as HealthResponse['vectorStore']) ?? 'atlas-vector-search',
    db: (ai.db as HealthResponse['db']) ?? 'down',
    ai
  };
  res.status(ai.status === 'ok' ? 200 : 503).json(body);
});

/** The Product Evaluation the eval skill wrote. Served as-is; 404 until a run produced it. */
app.get('/evals/report.json', (_req, res) => {
  if (!existsSync(env.reportPath)) {
    res.status(404).json({
      error: 'no report yet: run /fde-lumina-eval against the deployed gateway, then redeploy',
      status: 404,
      requestId: String(res.locals.requestId)
    });
    return;
  }
  res.type('application/json').sendFile(env.reportPath);
});

// ---------------------------------------------------------------- X-User-Id on everything else

const API = /^\/(threads|memory|spaces|stats|artifacts)(\/|$)/;
app.use((req, res, next) => {
  if (!API.test(req.path) || req.header(USER_HEADER)?.trim()) return next();
  res.status(401).json({ error: 'X-User-Id header is required', status: 401, requestId: String(res.locals.requestId) });
});

/** 400 with the contract's own message, or the parsed body (defaults applied) for the agent. */
function validated(schema: ZodTypeAny, req: express.Request, res: express.Response): unknown {
  const parsed = schema.safeParse(req.body ?? {});
  if (parsed.success) return parsed.data;
  res.status(400).json({
    error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    status: 400,
    requestId: String(res.locals.requestId)
  });
  return undefined;
}

/** 429 with when to come back. Only for the routes that spend money or do heavy work. */
const rateLimited: express.RequestHandler = (req, res, next) => {
  const retryAt = limiter.take(req.header(USER_HEADER)!.trim());
  if (!retryAt) return next();
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000))));
  res.status(429).json({
    error: `rate limit: ${env.rateLimitPerMinute} requests per minute`,
    status: 429,
    resetsAt: retryAt.toISOString(),
    requestId: String(res.locals.requestId)
  });
};

// ---------------------------------------------------------------- proxied routes

const relayJson = wrap((req, res) => proxyJson(req, res));

app.post(
  '/threads',
  wrap(async (req, res) => {
    const body = validated(CreateThreadBody, req, res);
    if (body !== undefined) await proxyJson(req, res, body);
  })
);
app.get('/threads', relayJson);
app.get('/threads/:threadId', relayJson);
app.post(
  '/threads/:threadId/ask',
  rateLimited,
  wrap(async (req, res) => {
    const body = validated(AskBody, req, res);
    if (body !== undefined) await proxyStream(req, res, body);
  })
);

app.get('/memory', relayJson);
app.delete('/memory/:memoryId', relayJson);

app.post(
  '/spaces',
  wrap(async (req, res) => {
    const body = validated(CreateSpaceBody, req, res);
    if (body !== undefined) await proxyJson(req, res, body);
  })
);
app.get('/spaces', relayJson);
app.get('/spaces/:spaceId/documents', relayJson);
app.post(
  '/spaces/:spaceId/documents',
  rateLimited,
  wrap(async (req, res) => {
    // Refuse an oversized upload before streaming 25 MB+ to the agent. The multipart
    // envelope adds a little, hence the margin; the agent enforces the exact limit.
    const declared = Number(req.header('content-length') ?? 0);
    if (declared > MAX_UPLOAD_BYTES + 64 * 1024) {
      res.status(413).json({
        error: `file too large: limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`,
        status: 413,
        requestId: String(res.locals.requestId)
      });
      return;
    }
    await proxyUpload(req, res);
  })
);

app.get('/stats', relayJson);

// ---------------------------------------------------------------- static UI

// In production the gateway can also serve the built UI, so / and /evals come from one origin.
if (existsSync(env.webDist)) {
  app.use(express.static(env.webDist));
  app.get(/^(?!\/(health|stats|threads|memory|spaces|artifacts|evals\/)).*/, (_req, res) => {
    res.sendFile(`${env.webDist}/index.html`);
  });
}

app.use((req, res) => {
  res.status(404).json({ error: `no route ${req.method} ${req.path}`, status: 404 });
});

// A thrown error is a 502 with a log line, never a 200 with a plausible body (rule A1).
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  log.error({ err, requestId: res.locals.requestId }, 'gateway error');
  if (res.headersSent) return res.end();
  res.status(502).json({ error: err.message, status: 502, requestId: String(res.locals.requestId) });
});

app.listen(env.port, () => {
  log.info(
    { port: env.port, agentUrl: env.agentUrl, cors: env.corsOrigins, rateLimitPerMinute: env.rateLimitPerMinute },
    'gateway up'
  );
});
