# DESIGN.md — LUMINA

## Components

LUMINA has 4 main parts + MongoDB.

- **Frontend:** Course-provided React app, hosted on Vercel. Just static files.
- **Gateway:** Express server on Fly.io (port 8787). Only public backend. Everything from the UI goes through this.
- **Agent:** Another Express server on Fly.io (port 8000). Private, so only the gateway can reach it.
- **Worker:** Separate Node process running on the agent's machine. Handles document processing.
- **Database:** MongoDB Atlas M0 (free tier). Stores pretty much everything.

A few other things worth mentioning:

- We use `gpt-4o-mini` for the LLM, Tavily for web search, and OpenAI for embeddings.
- Search cache has two layers: an in-memory LRU and MongoDB with automatic expiry.
- The jobs collection acts as a queue for the worker.
- We also store daily deep-search usage, request stats, and run logs in MongoDB. Each answer also gets its own JSON log file.
- HTML parsing runs on worker threads inside the agent. Initially it was on the main thread, but that was blocking first-token latency under load.
- The agent and jobs worker share a machine. If either crashes, the machine exits and Fly restarts both.

## Responsibilities

**Gateway**

- Handles CORS, user ID checks, request IDs, and request validation.
- Rate limits asks/uploads to 30 requests/minute per user.
- Forwards requests to the agent and streams responses back.
- No OpenAI/Tavily keys here. Also doesn't decide any spending limits.

**Agent**

- Does all the actual AI work: planning, searching, model calls, and generating answers.
- Holds the OpenAI and Tavily keys.
- Enforces budgets:
  - Quick: max 8 tool calls or 90 seconds.
  - Deep: max 24 tool calls or 240 seconds. The tool budget is divided across sub-questions upfront.
  - Runs hitting these limits are marked as capped.
- Also enforces the daily deep-search limit.
- Checks the gateway's shared secret before accepting requests.
- Quick search cannot become deep search halfway through. The planning tool isn't available in quick mode, and deep mode runs planning directly in code.
- Owns request records and run logs.

**Worker**

- Handles uploaded files: parsing, chunking, embedding, and indexing.
- Uploading a file doesn't do any of this immediately. The upload endpoint stores it and creates a job.
- The worker picks up jobs from MongoDB and processes them separately, so a large PDF doesn't hold up chat responses.

One important design choice here: **budget checks happen in the agent**, not the gateway. Otherwise someone could bypass the gateway and potentially get around the limits.

## Communication

The basic flow:

- Browser → Gateway → Agent.
- Regular API calls use HTTP/JSON.
- Chat answers use SSE (Server-Sent Events), so tokens can stream back as they're generated.
- Gateway forwards the SSE stream directly, without buffering.

What happens when things go wrong:

- Agent unavailable before streaming starts → gateway returns 502.
- Agent fails midway → error event, then stream closes. No fake `done` event.
- Browser disconnects → gateway cancels the agent request, which cancels the model call. Run is logged as an error.
- External calls have timeouts:
  - MongoDB: 15 seconds.
  - Quick-mode page fetch: 2.5 seconds.
  - Deep-mode page fetch: 4 seconds.

We added these timeouts because one slow page previously kept an answer running for around 5 minutes. Now we just record that page as failed and continue with whatever sources we already have.

**For documents, the flow is slightly different:**

- Upload creates a job in MongoDB.
- Worker atomically claims the job. No direct communication between agent and worker.
- If the worker crashes, the claim expires after 5 minutes and the job goes back to the queue.
- After 3 failed attempts, we mark the document as failed and store the error.
- UI polls the documents list for upload/indexing progress. No SSE for that.

## State

MongoDB is the source of truth for:

- Threads, messages, memories.
- Uploaded documents and original files.
- Jobs and their statuses.
- Request records, run logs, and daily deep-search counts.

The search cache and document chunks are derived data. We can rebuild them if needed.

**Retries / duplicate handling**

- Document chunks can be recreated from the original file.
- If all chunks are already saved, retry just repeats the final indexing check.
- If a previous attempt wrote only some chunks, those are deleted before retrying.
- So retries shouldn't create duplicate chunks.

**Deep-search counter**

- One counter per user per day.
- Slot is reserved using an atomic increment before any model/search spending.
- This matters when someone is at 4/5 searches and sends two requests at once. Only one should pass.
- If planning fails, the slot is returned.

**When MongoDB is unavailable**

Not everything fails the same way:

- Search cache → fall back to live web search.
- Chat history → 502.
- Memory recall → skip it.
- Documents-only search → 502.
- Auto search → use web instead of documents.
- Deep-search counter → reject the request, since we can't safely track usage.

**One annoying thing with Atlas Search:** indexing isn't immediate.

Even after we save the chunks, the vector index can take a little time to catch up.

So the worker:

- Keeps the document at 92%.
- Checks whether the first chunk is actually retrievable from the vector index.
- Retries with increasing delays, up to 60 seconds.
- Only marks the document as indexed once that check passes. Otherwise the job fails and can be retried.

For citations, we group document results by page and merge at most two chunks. That way a citation points to a specific page rather than some combination of unrelated text.

## Trade-offs

**1. Worker and agent on the same machine**

- Chose this mainly to save money. One less Fly machine.
- The worker is a separate process, so parsing a PDF doesn't block the agent.
- Downside: they restart together, and we can't scale them independently.
- Fine for our current traffic, but probably not how I'd run it at a larger scale.

**2. Rate limiting in memory**

- Saves a MongoDB call on every request. Simple and fast.
- Downside: limits are per gateway instance. Two gateways would effectively allow twice the requests.
- We're running one gateway, so this works for now.
- Also this is just abuse protection, not something we're using for billing.

**3. Atlas Vector Search**

- Went with Atlas rather than adding a separate vector DB.
- Easier to keep chunk text, embeddings, page numbers, etc. together. Citations don't need another lookup.
- Filtering by Space is also straightforward.
- Downside: the free tier only allows 3 search indexes. We're already using all 3.
- Any new index would mean upgrading.

**4. Hedged requests**

- If the model hasn't started responding after 1.2 seconds, we fire off an identical second request.
- Whichever responds first wins.
- This helped bring first-token p95 below the 2.5-second target.
- Downside: duplicate input tokens cost money, even though we only use one response.
- Basically paying a little extra to avoid occasional slow responses.

**5. The CPU upgrade — one I'm still unsure about**

- Initially ran the agent on 1 shared vCPU.
- First graded run wasn't great: first-token p95 was 9.6 seconds, and one deep search returned zero sources.
- I moved it to 2 vCPUs. Costs around $4/month more, but I didn't want to risk missing the target again.
- The next run still didn't pass: first-token p95 dropped to 4.6 seconds, still over the target. It took three more fixes before run 5 passed.

But here's the problem:

- After that we added better failure handling, snippet fallbacks, and hedged requests. (Worker threads were already there before the first run.)
- Any of those could have helped with the latency. Probably some combination of them.
- We never went back and tested the final code on 1 vCPU.

So I still don't know if the extra CPU was actually necessary. If I had another chance, I'd run the current code on 1 vCPU and compare. It's possible we're spending an extra $4/month for no real benefit.
