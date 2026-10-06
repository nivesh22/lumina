import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import pino from 'pino';
import { REQUEST_HEADER, USER_HEADER } from '@lumina/contract';
import { env } from './env.js';
import { sseHeaders, sseSend } from './sse.js';

export const SECRET_HEADER = 'x-gateway-secret';

const log = pino({ level: env.logLevel });
const JSON_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;

/** The headers the agent needs: who, which request, and proof it came from us. */
function upstreamHeaders(req: Request, res: Response, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { [REQUEST_HEADER]: String(res.locals.requestId), ...extra };
  const user = req.header(USER_HEADER);
  if (user) h[USER_HEADER] = user;
  if (env.gatewaySecret) h[SECRET_HEADER] = env.gatewaySecret;
  return h;
}

/** The agent is unreachable or died: always a 502, never a 2xx with a plausible body. */
function badGateway(res: Response, err: unknown): void {
  const error = `agent service unavailable: ${err instanceof Error ? err.message : String(err)}`;
  log.error({ requestId: res.locals.requestId, err: error }, 'upstream failed');
  if (!res.headersSent) res.status(502).json({ error, status: 502, requestId: String(res.locals.requestId) });
}

/** Copy the agent's status, content type and body. Its 4xx, 501 and 502 reach the client as-is. */
async function relay(upstream: globalThis.Response, res: Response): Promise<void> {
  res.status(upstream.status);
  const type = upstream.headers.get('content-type');
  if (type) res.type(type);
  res.send(Buffer.from(await upstream.arrayBuffer()));
}

/** A plain JSON route. `body` is the already-validated body, or undefined for GET/DELETE. */
export async function proxyJson(req: Request, res: Response, body?: unknown): Promise<void> {
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(env.agentUrl + req.originalUrl, {
      method: req.method,
      headers: upstreamHeaders(req, res, body === undefined ? {} : { 'content-type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
  } catch (err) {
    return badGateway(res, err);
  }
  await relay(upstream, res);
}

/** A multipart upload, streamed straight through: the gateway never buffers a 25 MB file. */
export async function proxyUpload(req: Request, res: Response): Promise<void> {
  const extra: Record<string, string> = {};
  for (const h of ['content-type', 'content-length']) {
    const v = req.header(h);
    if (v) extra[h] = v;
  }
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(env.agentUrl + req.originalUrl, {
      method: 'POST',
      headers: upstreamHeaders(req, res, extra),
      body: Readable.toWeb(req) as ReadableStream,
      // Required by Node's fetch to send a streamed body.
      duplex: 'half',
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    } as RequestInit);
  } catch (err) {
    return badGateway(res, err);
  }
  await relay(upstream, res);
}

/**
 * The answer stream. Bytes go to the client as they arrive from the agent, with no
 * re-framing and no buffering, so TTFT at the browser is TTFT at the agent. A client
 * that leaves cancels the agent request, so nobody pays for an answer nobody reads.
 */
export async function proxyStream(req: Request, res: Response, body: unknown): Promise<void> {
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(env.agentUrl + req.originalUrl, {
      method: 'POST',
      headers: upstreamHeaders(req, res, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      signal: abort.signal
    });
  } catch (err) {
    if (!abort.signal.aborted) badGateway(res, err);
    return;
  }

  // Not a stream (400, 404, 429, 501, 502 before the first event): relay it as JSON.
  const type = upstream.headers.get('content-type') ?? '';
  if (!upstream.ok || !type.includes('text/event-stream') || !upstream.body) return relay(upstream, res);

  sseHeaders(res);
  const reader = upstream.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch (err) {
    // The status line is already sent, so the failure has to travel as an event.
    if (!abort.signal.aborted) {
      const error = `agent stream broke: ${err instanceof Error ? err.message : String(err)}`;
      log.error({ requestId: res.locals.requestId, err: error }, 'stream failed');
      sseSend(res, 'error', { status: 502, error });
    }
  }
  if (!res.writableEnded) res.end();
}
