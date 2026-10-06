import { randomUUID } from 'node:crypto';
import {
  COLLECTIONS,
  GetThreadResponse,
  ListThreadsResponse,
  type DoneEvent,
  type MessageDoc,
  type Source,
  type SubQuestion,
  type ThreadDoc
} from '@lumina/contract';
import { db } from './db.js';

const DEFAULT_TITLE = 'New thread';
/** How much of the conversation the model sees: two exchanges is enough to resolve "it". */
const HISTORY_MESSAGES = 4;
const HISTORY_CHARS = 600;

const threads = async () => (await db()).collection<ThreadDoc>(COLLECTIONS.threads);
const messages = async () => (await db()).collection<MessageDoc>(COLLECTIONS.messages);
const iso = (d: unknown) => new Date(d as string | Date).toISOString();

export async function createThread(userId: string, threadId: string, title?: string): Promise<void> {
  await (await threads()).insertOne({ _id: threadId, userId, title: title ?? DEFAULT_TITLE, createdAt: new Date() });
}

/** Only the owner's threads exist, as far as anyone else can tell. */
export async function findThread(userId: string, threadId: string): Promise<ThreadDoc | null> {
  return (await threads()).findOne({ _id: threadId, userId });
}

export async function listThreads(userId: string): Promise<ListThreadsResponse> {
  const rows = await (await threads()).find({ userId }).sort({ createdAt: -1 }).limit(100).toArray();
  return ListThreadsResponse.parse({
    threads: rows.map((t) => ({ threadId: t._id, title: t.title, createdAt: iso(t.createdAt) }))
  });
}

export async function getThread(thread: ThreadDoc): Promise<GetThreadResponse> {
  const rows = await (await messages()).find({ threadId: thread._id }).sort({ createdAt: 1 }).toArray();
  return GetThreadResponse.parse({
    threadId: thread._id,
    title: thread.title,
    messages: rows.map((m) => ({
      role: m.role,
      content: m.content,
      sources: m.sources,
      ...(m.answerId ? { answerId: m.answerId } : {}),
      ...(m.done ? { done: m.done } : {}),
      createdAt: iso(m.createdAt)
    }))
  });
}

/** The question, stored before answering so a failed answer still leaves the question on record. */
export async function saveQuestion(thread: ThreadDoc, query: string): Promise<void> {
  await (await messages()).insertOne({
    _id: randomUUID(),
    threadId: thread._id,
    userId: thread.userId,
    role: 'user',
    content: query,
    sources: [],
    createdAt: new Date()
  });
  // The first question names the thread.
  if (thread.title === DEFAULT_TITLE) {
    await (await threads()).updateOne(
      { _id: thread._id, title: DEFAULT_TITLE },
      { $set: { title: query.length > 80 ? `${query.slice(0, 77)}…` : query } }
    );
  }
}

/** The answer, with its sources and done event; a deep answer also keeps the plan it ran (SPEC 5.3). */
export async function saveAnswer(
  thread: ThreadDoc,
  text: string,
  sources: Source[],
  done: DoneEvent,
  subQuestions?: SubQuestion[]
): Promise<void> {
  await (await messages()).insertOne({
    _id: randomUUID(),
    threadId: thread._id,
    userId: thread.userId,
    role: 'assistant',
    content: text,
    answerId: done.answerId,
    sources,
    done,
    ...(subQuestions?.length ? { subQuestions } : {}),
    createdAt: new Date()
  });
}

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The last two exchanges before the current question, for the model's context. Old [n]
 * markers are stripped: they pointed at that answer's sources, not this one's, and a model
 * that copies them would cite something it never retrieved in this request.
 */
export async function recentHistory(threadId: string): Promise<Turn[]> {
  // Read before the current question is saved, so every row here is earlier conversation.
  const rows = await (await messages())
    .find({ threadId })
    .sort({ createdAt: -1 })
    .limit(HISTORY_MESSAGES)
    .toArray();
  return rows
    .reverse()
    .map((m) => ({
      role: m.role,
      content: m.content.replace(/\[\d{1,3}\]/g, '').slice(0, HISTORY_CHARS)
    }));
}

const FOLLOW_UP_START = /^(and|also|what about|how about|same for|then|but)\b/i;
const LEANS_BACK = /\b(it|its|they|them|their|that|those|this|these|he|she|his|her|there)\b/i;

/**
 * What to search for. A short question that leans on the previous one ("What about its
 * population?") searches with the previous question as context; anything that reads as a
 * standalone question is searched as asked. No model call, so it costs no time.
 */
export function searchQueryFor(query: string, history: Turn[]): { query: string; followUp: boolean } {
  const previous = [...history].reverse().find((t) => t.role === 'user')?.content;
  if (!previous) return { query, followUp: false };
  const words = query.trim().split(/\s+/).length;
  const followUp = FOLLOW_UP_START.test(query.trim()) || (words <= 7 && LEANS_BACK.test(query));
  return followUp ? { query: `${previous} ${query}`, followUp } : { query, followUp };
}
