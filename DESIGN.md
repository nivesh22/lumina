# DESIGN.md — LUMINA

## Components

Five processes and five pieces of state. The **web UI** (provided React app) is static on
Vercel. The **gateway** (Express, `:8787`) runs on Fly.io and is the only public backend.
The **agent service** (Express, `:8000`) runs on Fly.io with no public address, reachable only
over Fly private networking. The **jobs worker** is a second process from the agent codebase
(`npm run worker`), running on the agent's Fly machine (`deploy/start-agent.sh`), so a 25 MB PDF
parse can never stall an answer stream. Inside the agent, web pages are parsed on a small pool
of **worker threads**, not on the thread that streams answers. **MongoDB Atlas (M0)** holds everything else. The non-service components that
carry state or make decisions: the **`jobs` collection** (the queue the worker polls), the
**two-tier search cache** (an in-process LRU in the agent in front of the TTL'd `searchCache`
collection), the **deep-search counter** (one document per `{userId, UTC day}`), the
**`requests` collection** (per-answer cost and outcome, behind `/stats`), and the **run logs**
(the `runs` collection, mirrored to `runs/<requestId>.json` locally).

## Responsibilities

The **gateway** is the only component the browser may talk to, and the only one that applies
CORS, checks `X-User-Id`, assigns or reuses `X-Request-Id`, validates bodies against the
contract, and rate-limits per user. It holds no provider key and never decides anything about
spend. The **agent service** is the only component that may hold a provider key (OpenAI, Tavily)
or call a model, and the only one that decides a request is over its deep-search cap — the cap
sits next to the spending, so it cannot be bypassed by skipping the edge. It is also the only
one that may expose `plan_research`, and only to a `depth: "deep"` request: the tool list is
filtered before the first model call. It accepts requests only from the gateway (private
network plus a shared-secret header). The **worker** is the only component that parses, chunks,
embeds, and flips a document to `indexed`; the upload route only stores the file and enqueues a
job. Nobody but the agent writes run logs or `requests` rows.

## Communication

**Browser → gateway:** HTTP JSON, and SSE for `/ask`. **Gateway → agent:** the same contract over
HTTP, with the SSE stream piped through unbuffered (no compression, flush per event). If the
agent is down before the stream starts, the gateway returns `502`. If it dies mid-stream, the
status line is already sent, so the gateway emits an SSE `error` event and closes; there is never
a `done` after a failure. If the browser disconnects, the gateway aborts its upstream request and
the agent cancels the model call, logging `terminated: "error"` with the reason, so no one pays
for an answer nobody reads. **Agent → the outside world** (search, pages, OpenAI, Mongo): every
call has a hard time limit on a plain timer (15 s for any database operation, a few seconds for a
page), because a call that never settles ignores the answer's own cap: one stalled page once held
an answer open for five minutes. A page that is too slow is dropped as a failed trace step and the
answer goes ahead with the pages already read. **Agent → worker:** no direct link; the agent inserts a `jobs` row
and the worker polls the collection and claims a job atomically. If the worker crashes holding a
job, the claim goes stale after 5 minutes and is re-claimed, up to 3 attempts, then the
document is `failed` with its error. The UI learns progress by polling
`GET /spaces/{id}/documents`.

## State

**Authoritative** (losing it loses data): threads, messages, memories, documents and their GridFS
files, `jobs`, `requests`, `runs`, and the deep-search counter. **Derived** (deletable without
loss): both tiers of the search cache, and the `chunks` collection, which is a rebuildable view
of GridFS — re-running a document's job regenerates it. That is why a retry is safe: finished
stages are not re-run (if every chunk was written, the retry only re-runs the probe), and a
partial write is deleted and redone from GridFS, so a retry can never leave duplicates. The deep-search counter is an atomic `$inc` that reserves a slot *before* any
spending, so two concurrent deep requests cannot both pass at 4 of 5. When Mongo is down, the
search cache degrades silently to a live search (`searchCached: false`), but anything an answer
depends on — history, memory, retrieval, the deep counter — fails with `502`; the counter fails
closed. **Written but not searchable:** Atlas Search is eventually consistent, so after upserting
chunks the document stays in `embedding` (~95 %) while the worker probes the vector index for a
chunk it just wrote, with backoff, for up to 60 s. Until the probe returns it, the document is
not `indexed` and is never cited. If the probe times out, the job fails with "index not caught
up" and retries. An answer that ignores a fresh document is acceptable; a document marked
`indexed` that cannot be found is not.

## Trade-offs

**The jobs worker as a second process on the agent's machine, not a machine of its own:** a PDF
parse still never blocks an answer stream, and there is one less machine to pay for, at the cost
that the agent and the worker restart together and cannot scale apart. Page parsing inside the
agent went the other way, onto worker threads, after in-thread parsing blocked every answer's
first token under load.
**An in-memory rate limit instead of a shared one:** no database round trip on every request, at
the cost of being per instance — two gateway instances would give a user twice the limit. I run
one instance, and the limit protects the service from abuse; it is not billing.
**Atlas Vector Search instead of a dedicated vector store:** a chunk's text, page and vector live
in one document, so a citation needs no join, and `spaceId` is a plain filter, at the cost of the M0 three-search-index limit — I had to drop the
sample dataset's index to fit `chunks_text`.
**`gpt-4o-mini` for every step, including deep-search planning — the one I am unsure about.**
It keeps a quick answer well under the $0.05 budget, but a deep search is only as good as its
sub-questions, and I will not know whether a small model plans well until I have read real
plans. If they come back as near-duplicates of the question, the fix is a stronger model for the
planner alone.
