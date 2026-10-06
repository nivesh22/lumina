import type { Response } from 'express';
import type OpenAI from 'openai';
import pino from 'pino';
import {
  DoneEvent,
  PlanEvent,
  SourcesEvent,
  TraceEvent,
  newId,
  type AskMode,
  type RunLog,
  type Source,
  type SubQuestion,
  type Terminated,
  type ToolName
} from '@lumina/contract';
import { env } from './env.js';
import { llm, llmCostUsd } from './llm.js';
import { cachedSearch } from './cache.js';
import { fetchPageCached, type Page } from './page.js';
import { bestSnippet, excerpt } from './passages.js';
import { searchDocuments, citeLabel, type DocHit } from './rag.js';
import { recall } from './memory.js';
import { embeddingCostUsd } from './embed.js';
import { writeRunLog } from './runlog.js';
import { recordRequest } from './stats.js';
import { CitationFilter, errorText, round6 } from './citations.js';
import { linked, withTimeout } from './timeout.js';
import type { Turn } from './threads.js';
import type { QuickResult } from './quick.js';

const log = pino({ level: env.logLevel });

/**
 * Pages read per sub-question, before the tool-call budget trims it. About half of all page
 * fetches fail (403s, unreadable pages), so each sub-question tries 4 to keep ~2.
 */
const PAGES_PER_SUB = 4;
const FETCH_TIMEOUT_MS = 4000;
/** Stop waiting for one sub-question's pages after this; the rest are abandoned, honestly. */
const SUB_READ_BUDGET_MS = 6000;
/** The whole research phase: what is not in by now is abandoned, so the answer lands well inside p95 90 s. */
const RESEARCH_BUDGET_MS = 45_000;
const SYNTHESIS_MAX_TOKENS = 1600;

export interface DeepAsk {
  requestId: string;
  userId: string;
  threadId: string;
  query: string;
  history: Turn[];
  startedAt: number;
  mode: AskMode;
  spaceId?: string;
}

export interface DeepResult extends QuickResult {
  subQuestions: SubQuestion[];
}

class WallClockCap extends Error {}

/** What one sub-question turned up, before the merge. */
interface Finding {
  sub: number;
  pages: (Page & { snippet: string })[];
  docs: DocHit[];
}

/**
 * The deep gear (Perplexity's Pro Search). The decomposition is the feature, so it is
 * visible: plan_research runs first and its `plan` event goes out before anything is
 * retrieved. Then every sub-question is researched in parallel, and every step and source
 * says which sub-question it served. Sources merge into one numbering, deduplicated by
 * URL or document + locator, and the answer is written per sub-question.
 *
 * Deep must read MORE, not write longer: each sub-question reads pages no other
 * sub-question has read, so the merged list grows with the plan.
 *
 * The caller has already reserved one deep search from the user's daily allowance; if
 * this throws before the plan is out, nothing was spent and the caller gives it back.
 */
export async function runDeep(ask: DeepAsk, res: Response): Promise<DeepResult | null> {
  const started = ask.startedAt;
  const abort = new AbortController();
  const wallClock = setTimeout(() => abort.abort(new WallClockCap('wall-clock cap')), env.maxWallClockSecDeep * 1000);

  const toolCalls: RunLog['toolCalls'] = [];
  const seenUrls = new Set<string>();
  let step = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let embedTokens = 0;
  let liveSearches = 0;
  let searches = 0;
  let searchHits = 0;
  let ttftMs: number | null = null;
  let terminated: Terminated = 'done';
  let clientGone = false;
  let answer = '';
  let sources: Source[] | null = null;
  let plan: SubQuestion[] = [];
  let finished: DoneEvent | null = null;

  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      abort.abort(new Error('client disconnected'));
    }
  });
  const send = (event: string, data: unknown) => {
    if (!clientGone) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const budgetLeft = () => env.maxToolCallsDeep - step;

  /** One tool call: a trace step (tagged with its sub-question) and a run-log entry, whether it worked or not. */
  async function tool<T>(name: ToolName, input: Record<string, unknown>, reason: string, sub: number | undefined, fn: () => Promise<T>) {
    const t0 = Date.now();
    const n = ++step;
    // Recorded at the start, so a step still running when the answer finishes (a page the
    // read stage abandoned) is in the run log as what it is, not a hole.
    toolCalls[n - 1] = { name, ok: false, error: 'still running when the answer finished' };
    try {
      const value = await fn();
      const ms = Date.now() - t0;
      toolCalls[n - 1] = { name, ok: true, ms };
      const trace = TraceEvent.parse({ step: n, tool: name, input, ok: true, ms, reason, ...(sub ? { subQuestion: sub } : {}) });
      return { ok: true as const, value, trace };
    } catch (err) {
      const ms = Date.now() - t0;
      const error = errorText(err);
      toolCalls[n - 1] = { name, ok: false, error, ms };
      const trace = TraceEvent.parse({ step: n, tool: name, input, ok: false, ms, reason, error, ...(sub ? { subQuestion: sub } : {}) });
      return { ok: false as const, error, trace };
    }
  }

  /** Research one sub-question: its own search, then pages nobody else has read yet. */
  async function research(sq: SubQuestion, pagesBudget: number, giveUp: AbortSignal): Promise<Finding> {
    const finding: Finding = { sub: sq.i, pages: [], docs: [] };
    const signal = linked(abort.signal, giveUp);
    const wantWeb = ask.mode !== 'docs';
    const wantDocs = ask.spaceId !== undefined && ask.mode !== 'web';

    const docsJob = wantDocs
      ? tool('search_documents', { query: sq.question, spaceId: ask.spaceId }, `sub-question ${sq.i}: check the Space`, sq.i, async () => {
          const r = await withTimeout(searchDocuments(ask.spaceId!, sq.question, signal), 15_000, 'document search timed out after 15 s');
          embedTokens += r.embedTokens;
          return r;
        }).then((r) => {
          send('trace', r.trace);
          // In auto mode only a close match counts, the same rule as the quick router.
          if (r.ok && (ask.mode === 'docs' || r.value.topVectorScore >= env.autoDocsScore)) finding.docs = r.value.hits;
        })
      : Promise.resolve();

    const webJob = wantWeb
      ? (async () => {
          searches++;
          const s = await tool('web_search', { query: sq.question }, `sub-question ${sq.i}: ${sq.reason ?? 'search for it'}`, sq.i, () =>
            cachedSearch(sq.question, signal)
          );
          if (s.ok) {
            if (s.value.cached) {
              searchHits++;
              s.trace.reason = `${s.trace.reason} · cache hit (${s.value.cached})`;
            } else liveSearches++;
          }
          send('trace', s.trace);
          if (!s.ok) return;
          // Pages this sub-question will read: its own top results that no other sub-question has claimed.
          const urls: string[] = [];
          for (const r of s.value.results) {
            if (urls.length >= Math.min(pagesBudget, budgetLeft())) break;
            if (seenUrls.has(r.url) || /\.pdf($|\?)/i.test(r.url)) continue;
            seenUrls.add(r.url);
            urls.push(r.url);
          }
          const stopWaiting = new AbortController();
          const timer = setTimeout(() => stopWaiting.abort(new Error(`abandoned: still loading after ${SUB_READ_BUDGET_MS} ms`)), SUB_READ_BUDGET_MS);
          const reads = await Promise.all(
            urls.map(async (url) => {
              const r = await tool('fetch_page', { url }, `sub-question ${sq.i}: read this result`, sq.i, () =>
                withTimeout(
                  fetchPageCached(url, linked(signal, stopWaiting.signal), FETCH_TIMEOUT_MS),
                  FETCH_TIMEOUT_MS + 1000,
                  `timed out after ${FETCH_TIMEOUT_MS} ms`
                )
              );
              if (r.ok && r.value.cached) r.trace.reason = `${r.trace.reason} · page cache hit`;
              send('trace', r.trace);
              return r.ok ? { ...r.value.page, snippet: bestSnippet(r.value.page.text, sq.question) } : null;
            })
          );
          clearTimeout(timer);
          finding.pages = reads.filter((p): p is NonNullable<typeof p> => p !== null);
        })()
      : Promise.resolve();

    await Promise.all([docsJob, webJob]);
    return finding;
  }

  let planned = false;
  try {
    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.flushHeaders();

    // 1. Plan, before any retrieval. Memory is recalled alongside; it is not retrieval.
    const recalling = tool('recall_memory', { query: ask.query }, 'apply what this user asked to be remembered', undefined, async () => {
      const r = await recall(ask.userId, ask.query, abort.signal);
      embedTokens += r.embedTokens;
      return r.memories;
    });
    const planning = tool('plan_research', { query: ask.query }, 'deep search: decide what to find out before looking', undefined, () =>
      planResearch(ask.query, ask.history, abort.signal, (i, o) => {
        tokensIn += i;
        tokensOut += o;
      })
    );
    const planned1 = await planning;
    if (!planned1.ok) throw new Error(`planning failed: ${planned1.error}`);
    plan = planned1.value.subQuestions;
    send('trace', planned1.trace);
    send('plan', PlanEvent.parse({ subQuestions: plan, reason: planned1.value.reason }));
    planned = true;
    const recalled = await recalling;
    send('trace', recalled.trace);
    const remembered = recalled.ok ? recalled.value.map((m) => m.text) : [];

    // 2. Research every sub-question at once, inside the tool-call and time budgets.
    // Budget: what is left after planning and recall, minus each sub-question's own searches.
    const searchesPerSub = (ask.mode !== 'docs' ? 1 : 0) + (ask.spaceId !== undefined && ask.mode !== 'web' ? 1 : 0);
    const pagesPerSub = Math.max(
      1,
      Math.min(PAGES_PER_SUB, Math.floor((budgetLeft() - plan.length * searchesPerSub) / plan.length))
    );
    const giveUp = new AbortController();
    const researchTimer = setTimeout(() => giveUp.abort(new Error('abandoned: the research budget ran out')), RESEARCH_BUDGET_MS);
    const findings = await Promise.all(plan.map((sq) => research(sq, pagesPerSub, giveUp.signal)));
    clearTimeout(researchTimer);

    // 3. Merge into one numbering, deduplicated, each source tagged with the sub-question that found it.
    const merged: Source[] = [];
    const material: { n: number; sub: number; label: string; text: string }[] = [];
    const seen = new Set<string>();
    for (const f of findings) {
      for (const h of f.docs) {
        const key = `${h.docId}:${h.locator.page ?? h.locator.heading ?? h.locator.line ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const n = merged.length + 1;
        merged.push({ n, kind: 'doc', title: h.title, snippet: h.text, docId: h.docId, locator: h.locator, subQuestion: f.sub });
        material.push({ n, sub: f.sub, label: `${citeLabel(h)} (from the user's documents)`, text: h.text });
      }
      for (const p of f.pages) {
        if (seen.has(p.url)) continue;
        seen.add(p.url);
        const n = merged.length + 1;
        merged.push({ n, kind: 'web', title: p.title, url: p.url, snippet: p.snippet || p.text.slice(0, 300), subQuestion: f.sub });
        const sq = plan.find((s) => s.i === f.sub)!;
        material.push({ n, sub: f.sub, label: `${p.title} — ${p.url}`, text: excerpt(p.text, sq.question, 2000) });
      }
    }

    // 4. Write it up, per sub-question. Sources go out before the first token.
    sources = SourcesEvent.parse(merged);
    send('sources', sources);
    const filter = new CitationFilter((n) => n >= 1 && n <= merged.length);
    const emit = (text: string) => {
      if (!text) return;
      ttftMs ??= Date.now() - started;
      answer += text;
      send('token', { text });
    };
    const stream = await llm().chat.completions.create(
      {
        model: env.llmModel,
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0.2,
        max_tokens: SYNTHESIS_MAX_TOKENS,
        messages: [
          { role: 'system', content: synthesisPrompt(plan, remembered) },
          ...ask.history.map((t): OpenAI.Chat.ChatCompletionMessageParam => ({ role: t.role, content: t.content })),
          { role: 'user', content: synthesisInput(ask.query, plan, material) }
        ]
      },
      { signal: abort.signal }
    );
    for await (const chunk of stream) {
      if (chunk.usage) {
        tokensIn += chunk.usage.prompt_tokens;
        tokensOut += chunk.usage.completion_tokens;
      }
      const text = chunk.choices[0]?.delta?.content;
      if (text) emit(filter.push(text));
    }
    emit(filter.flush());
    if (!answer) emit('I could not write an answer from what was found.');
  } catch (err) {
    terminated = abort.signal.reason instanceof WallClockCap ? 'cap' : 'error';
    const error = clientGone ? 'client disconnected' : terminated === 'cap' ? 'wall-clock cap reached' : errorText(err);
    log.error({ requestId: ask.requestId, err: error, planned }, 'deep run ended early');
    if (terminated === 'error') send('error', { status: 502, error });
    else if (!sources) {
      sources = [];
      send('sources', sources);
      send('token', { text: 'I ran out of time before writing an answer.' });
    }
    if (!planned && terminated === 'error') {
      clearTimeout(wallClock);
      await finish();
      // Nothing was spent beyond a failed plan: tell the caller so the slot goes back.
      throw Object.assign(new Error(error), { beforePlan: true });
    }
  } finally {
    clearTimeout(wallClock);
  }

  await finish();
  return finished && sources ? { text: answer, sources, done: finished, subQuestions: plan } : null;

  async function finish() {
    const latencyMs = Date.now() - started;
    const searchCached = searches > 0 && searchHits === searches;
    const costUsd = round6(
      llmCostUsd(tokensIn, tokensOut) + liveSearches * env.searchUsdPerCall + embeddingCostUsd(embedTokens)
    );
    if (terminated !== 'error' && !finished) {
      finished = DoneEvent.parse({
        answerId: newId('ans'),
        latencyMs,
        ttftMs: ttftMs ?? latencyMs,
        model: env.llmModel,
        tokens: { in: tokensIn, out: tokensOut },
        costUsd,
        searchCached,
        terminated,
        depth: 'deep',
        subQuestions: plan.length
      });
      send('done', finished);
    }
    log.info(
      { requestId: ask.requestId, depth: 'deep', subQuestions: plan.length, sources: sources?.length ?? 0, toolCalls: toolCalls.length, terminated, tokens: tokensIn + tokensOut, costUsd, ttftMs, latencyMs },
      'answer'
    );
    await Promise.all([
      writeRunLog(
        { tokens: tokensIn + tokensOut, wallClockSec: latencyMs / 1000, costUsd, terminated, depth: 'deep', toolCalls: toolCalls.filter(Boolean) },
        { requestId: ask.requestId, userId: ask.userId, threadId: ask.threadId, query: ask.query }
      ),
      recordRequest({
        requestId: ask.requestId,
        userId: ask.userId,
        route: '/threads/:threadId/ask',
        status: terminated === 'error' ? 502 : 200,
        ms: latencyMs,
        tokensIn,
        tokensOut,
        costUsd,
        toolCalls: toolCalls.length,
        terminated,
        depth: 'deep',
        ...(ttftMs !== null ? { ttftMs } : {}),
        searchCached
      })
    ]);
    if (!res.writableEnded) res.end();
  }
}

/**
 * plan_research: the decomposition. Sub-questions must be distinct facets that each need
 * their own search, or the fan-out re-reads the same pages and deep is only slower.
 */
async function planResearch(
  query: string,
  history: Turn[],
  signal: AbortSignal,
  usage: (tokensIn: number, tokensOut: number) => void
): Promise<{ subQuestions: SubQuestion[]; reason?: string }> {
  const min = env.deepSubQuestionsMin;
  const max = env.deepSubQuestionsMax;
  const res = await llm().chat.completions.create(
    {
      model: env.llmModel,
      temperature: 0.3,
      // The plan is deep search's first paint (p95 ≤ 4 s), and output tokens are most of its time.
      max_tokens: 400,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            'You plan research for a search engine. Break the user\'s question into the separate things that must be found out to answer it well.',
            `Return ${min} to ${Math.min(max, 5)} sub-questions, usually 4: enough to cover the question, few enough that each gets read properly. Each one must:`,
            '- cover a different facet (cost, mechanism, failure modes, alternatives, evidence, recent changes…), not rephrase another;',
            '- be answerable by one web search, written as a full standalone search query with the key nouns spelled out (no "it", "this");',
            '- come with a reason of at most 12 words saying what it adds to the final answer.',
            'Keep everything short: the plan is shown to the user while the research runs, and they are waiting for it.',
            'Respond with JSON only: {"reason": "<one line on how you split it>", "subQuestions": [{"question": "...", "reason": "..."}]}'
          ].join('\n')
        },
        ...history.map((t): OpenAI.Chat.ChatCompletionMessageParam => ({ role: t.role, content: t.content })),
        { role: 'user', content: query }
      ]
    },
    { signal }
  );
  usage(res.usage?.prompt_tokens ?? 0, res.usage?.completion_tokens ?? 0);
  const raw = JSON.parse(res.choices[0]?.message?.content ?? '{}') as {
    reason?: string;
    subQuestions?: { question?: string; reason?: string }[];
  };
  const seen = new Set<string>();
  const subs = (raw.subQuestions ?? [])
    .map((s) => ({ question: String(s.question ?? '').trim(), reason: String(s.reason ?? '').trim() }))
    .filter((s) => s.question && !seen.has(s.question.toLowerCase()) && seen.add(s.question.toLowerCase()))
    .slice(0, max)
    .map((s, idx) => ({ i: idx + 1, question: s.question, ...(s.reason ? { reason: s.reason } : {}) }));
  if (subs.length < min) throw new Error(`the plan had ${subs.length} sub-question(s); at least ${min} are required`);
  return { subQuestions: subs, ...(raw.reason ? { reason: String(raw.reason) } : {}) };
}

function synthesisPrompt(plan: SubQuestion[], memories: string[]): string {
  return [
    'You are LUMINA, writing the answer to a deep search. Use ONLY the numbered sources given; each is labelled with the sub-question that found it.',
    'Cite every factual claim with its source number in square brackets right after the claim, like [3] or [2][7]. Never cite a number that is not listed.',
    'Structure, in Markdown:',
    '1. "## Answer": the direct answer in 2–4 sentences.',
    ...plan.map((s) => `${s.i + 1}. "## ${s.question}": what the sources say about this sub-question.`),
    `${plan.length + 2}. "## What is still unknown": the specific gaps or disagreements in the sources, not boilerplate. If the sources settle everything, say so in one line.`,
    'Draw on as many different sources as genuinely support each point; do not pad. If a sub-question found nothing useful, say so in its section.',
    ...(memories.length ? ['', 'What this user asked you to remember. Follow these preferences:', ...memories.map((m) => `- ${m}`)] : []),
    '',
    `Today is ${new Date().toISOString().slice(0, 10)}.`
  ].join('\n');
}

function synthesisInput(query: string, plan: SubQuestion[], material: { n: number; sub: number; label: string; text: string }[]): string {
  const bySub = plan.map((s) => {
    const items = material.filter((m) => m.sub === s.i);
    return `### Sub-question ${s.i}: ${s.question}\n` + (items.length ? items.map((m) => `[${m.n}] ${m.label}\n${m.text}`).join('\n\n') : '(nothing found)');
  });
  return `Question: ${query}\n\nSources, grouped by the sub-question that found them:\n\n${bySub.join('\n\n')}`;
}
