import type { Response } from 'express';
import type OpenAI from 'openai';
import pino from 'pino';
import {
  DoneEvent,
  SourcesEvent,
  TraceEvent,
  newId,
  type RunLog,
  type Source,
  type Terminated,
  type ToolName
} from '@lumina/contract';
import { env } from './env.js';
import { llm, llmCostUsd } from './llm.js';
import { type SearchResult } from './search.js';
import { cachedSearch } from './cache.js';
import { fetchPage, type Page } from './page.js';
import { bestSnippet, excerpt } from './passages.js';
import { writeRunLog } from './runlog.js';

const log = pino({ level: env.logLevel });

const FETCH_FIRST = 4;
const FETCH_MORE = 3;
const FETCH_TIMEOUT_MS = 3500;

export interface QuickAsk {
  requestId: string;
  userId: string;
  threadId: string;
  query: string;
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
export async function runQuick(ask: QuickAsk, res: Response): Promise<void> {
  const started = Date.now();
  const abort = new AbortController();
  const wallClock = setTimeout(() => abort.abort(new WallClockCap('wall-clock cap')), env.maxWallClockSec * 1000);

  const toolCalls: RunLog['toolCalls'] = [];
  const results: SearchResult[] = [];
  const pages: ReadPage[] = [];
  const seenUrls = new Set<string>();
  let sources: Source[] | null = null;
  let step = 0;
  let searches = 0;
  let searchHits = 0;
  let liveSearches = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let ttftMs: number | null = null;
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
    sources = SourcesEvent.parse(pages.map((p, i) => toSource(p, i + 1)));
    send('sources', sources);
  };
  const filter = new CitationFilter((n) => sources !== null && n >= 1 && n <= sources.length);
  const emit = (text: string) => {
    if (!text) return;
    ttftMs ??= Date.now() - started;
    send('token', { text });
  };

  /** Run one tool, and make it a trace step and a run-log entry whether it worked or not. */
  async function tool<T>(name: ToolName, input: Record<string, unknown>, reason: string, fn: () => Promise<T>) {
    const t0 = Date.now();
    const n = ++step;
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

  async function read(url: string, reason: string): Promise<ReadPage | null> {
    seenUrls.add(url);
    const r = await tool('fetch_page', { url }, reason, () => fetchPage(url, abort.signal, FETCH_TIMEOUT_MS));
    send('trace', r.trace);
    return r.ok ? { ...r.value, snippet: bestSnippet(r.value.text, ask.query) } : null;
  }

  /** Read the next `n` unread results in parallel; numbering follows search rank, not finish order. */
  async function readNext(n: number, reason: string) {
    const urls = results
      .map((r) => r.url)
      .filter((u) => !seenUrls.has(u) && !/\.pdf($|\?)/i.test(u))
      .slice(0, Math.max(0, Math.min(n, env.maxToolCalls - toolCalls.length)));
    for (const p of await Promise.all(urls.map((u) => read(u, reason)))) if (p) pages.push(p);
  }

  async function runModelTool(c: { name: string; args: string }): Promise<string> {
    if (atCap()) {
      capped = true;
      return 'Not run: the tool-call cap for this answer was reached. Answer from the sources you have.';
    }
    let args: { query?: string; url?: string } = {};
    try {
      args = JSON.parse(c.args || '{}');
    } catch {
      return `Not run: arguments were not valid JSON (${c.args.slice(0, 100)}).`;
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
      return sourcesBlock([p], pages.length - 1, ask.query);
    }
    return `Not run: unknown tool or missing argument (${c.name}).`;
  }

  try {
    // Step 1 runs before the stream opens, so a dead search provider is an honest 502
    // with a status line, not a 200 that later says "error".
    const first = await search(ask.query, 'every quick answer starts from a search for the question as asked');
    if (!first.ok) throw new Error(`search provider failed: ${first.error}`);
    startStream();
    send('trace', first.trace);

    await readNext(FETCH_FIRST, 'read the top results; answers come from page text, not search snippets');
    if (pages.length < 2 && !atCap()) {
      await readNext(FETCH_MORE, `only ${pages.length} of the top pages were readable, so read the next results`);
    }

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt() },
      { role: 'user', content: `Question: ${ask.query}\n\n${sourcesBlock(pages, 0, ask.query)}` }
    ];

    for (let turn = 0; ; turn++) {
      const allowTools = !atCap();
      // A later turn without tools means the model asked for more than the cap allows.
      if (turn > 0 && !allowTools) capped = true;
      const stream = await llm().chat.completions.create(
        {
          model: env.llmModel,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          temperature: 0.2,
          ...(allowTools ? { tools: TOOLS } : {})
        },
        { signal: abort.signal }
      );

      const calls = new Map<number, { id: string; name: string; args: string }>();
      for await (const chunk of stream) {
        if (chunk.usage) {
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
          ensureSources();
          emit(filter.push(delta.content));
        }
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
  const costUsd = round6(llmCostUsd(tokensIn, tokensOut) + liveSearches * env.searchUsdPerCall);
  // True only when every search in this request was a hit (and there was at least one).
  const searchCached = searches > 0 && searchHits === searches;
  if (streaming) {
    if (terminated !== 'error') {
      send(
        'done',
        DoneEvent.parse({
          answerId: newId('ans'),
          latencyMs,
          ttftMs: ttftMs ?? latencyMs,
          model: env.llmModel,
          tokens: { in: tokensIn, out: tokensOut },
          costUsd,
          searchCached,
          terminated,
          depth: 'quick'
        })
      );
    }
    if (!res.writableEnded) res.end();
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
      latencyMs
    },
    'answer'
  );
  await writeRunLog(
    { tokens: tokensIn + tokensOut, wallClockSec: latencyMs / 1000, costUsd, terminated, depth: 'quick', toolCalls },
    { requestId: ask.requestId, userId: ask.userId, threadId: ask.threadId, query: ask.query }
  );
}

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
  }
];

function systemPrompt(): string {
  return [
    'You are LUMINA, an answer engine. Answer the question using ONLY the numbered sources you are given.',
    'Cite every factual claim with its source number in square brackets right after the claim, like [1] or [2][3].',
    'Never cite a number that is not in the source list, and never invent a URL or a fact.',
    'If the sources do not answer the question, say so plainly and cite nothing.',
    'Be concise: the direct answer first, then the supporting detail. No preamble.',
    'The sources you are given are usually enough. Call web_search or fetch_page only if they clearly cannot answer the question.',
    `Today is ${new Date().toISOString().slice(0, 10)}.`
  ].join('\n');
}

function sourcesBlock(pages: Page[], offset: number, query: string): string {
  if (!pages.length) return 'Sources: none could be read.';
  return (
    'Sources:\n\n' +
    pages.map((p, i) => `[${offset + i + 1}] ${p.title} — ${p.url}\n${excerpt(p.text, query)}`).join('\n\n')
  );
}

function toSource(p: ReadPage, n: number): Source {
  return { n, kind: 'web', title: p.title, url: p.url, snippet: p.snippet || p.text.slice(0, 300) };
}

/**
 * Drops any [n] that is not in the sources list as tokens stream, so a dangling citation
 * never reaches the client. Holds back an unfinished "[12" until it closes.
 */
class CitationFilter {
  private buf = '';
  constructor(private readonly valid: (n: number) => boolean) {}

  push(text: string): string {
    this.buf += text;
    let out = '';
    while (this.buf) {
      const i = this.buf.indexOf('[');
      if (i === -1) {
        out += this.buf;
        this.buf = '';
        break;
      }
      out += this.buf.slice(0, i);
      this.buf = this.buf.slice(i);
      const m = /^\[(\d{1,3})\]/.exec(this.buf);
      if (m) {
        if (this.valid(Number(m[1]))) out += m[0];
        this.buf = this.buf.slice(m[0].length);
      } else if (/^\[\d{0,3}$/.test(this.buf)) {
        break;
      } else {
        out += '[';
        this.buf = this.buf.slice(1);
      }
    }
    return out;
  }

  flush(): string {
    const rest = this.buf;
    this.buf = '';
    return rest;
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)) || 'unknown error';
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
