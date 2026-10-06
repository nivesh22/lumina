import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';

export interface Page {
  url: string;
  title: string;
  /** Readable text, one paragraph per line. */
  text: string;
}

const MAX_HTML_CHARS = 2_000_000;

/**
 * Fetch and read a page the same way the bench will re-fetch it to check a snippet: a
 * plain GET of the static HTML, no JS. A snippet taken from this text is one the bench
 * can find.
 */
export async function fetchPage(url: string, signal: AbortSignal, timeoutMs: number): Promise<Page> {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; lumina/0.1)',
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9'
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).hostname}`);
  const type = res.headers.get('content-type') ?? '';
  if (!/html|text\/plain/i.test(type)) throw new Error(`unsupported content-type ${type.split(';')[0] || 'unknown'}`);
  const raw = (await res.text()).slice(0, MAX_HTML_CHARS);

  if (/text\/plain/i.test(type)) return { url, title: url, text: tidy(raw) };

  const dom = new JSDOM(raw, { url, virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    // Readability flattens block elements into one string; mark paragraph ends first so
    // passages stay inside one element, which is how the bench's tag-stripped copy reads.
    for (const el of doc.querySelectorAll('p, li, h1, h2, h3, h4, td, pre, blockquote')) el.append('\n');
    const article = new Readability(doc).parse();
    const text = tidy(article?.textContent ?? '');
    if (text.length < 200) throw new Error('page had no readable text');
    return { url, title: article?.title?.trim() || doc.title.trim() || url, text };
  } finally {
    dom.window.close();
  }
}

const tidy = (s: string) =>
  s
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
