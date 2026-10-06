import { Lru } from './lru.js';
import { deadline } from './timeout.js';
import { parseInWorker } from './parsepool.js';
import { tidy } from './readable.js';

export interface Page {
  url: string;
  title: string;
  /** Readable text, one paragraph per line. */
  text: string;
}

const MAX_HTML_CHARS = 2_000_000;
const PAGE_TTL_MS = 30 * 60_000;
const FAILURE_TTL_MS = 10 * 60_000;

/**
 * Pages read in the last 30 minutes, and failures in the last 10, so a repeated question
 * does not wait on the network again, and a site that just refused us is not asked again
 * straight away. Pure cache: losing it costs only time.
 */
const pages = new Lru<Page | { error: string }>(300);

export async function fetchPageCached(
  url: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<{ page: Page; cached: boolean }> {
  const hit = pages.get(url);
  if (hit && 'error' in hit) throw new Error(`${hit.error} (remembered)`);
  if (hit) return { page: hit, cached: true };
  try {
    const page = await fetchPage(url, signal, timeoutMs);
    pages.set(url, page, Date.now() + PAGE_TTL_MS);
    return { page, cached: false };
  } catch (err) {
    // Remember a refusal (403, no readable text), not our own abort or a timeout.
    if (!signal.aborted && !(err instanceof Error && /abort|timeout/i.test(err.name + err.message))) {
      pages.set(url, { error: (err as Error).message }, Date.now() + FAILURE_TTL_MS);
    }
    throw err;
  }
}

/**
 * Fetch and read a page the same way the bench will re-fetch it to check a snippet: a
 * plain GET of the static HTML, no JS. A snippet taken from this text is one the bench
 * can find.
 */
export async function fetchPage(url: string, signal: AbortSignal, timeoutMs: number): Promise<Page> {
  // A timer-driven deadline that covers the headers AND the body (see timeout.ts for why
  // not AbortSignal.timeout); cleared once the body is in.
  const limit = deadline(signal, timeoutMs, `timed out after ${timeoutMs} ms`);
  let raw: string;
  let type: string;
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; lumina/0.1)',
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9'
      },
      signal: limit.signal
    });
    // A body we will not read is cancelled, not abandoned: an unread body keeps the socket
    // (and a big PDF's download) going.
    const refuse = async (reason: string): Promise<never> => {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(reason);
    };
    if (!res.ok) return await refuse(`${res.status} from ${new URL(url).hostname}`);
    type = res.headers.get('content-type') ?? '';
    if (!/html|text\/plain/i.test(type)) return await refuse(`unsupported content-type ${type.split(';')[0] || 'unknown'}`);
    raw = (await res.text()).slice(0, MAX_HTML_CHARS);
  } finally {
    limit.done();
  }

  if (/text\/plain/i.test(type)) return { url, title: url, text: tidy(raw) };

  // Parsing is 100–800 ms of CPU per page, so it happens on a worker thread (parsepool.ts).
  const { title, text } = await parseInWorker(raw, url);
  return { url, title, text };
}
