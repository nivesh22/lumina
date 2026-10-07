import type { Response } from 'express';
import type OpenAI from 'openai';
import pino from 'pino';
import {
  DoneEvent,
  SourcesEvent,
  TraceEvent,
  newId,
  type AskMode,
  type RunLog,
  type Source,
  type Terminated,
  type ToolName
} from '@lumina/contract';
import { env } from './env.js';
import { hedgedStream, llmCostUsd } from './llm.js';
import { type SearchResult } from './search.js';
import { cachedSearch } from './cache.js';
import { fetchPageCached, type Page } from './page.js';
import { bestSnippet, excerpt } from './passages.js';
import { writeRunLog } from './runlog.js';
import { recordRequest } from './stats.js';
import { CitationFilter, errorText, round6 } from './citations.js';
import { linked, withTimeout } from './timeout.js';
import { searchQueryFor, type Turn } from './threads.js';
import { recall, save } from './memory.js';
import { citeLabel, searchDocuments, type DocHit } from './rag.js';
import { embeddingCostUsd } from './embed.js';

const log = pino({ level: env.logLevel });

// Read 4 at once and replace each failure straight away (about a quarter of pages refuse or
// time out); the tool-call cap (8, of which search + memory take 2) bounds the replacements.
const FETCH_FIRST = 4;
// A page slower than this rarely makes it into an answer: the read stage has moved on.
const FETCH_TIMEOUT_MS = 2500;
const READ_HARD_STOP_MS = FETCH_TIMEOUT_MS + 500;
// No page at all after this long: answer from the search snippets instead (see readPages).
const READ_SNIPPET_FALLBACK_MS = 1500;
const SNIPPET_SOURCES = 3;
// If the model has not started streaming by now, send an identical second request (llm.ts).
// Its first chunk is usually ~0.5 s; spikes of 2 s+ alone could fail the first-token SLA.
const LLM_HEDGE_MS = 1200;
// When to stop waiting for pages and start answering (TTFT budget 2.5 s, search ~0.8 s):
// 3 pages in, or 2 pages after 600 ms, or 1 page after 1.4 s. With none, wait for the timeout.
const READY_ENOUGH = 3;
const READY_SOME = 2;
const READY_SOME_MS = 600;
const READY_ONE_MS = 1400;

export interface QuickAsk {
  requestId: string;
  userId: string;
  threadId: string;
  query: string;
  /** The last exchanges in this thread, oldest first, citations stripped. */
  history: Turn[];
  /** When the request arrived (ms epoch): the zero for ttftMs and latencyMs. */
  startedAt: number;
  /** Where to look: the web, the Space's documents, or the router's choice. */
  mode: AskMode;
  /** The Space to search, already checked to belong to this user. */
  spaceId?: string;
}

/** What a finished answer leaves behind, for the thread. Null when the run failed. */
export interface QuickResult {
  text: string;
  sources: Source[];
  done: DoneEvent;
}

type ReadPage = Page & { snippet: string };

/** Put into the abort signal when the wall-clock cap fires, so it reads as "cap", not "error". */
class WallClockCap extends Error {}

/**
 * The quick gear. One web_search and a parallel read of the top pages happen up front,
 * because every quick answer needs them and a model round trip to decide that costs
 * ~1 s of the 2.5 s TTFT budget. After that the model is in the loop: it either answers
 * from the numbered pages or calls web_search / fetch_page for more, until it answers or
 * a cap stops it. plan_research is not in its toolbelt, so it cannot escalate itself.
 */
export async function runQuick(ask: QuickAsk, res: Response): Promise<QuickResult | null> {
  const started = ask.startedAt;
  const abort = new AbortController();
  const wallClock = setTimeout(() => abort.abort(new WallClockCap('wall-clock cap')), env.maxWallClockSec * 1000);

  const toolCalls: RunLog['toolCalls'] = [];
  const results: SearchResult[] = [];
  const pages: ReadPage[] = [];
  let docs: DocHit[] = [];
  const seenUrls = new Set<string>();
  let sources: Source[] | null = null;
  let step = 0;
  let searches = 0;
  let searchHits = 0;
  let liveSearches = 0;
  let embedTokens = 0;
  let hedges = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let ttftMs: number | null = null;
  let answer = '';
  let finished: DoneEvent | null = null;
  // Where the first-token time goes, for the answer log line.
  const timing = { searchMs: 0, readMs: 0, llmFirstTokenMs: 0 };
  let terminated: Terminated = 'done';
  let capped = false;
  let streaming = false;
  let clientGone = false;

  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      abort.abort(new Error('client disconnected'));
    }
  });

  const send = (event: string, data: unknown) => {
    if (!clientGone) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const startStream = () => {
    streaming = true;
    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.flushHeaders();
  };
  const atCap = () => toolCalls.length >= env.maxToolCalls || abort.signal.aborted;

  /** Sources are fixed the moment the first token is about to go out, and never change after. */
  const ensureSources = () => {
    if (sources) return;
    // Document chunks first, in fused-rank order (the bench scores recall@5 on that order),
    // then web pages. The model saw the same numbering.
    sources = SourcesEvent.parse([
      ...docs.map((h, i) => toDocSource(h, i + 1)),
      ...pages.map((p, i) => toSource(p, docs.length + i + 1))
    ]);
    send('sources', sources);
  };
  const filter = new CitationFilter((n) => sources !== null && n >= 1 && n <= sources.length);
  const emit = (text: string) => {
    if (!text) return;
    ttftMs ??= Date.now() - started;
    answer += text;
    send('token', { text });
  };

  /** Run one tool, and make it a trace step and a run-log entry whether it worked or not. */
  async function tool<T>(name: ToolName, input: Record<string, unknown>, reason: string, fn: () => Promise<T>) {
    const t0 = Date.now();
    const n = ++step;
    // Recorded at the start, so a step still running when the answer finishes (a page the
    // read stage abandoned) is in the run log as what it is, not a hole.
    toolCalls[n - 1] = { name, ok: false, error: 'still running when the answer finished' };
    try {
      const value = await fn();
      const ms = Date.now() - t0;
      toolCalls[n - 1] = { name, ok: true, ms };
      return { ok: true as const, value, trace: TraceEvent.parse({ step: n, tool: name, input, ok: true, ms, reason }) };
    } catch (err) {
      const ms = Date.now() - t0;
      const error = errorText(err);
      toolCalls[n - 1] = { name, ok: false, error, ms };
      return { ok: false as const, error, trace: TraceEvent.parse({ step: n, tool: name, input, ok: false, ms, reason, error }) };
    }
  }

  async function search(query: string, reason: string) {
    searches++;
    const r = await tool('web_search', { query }, reason, () => cachedSearch(query, abort.signal));
    if (!r.ok) return r;
    // Say in the trace where the results came from, and why the cache was skipped if it was.
    if (r.value.cached) {
      searchHits++;
      r.trace.reason = `${reason} · cache hit (${r.value.cached})`;
    } else {
      liveSearches++;
      if (r.value.bypass) r.trace.reason = `${reason} · cache skipped: ${r.value.bypass}`;
    }
    for (const x of r.value.results) if (!results.some((y) => y.url === x.url)) results.push(x);
    return { ...r, value: r.value.results };
  }

  async function read(url: string, reason: string, giveUp?: AbortSignal): Promise<ReadPage | null> {
    seenUrls.add(url);
    const signal = giveUp ? linked(abort.signal, giveUp) : abort.signal;
    // withTimeout guarantees this settles even if the fetch ignores its abort (see timeout.ts).
    const r = await tool('fetch_page', { url }, reason, () =>
      withTimeout(fetchPageCached(url, signal, FETCH_TIMEOUT_MS), FETCH_TIMEOUT_MS + 1000, `timed out after ${FETCH_TIMEOUT_MS} ms`)
    );
    if (r.ok && r.value.cached) r.trace.reason = `${reason} · page cache hit`;
    // A read abandoned by the read stage can land after the sources went out; its step is in
    // the run log, but a trace event after the answer started would break the stream order.
    if (!sources) send('trace', r.trace);
    return r.ok ? { ...r.value.page, snippet: bestSnippet(r.value.page.text, ask.query) } : null;
  }

  /**
   * Read the top results, FETCH_FIRST at a time, and REPLACE each failure at once with the
   * next unread result, within the tool-call budget. (A second batch started only after the
   * first had given up cost the slowest deployed answers 3-4 s more.) Numbering follows
   * search rank, not finish order. The answer does not wait for the slowest page: once
   * enough are in (READY_*), or at the hard stop, the rest are abandoned as failed steps.
   */
  async function readPages(reason: string) {
    const candidates = results.map((r) => r.url).filter((u) => !seenUrls.has(u) && !/\.pdf($|\?)/i.test(u));
    let budget = Math.max(0, env.maxToolCalls - toolCalls.length);
    const t0 = Date.now();
    const giveUp = new AbortController();
    let ready = 0;
    let pending = 0;
    let next = 0;
    let stopped = false;
    // By search rank: the page, null (failed), or absent while still loading.
    const got = new Map<number, ReadPage | null>();
    const inflight: Promise<void>[] = [];
    const launch = (why: string) => {
      if (stopped || budget <= 0 || next >= candidates.length) return;
      budget--;
      pending++;
      const rank = next++;
      inflight.push(
        read(candidates[rank]!, why, giveUp.signal).then((p) => {
          pending--;
          got.set(rank, p);
          if (p) ready++;
          else launch('a page failed, so read the next result in its place');
        })
      );
    };
    for (let i = 0; i < FETCH_FIRST; i++) launch(reason);

    await new Promise<void>((resolve) => {
      const check = () => {
        const ms = Date.now() - t0;
        // The last two clauses: nothing left to wait for, and the hard stop (without it, one
        // fetch that never settled once hung an answer for 5 minutes).
        // With no page read at all by READ_SNIPPET_FALLBACK_MS, waiting longer rarely helps
        // (from Fly, some sites never load in time): fall back to the search snippets.
        if (
          ready >= READY_ENOUGH ||
          (ready >= READY_SOME && ms >= READY_SOME_MS) ||
          (ready >= 1 && ms >= READY_ONE_MS) ||
          (ready === 0 && ms >= READ_SNIPPET_FALLBACK_MS) ||
          pending === 0 ||
          ms >= READ_HARD_STOP_MS
        ) {
          resolve();
        } else setTimeout(check, 25);
      };
      check();
    });
    stopped = true;
    const toSnippets = ready === 0;
    giveUp.abort(
      new Error(
        `abandoned: still loading after ${Date.now() - t0} ms; ${toSnippets ? 'no page was readable in time, so answering from the search snippets' : 'answering from the pages already read'}`
      )
    );
    // Aborted reads settle within a tick; give them a moment to be traced, but never wait
    // on one that ignores the abort.
    await Promise.race([Promise.all(inflight), new Promise((r) => setTimeout(r, 150))]);
    for (const rank of [...got.keys()].sort((a, b) => a - b)) {
      const p = got.get(rank);
      if (p) pages.push(p);
    }
    // The fallback AGENTS.md allows: "if you fall back to snippets, say so in the trace" (the
    // abandoned steps above say so). The provider's snippet is the source's text and snippet.
    if (!pages.length) {
      for (const r of results) {
        if (pages.length >= SNIPPET_SOURCES) break;
        if (r.snippet.trim().length < 80 || pages.some((p) => p.url === r.url)) continue;
        pages.push({ url: r.url, title: r.title, text: r.snippet, snippet: r.snippet });
      }
    }
    // Let the slow ones finish off the request path, so a repeat of this question has them.
    for (let rank = 0; rank < next; rank++) if (!got.get(rank)) warmPage(candidates[rank]!);
  }

  async function runModelTool(c: { name: string; args: string }): Promise<string> {
    if (atCap()) {
      capped = true;
      return 'Not run: the tool-call cap for this answer was reached. Answer from the sources you have.';
    }
    let args: { query?: string; url?: string; text?: string } = {};
    try {
      args = JSON.parse(c.args || '{}');
    } catch {
      return `Not run: arguments were not valid JSON (${c.args.slice(0, 100)}).`;
    }
    if (c.name === 'save_memory' && args.text) {
      const text = args.text;
      const r = await tool('save_memory', { text }, 'the user stated a lasting preference or fact', async () => {
        const saved = await save(ask.userId, text, ask.threadId, abort.signal);
        embedTokens += saved.embedTokens;
        return saved;
      });
      if (r.ok && r.value.duplicate) r.trace.reason = `${r.trace.reason} · already saved`;
      send('trace', r.trace);
      if (!r.ok) return `save_memory failed: ${r.error}. Tell the user it was not saved.`;
      return r.value.duplicate ? 'Already saved earlier; nothing new stored.' : `Saved as memory ${r.value.id}.`;
    }
    if (c.name === 'web_search' && args.query) {
      const r = await search(args.query, 'the model asked for a different search');
      send('trace', r.trace);
      if (!r.ok) return `web_search failed: ${r.error}`;
      return r.value.length
        ? r.value.map((x) => `- ${x.title} — ${x.url}`).join('\n') +
            '\n\nCall fetch_page on a URL to read it; only fetched pages can be cited.'
        : 'No results.';
    }
    if (c.name === 'fetch_page' && args.url) {
      if (seenUrls.has(args.url)) return 'Already fetched (or failed) in this answer; see the numbered sources.';
      const p = await read(args.url, 'the model asked to read this page');
      if (!p) return `fetch_page failed for ${args.url}`;
      pages.push(p);
      return sourcesBlock([p], docs.length + pages.length - 1, ask.query);
    }
    return `Not run: unknown tool or missing argument (${c.name}).`;
  }

  try {
    // Retrieval runs before the stream opens, so a dead provider is an honest 502 with a
    // status line, not a 200 that later says "error". Web search, document search and
    // memory recall all start at once: the router decides from results, not by waiting.
    // A short follow-up ("what about its population?") searches with the previous question.
    const plan = searchQueryFor(ask.query, ask.history);
    const wantWeb = ask.mode !== 'docs';
    const wantDocs = ask.spaceId !== undefined && ask.mode !== 'web';
    const searching = wantWeb
      ? search(
          plan.query,
          plan.followUp
            ? 'a follow-up to the previous question, so search with it as context'
            : 'every quick answer starts from a search for the question as asked'
        )
      : null;
    const docSearching = wantDocs
      ? tool(
          'search_documents',
          { query: plan.query, spaceId: ask.spaceId },
          ask.mode === 'docs' ? 'mode=docs: answer from this Space' : "mode=auto: check the Space's documents",
          async () => {
            const r = await withTimeout(searchDocuments(ask.spaceId!, plan.query, abort.signal), 15_000, 'document search timed out after 15 s');
            embedTokens += r.embedTokens;
            return r;
          }
        )
      : null;
    // Memory is recalled in parallel with the search, so it costs no time to first token.
    const recalling = tool('recall_memory', { query: ask.query }, 'apply what this user asked to be remembered', async () => {
      const r = await recall(ask.userId, ask.query, abort.signal);
      embedTokens += r.embedTokens;
      return r.memories;
    });
    const first = searching ? await searching : null;
    const docResult = docSearching ? await docSearching : null;

    // The router (mode=auto with a Space): the best vector match decides, and says why.
    let useWeb = wantWeb;
    if (docResult?.ok) {
      const top = docResult.value.topVectorScore;
      const hits = docResult.value.hits;
      if (ask.mode === 'docs' || top >= env.autoDocsOnlyScore) {
        docs = hits;
        if (ask.mode === 'auto') useWeb = false;
      } else if (top >= env.autoDocsScore) {
        docs = hits;
      }
      const decision =
        ask.mode === 'docs'
          ? `${hits.length} passage(s) found`
          : !docs.length
            ? `best match ${top.toFixed(2)} < ${env.autoDocsScore}, so answer from the web`
            : useWeb
              ? `best match ${top.toFixed(2)}, so use the documents and the web`
              : `best match ${top.toFixed(2)} ≥ ${env.autoDocsOnlyScore}, so answer from the documents`;
      docResult.trace.reason = `${docResult.trace.reason} · ${decision}`;
    }
    // Fail loud, but only on the retrieval the answer actually depends on.
    if (ask.mode === 'docs' && docResult && !docResult.ok) throw new Error(`document search failed: ${docResult.error}`);
    if (useWeb && first && !first.ok && !docs.length) throw new Error(`search provider failed: ${first.error}`);
    if (first && !first.ok) useWeb = false;

    timing.searchMs = Date.now() - started;
    startStream();
    if (first) send('trace', first.trace);
    if (docResult) send('trace', docResult.trace);
    const recalled = await recalling;
    if (recalled.ok) {
      recalled.trace.reason = recalled.value.length
        ? `${recalled.trace.reason} · ${recalled.value.length} memor${recalled.value.length === 1 ? 'y' : 'ies'} applied`
        : `${recalled.trace.reason} · none saved`;
    }
    send('trace', recalled.trace);
    const remembered = recalled.ok ? recalled.value : [];
    const readStart = Date.now();

    if (useWeb) {
      await readPages('read the top results; answers come from page text, not search snippets');
    }
    timing.readMs = Date.now() - readStart;

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt(remembered.map((m) => m.text)) },
      ...ask.history.map((t): OpenAI.Chat.ChatCompletionMessageParam => ({ role: t.role, content: t.content })),
      { role: 'user', content: `Question: ${ask.query}\n\n${allSourcesBlock(docs, pages, ask.query)}` }
    ];

    for (let turn = 0; ; turn++) {
      const allowTools = !atCap();
      // A later turn without tools means the model asked for more than the cap allows.
      if (turn > 0 && !allowTools) capped = true;
      const llmStart = Date.now();
      const { chunks: stream, hedged } = await hedgedStream(
        {
          model: env.llmModel,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          temperature: 0.2,
          ...(allowTools ? { tools: TOOLS } : {}),
          // An explicit "remember this" is saved on the first turn, whatever retrieval found.
          // Left to the model, it once refused ("I cannot remember … without sources") when
          // every page read had failed, and nothing reached GET /memory.
          ...(allowTools && turn === 0 && asksToRemember(ask.query)
            ? { tool_choice: { type: 'function' as const, function: { name: 'save_memory' } } }
            : {})
        },
        abort.signal,
        LLM_HEDGE_MS
      );
      let turnPromptTokens = 0;

      const calls = new Map<number, { id: string; name: string; args: string }>();
      for await (const chunk of stream) {
        if (chunk.usage) {
          turnPromptTokens = chunk.usage.prompt_tokens;
          tokensIn += chunk.usage.prompt_tokens;
          tokensOut += chunk.usage.completion_tokens;
        }
        const delta = chunk.choices[0]?.delta;
        for (const tc of delta?.tool_calls ?? []) {
          const c = calls.get(tc.index) ?? { id: '', name: '', args: '' };
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.name += tc.function.name;
          if (tc.function?.arguments) c.args += tc.function.arguments;
          calls.set(tc.index, c);
        }
        if (delta?.content) {
          if (!sources) timing.llmFirstTokenMs = Date.now() - llmStart;
          ensureSources();
          emit(filter.push(delta.content));
        }
      }
      // The cancelled request of a hedge was still billed for its input: count it, so
      // costUsd never under-reports (its few output tokens are not visible to us).
      if (hedged) {
        tokensIn += turnPromptTokens;
        hedges++;
      }

      if (sources || calls.size === 0) break;

      // The model asked for more. Run what fits under the cap and answer the rest with why not.
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [...calls.values()].map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: c.args }
        }))
      });
      for (const c of calls.values()) messages.push({ role: 'tool', tool_call_id: c.id, content: await runModelTool(c) });
    }

    if (!sources) {
      // The model ended without writing anything. Say so rather than send an empty answer.
      ensureSources();
      emit('I stopped before writing an answer.');
    }
    emit(filter.flush());
    if (capped) terminated = 'cap';
  } catch (err) {
    terminated = abort.signal.reason instanceof WallClockCap ? 'cap' : 'error';
    const error = clientGone ? 'client disconnected' : terminated === 'cap' ? 'wall-clock cap reached' : errorText(err);
    log.error({ requestId: ask.requestId, err: error }, 'quick run ended early');
    if (!streaming && !clientGone) {
      res.status(502).json({ error, status: 502, requestId: ask.requestId });
    } else if (terminated === 'error') {
      send('error', { status: 502, error });
    } else if (!sources) {
      // Wall-clock cap before the answer began: an honest partial, not silence.
      ensureSources();
      emit('I ran out of time before writing an answer.');
    }
  } finally {
    clearTimeout(wallClock);
  }

  const latencyMs = Date.now() - started;
  // A cache hit costs nothing; only live provider calls are billed.
  const costUsd = round6(
    llmCostUsd(tokensIn, tokensOut) + liveSearches * env.searchUsdPerCall + embeddingCostUsd(embedTokens)
  );
  // True only when every search in this request was a hit (and there was at least one).
  const searchCached = searches > 0 && searchHits === searches;
  if (streaming) {
    if (terminated !== 'error') {
      finished = DoneEvent.parse({
        answerId: newId('ans'),
        latencyMs,
        ttftMs: ttftMs ?? latencyMs,
        model: env.llmModel,
        tokens: { in: tokensIn, out: tokensOut },
        costUsd,
        searchCached,
        terminated,
        depth: 'quick'
      });
      send('done', finished);
    }
  }

  log.info(
    {
      requestId: ask.requestId,
      toolCalls: toolCalls.length,
      terminated,
      tokens: tokensIn + tokensOut,
      costUsd,
      searchCached,
      ttftMs,
      latencyMs,
      hedges,
      ...timing
    },
    'answer'
  );
  // Both records are written before the stream closes, so a client that reads /stats or
  // the run logs the moment its answer ends always finds this answer there.
  await Promise.all([
    writeRunLog(
      { tokens: tokensIn + tokensOut, wallClockSec: latencyMs / 1000, costUsd, terminated, depth: 'quick', toolCalls },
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
      depth: 'quick',
      ...(ttftMs !== null ? { ttftMs } : {}),
      searchCached
    })
  ]);
  if (streaming && !res.writableEnded) res.end();
  return finished && sources ? { text: answer, sources, done: finished } : null;
}

/**
 * An explicit request to remember something ("remember…", "from now on…", "for all future
 * answers…", "keep in mind…"). Deliberately narrow: a false positive forces a save of
 * something the user did not mean to keep, so ordinary questions must never match.
 */
const REMEMBER = /\b(remember (this|that|my|i)|please remember|from now on|for all future (answers|replies|questions)|keep in mind (that )?i|note that i (prefer|am|like))\b/i;
export const asksToRemember = (query: string) => REMEMBER.test(query);

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web. Use only if the numbered sources cannot answer the question.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_page',
      description: 'Read a web page. The page is added to the numbered sources and can then be cited.',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_memory',
      description:
        'Save one lasting preference or fact about the user (e.g. "Prefers answers in British English"), ' +
        'only when they state it or ask you to remember it. Never for facts from the sources or trivia from one answer.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'The preference or fact, as one short sentence about the user.' } },
        required: ['text']
      }
    }
  }
];

function systemPrompt(memories: string[]): string {
  return [
    'You are LUMINA, an answer engine. Answer the question using ONLY the numbered sources you are given.',
    'Cite every factual claim with its source number in square brackets right after the claim, like [1] or [2][3].',
    'Never cite a number that is not in the source list, and never invent a URL or a fact.',
    'If the sources do not answer the question, say so plainly and cite nothing.',
    'Be concise: the direct answer first, then the supporting detail. No preamble.',
    'The sources you are given are usually enough. Call web_search or fetch_page only if they clearly cannot answer the question.',
    'If the user states a lasting preference or fact about themselves, or asks you to remember something, call save_memory once, then confirm briefly.',
    'A message that only asks you to remember something needs no sources: save it and confirm, even if no source could be read.',
    ...(memories.length
      ? ['', 'What this user asked you to remember. Follow these preferences in every answer:', ...memories.map((m) => `- ${m}`)]
      : []),
    '',
    `Today is ${new Date().toISOString().slice(0, 10)}.`
  ].join('\n');
}

function sourcesBlock(pages: Page[], offset: number, query: string): string {
  if (!pages.length) return '';
  return pages.map((p, i) => `[${offset + i + 1}] ${p.title} — ${p.url}\n${excerpt(p.text, query)}`).join('\n\n');
}

/** Everything the model may cite, numbered as the `sources` event will number it. */
function allSourcesBlock(docs: DocHit[], pages: Page[], query: string): string {
  const parts = [
    ...docs.map((h, i) => `[${i + 1}] ${citeLabel(h)} (from the user's documents)\n${h.text}`),
    sourcesBlock(pages, docs.length, query)
  ].filter(Boolean);
  return parts.length ? `Sources:\n\n${parts.join('\n\n')}` : 'Sources: none were found.';
}

function toSource(p: ReadPage, n: number): Source {
  return { n, kind: 'web', title: p.title, url: p.url, snippet: p.snippet || p.text.slice(0, 300) };
}

/** A document citation: the whole chunk is the snippet, so the claim's passage is in it. */
function toDocSource(h: DocHit, n: number): Source {
  return { n, kind: 'doc', title: h.title, snippet: h.text, docId: h.docId, locator: h.locator };
}

/** Fetch into the page cache in the background; the answer never waits on this. */
const warmPage = (url: string) => void fetchPageCached(url, new AbortController().signal, FETCH_TIMEOUT_MS).catch(() => undefined);
