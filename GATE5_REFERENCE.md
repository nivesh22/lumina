# GATE5_REFERENCE.md: a worked example of the human gate

> **Reference only. Do not submit these notes.**
> This is Claude's example of gate 5 (rule P1), written at the lead's request so teammates'
> notes can be compared against it. Gate 5 is graded as a *person's* reading of the
> trajectories, in their own words: the notes passed to `build-report.mjs`
> (`--successful-notes`, `--failing-notes`) must come from the teammate doing
> [task 1](SUBMISSION_TASKS.md#1-the-human-gate-read-two-trajectories-p1), not from this file.
> They may pick different runs; that is fine.

A **trajectory** is the run log of one answer: every tool call in order, whether it worked,
and the error if not. Gate 5 asks a person to read one that worked and one that failed, every
step, and say what each taught them.

---

## The two trajectories

### ✅ Successful: `req_e47345a8-17f`

**Question:** "What is Server-Sent Events used for in web apps?" (quick, from graded run 5)
**Result:** `terminated: done` · 2.2 s total · first token 1.26 s · $0.0003 · HTTP 200

| Step | Tool | Result | What it means |
|---|---|---|---|
| 1 | `web_search` | ok, 27 ms | Cache hit: the same question was searched earlier, so no Tavily call and no cost |
| 2 | `recall_memory` | ok, 28 ms | Checked for saved preferences (none), in parallel with the search |
| 3 | `fetch_page` | ✗ abandoned at 617 ms | Still loading when the agent decided it had enough pages |
| 4 | `fetch_page` | ✗ `403 from medium.com` | Medium refused the request in 18 ms; its slot went to the next result (step 7) |
| 5 | `fetch_page` | ok, 607 ms | Read: enjoyalgorithms.com |
| 6 | `fetch_page` | ok, 547 ms | Read: Wikipedia, "Server-sent events" |
| 7 | `fetch_page` | ✗ abandoned | The replacement for step 4, cut off when the answer started |

**Answer** (start): "Server-Sent Events (SSE) are used in web applications to enable real-time updates
from the server to the client over an HTTP connection… real-time notifications, news feeds,
stock price updates, and live sports updates [1][2]." Sources: [1] enjoyalgorithms.com,
[2] wikipedia.org: exactly the two pages that were read.

### ❌ Failing: `req_muw6ad3gpel0ly`

**Question:** "What is Tavily?" (quick: the very first answer LUMINA ever attempted)
**Result:** `terminated: error` · 6.6 s · 0 tokens · $0.008 · client received an SSE `error` (502)

| Step | Tool | Result | What it means |
|---|---|---|---|
| 1 | `web_search` | ok, 2,462 ms | A live Tavily search, slow and with no cache yet |
| 2–5 | `fetch_page` ×4 | all ok, 683–2,305 ms | It waited for all four pages before doing anything else (the read stage at the time) |
| — | the model call | **OpenAI 429: "You have no credits remaining"** | Not a tool, so it is not a step in the run log, but it ended the run |

**What the client saw:** `event: error {status: 502, error: "429 You have no credits remaining…"}`,
then the stream closed. **No answer was made up, and no `done` event was sent.**

---

## Claude's example notes (reference only)

**Successful run:**

> The search came from the cache (27 ms), so the answer started from fetching pages almost
> immediately. Three of the five page reads failed: Medium returned 403, and two were still
> loading when the agent decided it had enough. It answered from the two pages it did read,
> and both citations point to exactly those pages. What this taught me: on the open web,
> failure is the normal case, not the exception. A design that waits for every page, or treats
> one 403 as a crash, would be slow and fragile. Replacing a failed read immediately and
> stopping once two good pages are in is what kept this at 1.3 s to first token. The one thing
> I'd question: two sources is the minimum. For a contested question I'd want the read stage to
> wait for a third.

**Failing run:**

> Every tool step succeeded: the search took 2.5 s and four page reads took up to 2.3 s. Then
> the model call failed with OpenAI's "429, no credits remaining". The model isn't a tool, so
> the run log has no failed step at all: the steps say "all ok" while the run ended in an error.
> The trajectory alone doesn't show the cause; the error event and the agent's log do. What it
> taught me: the system did the right thing by failing loudly. The client got a 502 with the
> real reason, and no answer was invented. That's the Live Translate lesson, a failure you
> can't tell from a success. I also learned the cost of the old read stage: it read all four
> pages one batch at a time before even trying the model, so it spent 6.6 s and $0.008 before
> discovering it couldn't answer. Next time I'd check the provider's health and the keys first,
> before blaming the pipeline.

---

## What to compare in a teammate's notes

The rubric grades the content, not the writing style. For each run, check that the notes:

1. **Walk every step**: what each tool call did, including the failed ones, and what they meant.
2. **Explain why it ended the way it did**: `done`, `cap` or `error`, and what decided it.
3. **Say what it taught them**, and what they would change or check next time.

Two other things a grader will notice:

- **Honesty:** the notes should match the run log exactly (steps, timings, errors). Nothing
  is claimed that the log does not show.
- **One success and one failure:** the failing run has to have really failed
  (`terminated: error` or `cap`). Real failing runs are in `runs/failing/` and in the eval
  artifact ([where to find them](SUBMISSION_TASKS.md#where-to-find-logs-trajectories-and-results)).
