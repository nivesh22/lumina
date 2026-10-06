import { COLLECTIONS, SEARCH_INDEXES, type ChunkDoc, type DocumentDoc, type Locator } from '@lumina/contract';
import { env } from './env.js';
import { db } from './db.js';
import { embed } from './embed.js';

export interface DocHit {
  chunkId: string;
  docId: string;
  title: string;
  text: string;
  locator: Locator;
  /** Cosine similarity from the vector index, when the vector half found it. */
  vectorScore?: number;
  /** Reciprocal-rank-fusion score: what the hits are ordered by. */
  rrf: number;
}

export interface DocSearch {
  hits: DocHit[];
  /** The best vector similarity in the Space: what the auto router decides on. */
  topVectorScore: number;
  embedTokens: number;
}

type Row = { _id: string; docId: string; text: string; locator: Locator; score: number };

/** Chunks merged into one page's source, best-ranked first. */
const CHUNKS_PER_SOURCE = 2;

/**
 * Hybrid retrieval over one Space: dense ($vectorSearch) and lexical ($search, BM25), each
 * with the Space filter INSIDE the search stage — a later $match would rank another Space's
 * chunks first and then hide them, quietly losing recall — fused by reciprocal rank fusion.
 *
 * No re-rank step, deliberately (SPEC 5.4 allows a documented skip): a cross-encoder or LLM
 * re-rank adds 300 ms+ to every document answer against a 2.5 s first-token budget, and the
 * gold set's recall@5 is measured on the fused list. Revisit if recall@5 falls short.
 */
export async function searchDocuments(spaceId: string, query: string, signal: AbortSignal): Promise<DocSearch> {
  const chunks = (await db()).collection<ChunkDoc>(COLLECTIONS.chunks);
  const { vectors, tokens } = await embed([query], signal);
  const project = (meta: 'vectorSearchScore' | 'searchScore') => ({
    $project: { docId: 1, text: 1, locator: 1, score: { $meta: meta } }
  });

  const [dense, lexical] = await Promise.all([
    chunks
      .aggregate<Row>([
        {
          $vectorSearch: {
            index: SEARCH_INDEXES.chunksVector,
            path: 'embedding',
            queryVector: vectors[0],
            numCandidates: env.ragCandidates * 5,
            limit: env.ragCandidates,
            filter: { spaceId }
          }
        },
        project('vectorSearchScore')
      ])
      .toArray(),
    chunks
      .aggregate<Row>([
        {
          $search: {
            index: SEARCH_INDEXES.chunksText,
            compound: {
              must: [{ text: { query, path: 'text' } }],
              filter: [{ equals: { path: 'spaceId', value: spaceId } }]
            }
          }
        },
        { $limit: env.ragCandidates },
        project('searchScore')
      ])
      .toArray()
  ]);

  // RRF: each list contributes 1 / (k + rank); a chunk both halves agree on rises to the top.
  const fused = new Map<string, Omit<DocHit, 'title'>>();
  const add = (rows: Row[], dense: boolean) =>
    rows.forEach((r, rank) => {
      const hit = fused.get(r._id) ?? { chunkId: r._id, docId: r.docId, text: r.text, locator: r.locator, rrf: 0 };
      hit.rrf += 1 / (env.rrfK + rank + 1);
      if (dense) hit.vectorScore = r.score;
      fused.set(r._id, hit);
    });
  add(dense, true);
  add(lexical, false);

  // One source per page (or Markdown section): chunks that share a locator are merged, in
  // reading order, at the rank of their best chunk. A citation is to "p. 2", not to a chunk,
  // and two sources with the same locator are indistinguishable to anyone checking them:
  // the bench maps doc text by docId+locator, so a second chunk from one page overwrote the
  // first and its citation failed grounding. Merging also frees slots for other pages.
  const groups = new Map<string, Omit<DocHit, 'title'> & { parts: { ord: number; text: string }[] }>();
  for (const h of [...fused.values()].sort((a, b) => b.rrf - a.rrf)) {
    const key = `${h.docId}:${h.locator.page ?? ''}:${h.locator.heading ?? ''}:${h.locator.line ?? ''}`;
    const ord = Number(h.chunkId.split(':').pop());
    const g = groups.get(key);
    // At most the page's 2 best-ranked chunks: a whole page per source made the prompt ~3x
    // longer and pushed docs-mode first-token p95 from 1.4 s to 2.7 s.
    if (g) {
      if (g.parts.length < CHUNKS_PER_SOURCE) g.parts.push({ ord, text: h.text });
    }
    else if (groups.size < env.ragTopK) groups.set(key, { ...h, parts: [{ ord, text: h.text }] });
  }
  const top = [...groups.values()].map(({ parts, ...h }) => ({
    ...h,
    text: parts.sort((a, b) => a.ord - b.ord).map((p) => p.text).join('\n')
  }));
  const titles = new Map(
    (
      await (await db())
        .collection<DocumentDoc>(COLLECTIONS.documents)
        .find({ _id: { $in: [...new Set(top.map((h) => h.docId))] } }, { projection: { title: 1 } })
        .toArray()
    ).map((d) => [d._id, d.title])
  );
  return {
    hits: top.map((h) => ({ ...h, title: titles.get(h.docId) ?? h.docId })),
    topVectorScore: dense[0]?.score ?? 0,
    embedTokens: tokens
  };
}

/** How a document citation reads: "retrieval-basics.pdf, p. 3" or "notes.md, § Heading". */
export function citeLabel(h: Pick<DocHit, 'title' | 'locator'>): string {
  if (h.locator.page) return `${h.title}, p. ${h.locator.page}`;
  if (h.locator.heading) return `${h.title}, § ${h.locator.heading}`;
  return `${h.title}, line ${h.locator.line}`;
}
