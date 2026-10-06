import { COLLECTIONS, ListMemoryResponse, SEARCH_INDEXES, newId, type MemoryDoc } from '@lumina/contract';
import { db } from './db.js';
import { embed } from './embed.js';

/** SPEC 5.3: cap injected memory at ~10 documents / 1 000 tokens (~4 000 characters). */
const RECALL_LIMIT = 10;
const RECALL_CHARS = 4000;
/** The vector index lags a fresh write by a second or so; rows this new are read directly. */
const FRESH_MS = 2 * 60_000;

const memories = async () => (await db()).collection<MemoryDoc>(COLLECTIONS.memories);

export interface Recalled {
  memories: { id: string; text: string }[];
  embedTokens: number;
}

/**
 * The user's memories most relevant to this question. Deliberately no similarity cut-off:
 * a preference ("answer in British English") is never similar to the question it should
 * change ("capital of Portugal"), and a user has few memories, so top-10 is the cap.
 * A user with none costs one count and no embedding.
 */
export async function recall(userId: string, query: string, signal: AbortSignal): Promise<Recalled> {
  const col = await memories();
  if ((await col.countDocuments({ userId }, { limit: 1 })) === 0) return { memories: [], embedTokens: 0 };

  const { vectors, tokens } = await embed([query], signal);
  const [fresh, similar] = await Promise.all([
    col.find({ userId, createdAt: { $gt: new Date(Date.now() - FRESH_MS) } }, { projection: { text: 1 } }).toArray(),
    col
      .aggregate<{ _id: string; text: string }>([
        {
          $vectorSearch: {
            index: SEARCH_INDEXES.memoriesVector,
            path: 'embedding',
            queryVector: vectors[0],
            numCandidates: 100,
            limit: RECALL_LIMIT,
            // Inside $vectorSearch, not a later $match: one user never sees another's memory.
            filter: { userId }
          }
        },
        { $project: { text: 1 } }
      ])
      .toArray()
  ]);

  const out: Recalled['memories'] = [];
  let chars = 0;
  for (const m of [...fresh, ...similar]) {
    if (out.some((o) => o.id === m._id) || out.length >= RECALL_LIMIT || chars + m.text.length > RECALL_CHARS) continue;
    out.push({ id: m._id, text: m.text });
    chars += m.text.length;
  }
  return { memories: out, embedTokens: tokens };
}

/** Save one stable fact or preference. The same text twice is one memory. */
export async function save(
  userId: string,
  text: string,
  sourceThread: string,
  signal: AbortSignal
): Promise<{ id: string; duplicate: boolean; embedTokens: number }> {
  const clean = text.trim().replace(/\s+/g, ' ').slice(0, 500);
  if (!clean) throw new Error('save_memory needs non-empty text');
  const col = await memories();
  const existing = await col.findOne({ userId, text: clean }, { projection: { _id: 1 } });
  if (existing) return { id: existing._id, duplicate: true, embedTokens: 0 };

  const { vectors, tokens } = await embed([clean], signal);
  const id = newId('mem');
  await col.insertOne({ _id: id, userId, text: clean, embedding: vectors[0]!, sourceThread, createdAt: new Date() });
  return { id, duplicate: false, embedTokens: tokens };
}

/** Every memory the user has. Nothing is remembered that this list does not show. */
export async function list(userId: string): Promise<ListMemoryResponse> {
  const rows = await (await memories())
    .find({ userId }, { projection: { embedding: 0 } })
    .sort({ createdAt: -1 })
    .toArray();
  return ListMemoryResponse.parse({
    memories: rows.map((m) => ({
      id: m._id,
      text: m.text,
      ...(m.sourceThread ? { sourceThread: m.sourceThread } : {}),
      createdAt: new Date(m.createdAt).toISOString()
    }))
  });
}

export async function remove(userId: string, id: string): Promise<boolean> {
  return (await (await memories()).deleteOne({ _id: id, userId })).deletedCount === 1;
}
