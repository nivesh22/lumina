import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';

/**
 * HTML → readable text, one paragraph per line. Pure CPU, and 100–800 ms of it on a real
 * page, so it runs in parse-worker.ts and never on the thread that streams answers.
 */
export function extractReadable(html: string, url: string): { title: string; text: string } {
  const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    // Readability flattens block elements into one string; mark paragraph ends first so
    // passages stay inside one element, which is how the bench's tag-stripped copy reads.
    for (const el of doc.querySelectorAll('p, li, h1, h2, h3, h4, td, pre, blockquote')) el.append('\n');
    const article = new Readability(doc).parse();
    const text = tidy(article?.textContent ?? '');
    if (text.length < 200) throw new Error('page had no readable text');
    return { title: article?.title?.trim() || doc.title.trim() || url, text };
  } finally {
    dom.window.close();
  }
}

/** Spaces, tabs and non-breaking spaces collapse; blank lines go. */
const SPACES = new RegExp(`[ \\t${String.fromCharCode(160)}]+`, 'g');

export const tidy = (s: string) =>
  s
    .replace(SPACES, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
