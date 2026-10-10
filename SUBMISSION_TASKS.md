# SUBMISSION_TASKS.md: what people (not code) still have to do

> Claude: these tasks are graded as **human** work. Help your teammate do them, run the
> commands, print the trajectories, put the answers side by side, but **never write their
> judgements, notes or `DESIGN.md` prose for them**: rules P1 and E3, and the eval skill,
> forbid it, and a grader reads it as theirs. Record what they say, in their words, in the
> section below, through the usual issue → branch → PR.

**Student name on the report:** Nivesh Kannan Elangovanraaj
**Submission:** https://lumina-hazel-one.vercel.app (the `/evals` tab is the graded page)
**Deployed gateway:** https://nivesh-lumina-gateway.fly.dev

| # | Task | Graded as | Owner | Status |
|---|---|---|---|---|
| 1 | Read one successful and one failing trajectory end to end | Gate 5 / rule P1 (human gate, 5 pts) | @Prarthana-0602 | ✅ #61, on `/evals` |
| 2 | Judge deep vs quick on one question: better, or only longer? | Deep search quality (5 pts, manual) | teammates | ✅ [`DEEP_VS_QUICK.md`](DEEP_VS_QUICK.md) |
| 3 | Bring `DESIGN.md` up to date and into your own words (two paragraphs are now stale) | Design section on `/evals` + a red line | @nivesh22, Bhavika | ✅ #67, on `/evals` |
| 4 | Record the 60–90 s video | Deploy & docs row | Shivathmika | 🔨 unlisted YouTube or Loom; not Drive (it won't embed on `/evals`) |
| 5 | Improve the deep-search planner prompt (optional, raises task 2's score) | Deep search quality | | ⬜ |
| 6 | Click through every feature in the UI and report bugs (Phase 3) | — | teammates | ✅ nothing broken (2026-10-10) |
| 7 | Run the graded eval, assemble and publish `report.json` | All automated rows | @nivesh22 | 🔨 live: graded run 5 + notes + design; only the video left |

---

## Where to find logs, trajectories and results

Every answer LUMINA gives leaves four records. Each has a request id (`req_…`), the
`X-Request-Id` response header, so you can follow one answer through all of them.

| What | Holds | How to get it | Who can |
|---|---|---|---|
| **Eval results** (GitHub Actions artifact `eval-results`) | `reports/gates.json` (each gate's verdict), `reports/bench.json` (every SLA number), `reports/eval.json`, `reports/quality.json` (rule checks), and `runs/` (the trajectories gate 3 read) | Repo → **Actions** → **Graded eval** → a run → **Artifacts** → `eval-results` (zip). Or ask Claude: `gh run download <run id> -n eval-results --repo nivesh22/lumina` | Everyone on the repo |
| **Run logs = trajectories** (one per answer) | `tokens`, `wallClockSec`, `costUsd`, `terminated` (`done`/`cap`/`error`), `depth`, and every tool call in order with `ok` and its `error` string | From the eval artifact's `runs/` folder (above); locally in `runs/` (and `runs/failing/` for failed ones) after running the app; for the deployed app, `node scripts/export-runs.mjs` (needs `MONGODB_URI` from the lead's `.env`) | Repo: everyone. Mongo: whoever has `.env` |
| **Service logs** (gateway + agent, JSON lines) | Gateway: one line per request (`method, route, status, ms, requestId, userId`). Agent: one `answer` line per answer (`ttftMs`, `searchMs`, `readMs`, `llmFirstTokenMs`, `costUsd`, `terminated`) plus any errors | `fly logs -a nivesh-lumina-agent` and `fly logs -a nivesh-lumina-gateway`, or fly.io → the app → **Monitoring** | Members of the lead's Fly org (the lead invites). Otherwise ask the lead for an excerpt by request id. Note: Fly members can also deploy and SSH into the agent, where the API keys are |
| **The trace in the app** | Every step of one answer as it happened: the search, each page read, memory recall, the deep-search plan and which sub-question each step served | On the live site, open an answer's **trace** panel | Anyone |
| **`/stats` and `/health`** | Today's answers, cache hit rate, first-token p95, cost, your deep searches left; which model, search provider and vector store are live | `curl -H 'x-user-id: <you>' https://nivesh-lumina-gateway.fly.dev/stats` and `curl https://nivesh-lumina-gateway.fly.dev/health` | Anyone |
| **Local dev logs** | The same JSON lines as Fly, on your machine | The terminal running `npm run dev` (needs `.env` from the lead) | Whoever runs it locally |

For task 1, the quickest path: download the latest `eval-results` artifact and ask Claude to
list `runs/` with each run's `terminated` value and tool sequence, then print the two you pick
in full.

## 1. The human gate: read two trajectories (P1)

A trajectory is the run log of one answer: every tool call, in order, with errors. Rule P1
says a person reads one that worked and one that failed, **every step**, and says what each
taught them. It cannot be automated, by design.

Ask Claude:

> List the run logs in `runs/` and `runs/failing/` with their `terminated` value and tool
> sequence. Print one successful run and one failing run in full, step by step.

**Worked example:** [`GATE5_REFERENCE.md`](GATE5_REFERENCE.md) shows two trajectories step by step and Claude's example notes, to compare yours against. Write your own; don't submit the example.

Real failing runs already exist in `runs/failing/`, for example the first answer ever
attempted, which failed because the OpenAI account had no credits (a provider exception →
`502`, `terminated: "error"`). Then answer, in your own words, for each run: what happened at
each step, why it ended the way it did, and what you would change or watch for. Paste the
request ids and your answers here:

- **Successful run** — request id: `req_e47345a8-17f`
  - What it taught me: The search came from the cache, so it was very fast (27 ms), and then the agent checked my saved memories. It tried to read five pages, but three of them failed: two were still loading after about 0.6 seconds, so the agent stopped waiting, and medium.com blocked the request with a 403 error. The agent still finished the answer using the two pages that did load. I learned that the agent drops slow pages on purpose so the first word shows up within the 2.5-second target. That makes answers fast, but it also means some good pages get skipped. The thing I would watch is that the answer was based on only two pages. If those two sources were weak, the answer would be weak too. I would think about requiring a minimum number of pages before answering, or waiting a little longer when too few pages have loaded.
- **Failing run** — request id: `req_muw6ad3gpel0ly`
  - What it taught me: In this run, every step worked: the web search and all four page reads succeeded. But the run still ended in an error. There was no error message in the trajectory, so I couldn't tell what went wrong just by reading it. The problem happened after the tools finished, when the model was supposed to write the answer. From the team's notes, I learned the very first answer failed because the OpenAI account had no credits. What went right is that the app showed an error (502) instead of a made-up answer, which follows the "fail loud" rule. What I would change: the model step should also be recorded in the trajectory with its error message, so a problem like this is easy to see. I would also make the health check confirm that each provider actually works, because it can say "ok" even when an account has no credits.

## 2. Deep search quality: better, or only longer? (E3)

Ask the same multi-part question at both depths on the live site (toggle Quick / Deep), or ask
Claude to run it against the gateway and put the two answers side by side. Then judge, as a
grader would:

- Is the deep answer *better* (more angles, more sources, clearer structure), or just longer?
- Are the sub-questions in the plan ones a person would have asked? Any that overlap or pad?

**Worked example:** [`DEEP_VS_QUICK_REFERENCE.md`](DEEP_VS_QUICK_REFERENCE.md) runs one question at both depths and gives Claude's example verdict, to compare yours against. Write your own; don't submit the example.

Question used: `What are the best places to see in LA?`
Verdict, in your words: ✅ recorded word for word in [`DEEP_VS_QUICK.md`](DEEP_VS_QUICK.md). In short: deep wins for real recommendations (more options, hidden gems); quick is better organised and more concise.

## 3. `DESIGN.md`: the design section, in the lead's own words

### What it is

`DESIGN.md` is a one-page description of how LUMINA is built: what the parts are and why they
are split that way. It is **not** documentation of the code. It answers five questions, one
heading each, a paragraph each (the questions are in `DESIGN.template.md`):

| Heading | The question |
|---|---|
| `## Components` | What are the pieces, and where does each run? Include things that are not services but hold state or make decisions (the jobs queue, the search cache, the run logs). |
| `## Responsibilities` | What is each piece the *only* one allowed to do? The exclusions matter most: which one holds the API keys, which one talks to the browser, which one decides a request is over its cap. |
| `## Communication` | How does each pair talk (HTTP, SSE, a Mongo collection polled by a worker), and what happens to a request in flight when the other side is down? |
| `## State` | What is stored where, and who owns it? What is the real record, and what is a cache you could delete? What happens to a document that is written but not yet searchable? |
| `## Trade-offs` | Three or four choices a reasonable engineer could have made differently, and what each cost. **At least one you are unsure about.** |

### How it is graded

- `eval/build-report.mjs` reads it **by those five headings** and renders it as the design
  section on `/evals`. Keep the headings exactly; a missing one shows as MISSING.
- A grader reads it as a stranger would, in the **Deploy & docs** row.
- It is also a **red line**: "the design section answers the five system-design questions in the
  learner's own words". The current text was drafted from Claude's recommendations, which the
  lead accepted. That is the risk this task removes.

### Exactly what is needed

1. **Make it true again.** The system changed after it was written:
   - *Components:* it says the jobs worker is "deployed as its own Fly process group". On Fly it
     is now a **second process on the agent's machine** (`deploy/start-agent.sh`), chosen to save
     cost (layout B).
   - *Trade-offs:* "A separate worker process instead of `worker_threads`… fails and scales on its
     own" no longer holds. The worker shares the agent's machine, so it does not scale separately,
     and LUMINA now **does** use worker threads, for page parsing.
   - *Not mentioned yet, and worth a sentence each:* page parsing moved to worker threads, because
     it blocked every answer's first token (PR #28); hard time limits on every outside call,
     because a stalled page once hung an answer for 5 minutes (PR #28, PR #24); one
     document source per page (PR #26).
2. **The "unsure" trade-off, in your words.** The current one is `gpt-4o-mini` for every step,
   including deep-search planning. An honest alternative from this build: staying on **one shared
   vCPU** to save ~$4/month, knowing it misses the 2.5 s first-token target when deployed. Pick the
   one you really are unsure about and say why in your own sentences.
3. **Read every paragraph and rewrite what you could not explain out loud.** Keep it specific to
   LUMINA, not the PRD. Each heading's paragraph should still answer its question above.

Claude can tell you what is true about the system (ask it to check any sentence against the
code), but the sentences are yours.

## 4. The video (60–90 s)

YouTube (unlisted is fine) or Loom. It must show, in order:

1. A quick question streaming in, with citations you can click.
2. The **same** question on **Deep**: the plan appears first, merged citations at the end.
3. A memory carrying into a new thread ("remember I prefer…", then a new thread that follows it).
4. A document question citing a page (upload a PDF to a Space, ask about it, see `file.pdf, p. N`).
5. `/stats` showing the deep run's cost and the remaining daily deep-search allowance.

Video URL: `________________________________`

## 5. Improve the planner (optional)

`planResearch()` in `backend/agent/src/deep.ts`. Sub-questions sometimes overlap or add filler
("compare with competitors"). Read several plans, adjust the prompt, and check the deep row
still passes: `node benchmark/bench.mjs` (deep sub-questions ≥ 3, deep/quick source ratio ≥ 2×).
Never lower a threshold in `benchmark/sla.json` to pass.

## 6. UI walkthrough (Phase 3)

On https://lumina-hazel-one.vercel.app: ask, click a citation, follow up in the same thread,
save and delete a memory, create a Space, upload a PDF, ask about it, run a deep search, check
`/stats`. Open an issue for anything broken or confusing (what you did, what you expected,
what happened).

## 7. Run the graded eval and publish the report (lead + Claude)

1. Run the six gates against the deployed gateway **on Linux** (`eval/eval.mjs` cannot start
   `npm` on Windows): a GitHub Actions workflow, or WSL. Deployed run logs come out of Mongo
   first: `node scripts/export-runs.mjs`.
2. With tasks 1, 2 and 4 done, assemble the page (on any machine):

   ```bash
   node eval/build-report.mjs --student "Nivesh Kannan Elangovanraaj" \
     --video <task 4 URL> --design DESIGN.md \
     --successful <task 1 id> --failing <task 1 id> \
     --successful-notes "<task 1 words>" --failing-notes "<task 1 words>" \
     --notes "gpt-4o-mini · tavily · Atlas M0 · Fly.io sjc" \
     --out reports/report.json
   ```

3. Copy it to `deploy/evals/report.json`, redeploy the gateway
   (`fly deploy . --config deploy/gateway.fly.toml --dockerfile deploy/gateway.Dockerfile`),
   and check `https://lumina-hazel-one.vercel.app/evals` renders it.

**Never hand-edit `report.json`**, and never put a number on the page that a run did not produce.

### Known result going in

Graded run 5 ([37557650906](https://github.com/nivesh22/lumina/actions/runs/37557650906), deployed app) passes
gates 0–4: every SLA target and all 22 checks; the builder scores it **85 / 85 automated**.
**Build the final report from that run's `eval-results` artifact** (download it into `reports/`
and `runs/`, step 2 above). First-token p95 passed with little margin (2,472 ms vs 2,500 ms),
so a fresh run can tip either way.
