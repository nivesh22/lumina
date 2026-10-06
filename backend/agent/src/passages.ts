/**
 * Picking what to show the model and what to quote as a source's snippet. Both come
 * verbatim from the fetched text, so a snippet is always a run of words the page contains.
 */

const STOPWORDS = new Set(
  'the and for are but not you all any can had her was one our out has have what when where which who why how with this that from they will would there their about into than then them these those does did its also just more most some such only over very is in of to a an on at by or be as it do if so no we'.split(
    ' '
  )
);

const MIN_WORDS = 12;
const WINDOW = 80;

export function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !STOPWORDS.has(t)))];
}

/** Paragraphs long enough to quote; long ones cut into overlapping windows. */
export function passages(text: string): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length < MIN_WORDS) continue;
    if (words.length <= WINDOW) out.push(words.join(' '));
    else for (let i = 0; i < words.length; i += WINDOW - 20) out.push(words.slice(i, i + WINDOW).join(' '));
  }
  if (out.length) return out;
  // Nothing paragraph-shaped: fall back to windows over the whole text.
  const words = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i += WINDOW) out.push(words.slice(i, i + WINDOW).join(' '));
  return out;
}

function score(passage: string, terms: string[]): number {
  const p = passage.toLowerCase();
  return terms.reduce((n, t) => n + (p.includes(t) ? 1 : 0), 0);
}

/** The most query-relevant passages, in page order, up to `maxChars`. What the model reads. */
export function excerpt(text: string, query: string, maxChars = 3000): string {
  const terms = queryTerms(query);
  const ps = passages(text).map((p, i) => ({ p, i, s: score(p, terms) }));
  const picked: typeof ps = [];
  let used = 0;
  for (const c of [...ps].sort((a, b) => b.s - a.s || a.i - b.i)) {
    if (used + c.p.length > maxChars) continue;
    picked.push(c);
    used += c.p.length;
  }
  return picked
    .sort((a, b) => a.i - b.i)
    .map((c) => c.p)
    .join('\n');
}

/** The single best passage, trimmed to ~50 words. What the source chip quotes. */
export function bestSnippet(text: string, query: string): string {
  const terms = queryTerms(query);
  let best = '';
  let bestScore = -1;
  for (const p of passages(text)) {
    const s = score(p, terms);
    if (s > bestScore) [best, bestScore] = [p, s];
  }
  return best.split(' ').slice(0, 50).join(' ');
}
