# GRADING.md: the rubric, where we stand, and feedback

> Source of truth for the rows and points: [`eval/rubric.json`](eval/rubric.json) (100 points:
> 85 automated, 15 manual). The final score is whatever `eval/build-report.mjs` computes from
> the **graded run against the deployed app**, never this file. This page tracks where we
> stand and collects feedback.
>
> Claude: update a row's status and evidence only from a real run (bench, eval, workflow),
> and say which run. Never mark a manual row done for a teammate; those are human work.
> Leave the Feedback cells and the feedback log to people.
>
> Status: ✅ passing · ⚠️ at risk / partial · ❌ failing · ☐ needs a person

**Graded run:** GitHub Actions "Graded eval" against `https://nivesh-lumina-gateway.fly.dev`.
Latest: run [37551300944](https://github.com/nivesh22/lumina/actions/runs/37551300944) (2026-10-07): **gates 0–3 pass, gate 4 fails** (SLA, deep, memory; details per row).
**Logs and results** (eval artifact, trajectories, Fly logs, trace, `/stats`): see [where to find them](SUBMISSION_TASKS.md#where-to-find-logs-trajectories-and-results).
**Evidence below** is from that graded run on the deployed app unless a row says "local"
(the last full local eval passed gates 1–4 on 2026-10-06).

## Automated rows (85 points)

| Row | Pts | What is checked | Status | Evidence | Owner | Feedback |
|---|---|---|---|---|---|---|
| UI lights up & contract | 10 | Every route returns the declared shape and status through the gateway (401, 404, 413, 429, 501, 502); `ask` streams `trace → sources → token → done`, sources before the first token | ✅ | Contract probes 4/4; sources before first token 1.0; 413/429/502 tested in #1, #15, #23 | | |
| Search & cited answers | 20 | Citation grounding ≥ 0.95 against the fetched page; retrieval rate 1.0; pages fetched, not snippets; repeat query `searchCached: true` | ✅ | Grounding 1.0, 0 dangling, error rate 0, cache hit rate 50 % (target ≥ 50 %) | | |
| Memory | 10 | Preference saved in thread A changes thread B, trace shows `recall_memory`; listed; deleted and the effect disappears | ❌ deployed | `memorySaved` failed: every page read failed, and the model answered "I cannot remember preferences or facts without sources" instead of calling `save_memory`. Passes locally 3/3. **Code fix in progress**: an explicit "remember this" must save regardless of retrieval | | |
| RAG over documents | 15 | `202` < 300 ms; indexed via the worker; `kind: doc` citation with a page; `auto` picks documents; recall@5 ≥ 0.70 | ✅ | recall@5 1.0; 202 p95 160 ms; page locators; router picks docs; search during ingest 0.17× idle | | |
| Deep search | 15 | Plan (≥ 3 sub-questions) before any retrieval; every step and source tagged; contiguous numbering; ≥ 2× quick's sources; inside cost and time budget; cap + 1 → 429 with `resetsAt`; no quick run calls `plan_research` | ❌ deployed | Plan p95 2.3 s, answer p95 16.4 s, $0.033, cap 429 ✅, no quick escalation ✅. **But 1 of 4 runs got 0 sources** (all 16 page reads timed out or were refused), failing `deepReadsMore` (0×) and `deepAttribution`. Cause: the single vCPU queues every page behind one parse worker. Same root cause as Performance & SLA | | |
| Performance & SLA | 10 | `bench.mjs` exits 0 (every SLA target) and `quality/check.mjs` has no error-severity failure | ❌ deployed | **TTFT p95 9.6 s vs 2.5 s** under the full bench (4.3 s on the smoke run). Every other SLA target met; quality check 0 errors. Local: every target met. Cause: one shared vCPU, page parsing is CPU-bound. Fix: 2-vCPU agent (~+$4/month) | @nivesh22 | Nivesh will take care of it. |
| Logging, tracing & stats | 5 | One `X-Request-Id` across gateway and agent logs; every failed tool call has an error string; `/stats` reconciles within 1 %; `/health` names model, provider, vector store | ✅ | `statsReconciles`, `requestIdEchoed`, `healthNames` pass; A1 passes | | |

## Manual rows (15 points), judged by a person

| Row | Pts | What is checked | Status | What's needed | Owner | Feedback |
|---|---|---|---|---|---|---|
| Deep search quality | 5 | Same question at both depths: deep must be **better**, not longer (broader, sources quick missed, sub-questions a person would ask, no padding) | ☐ ⚠️ | [Task 2](SUBMISSION_TASKS.md#2-deep-search-quality-better-or-only-longer-e3). Known risk: the planner sometimes overlaps or pads sub-questions ([task 5](SUBMISSION_TASKS.md#5-improve-the-planner-optional)) | | |
| Human gate & answer quality | 5 | `/evals` shows one successful and one failing trajectory, every step, with what each taught us; grader samples five answers | ☐ | [Task 1](SUBMISSION_TASKS.md#1-the-human-gate-read-two-trajectories-p1) | | |
| Deploy & docs | 5 | UI on Vercel with `/evals` from this run; services on Fly/Vercel against Atlas; agent not publicly reachable; no key reachable from the browser; design section and run notes render | ⚠️ | Deployed ✅, agent private ✅ (no IPs), no secrets in the UI bundle ✅. Still to do: `/evals` report ([task 7](SUBMISSION_TASKS.md#7-run-the-graded-eval-and-publish-the-report-lead--claude)), `DESIGN.md` in the lead's words ([task 3](SUBMISSION_TASKS.md#3-designmd-the-design-section-in-the-leads-own-words)), video ([task 4](SUBMISSION_TASKS.md#4-the-video-6090-s)) | | |

## Red lines (any one is an automatic flag)

| Red line | Status | Evidence |
|---|---|---|
| No secret reachable from the deployed app (client JS, endpoints) | ✅ | UI bundle scanned: no keys, URIs or secrets; keys live only in the agent's Fly secrets; the agent has no public address |
| Provided `web/`, `packages/contract/`, `benchmark/`, `eval/`, `quality/` unmodified | ✅ | `git diff starter-kit -- web packages/contract benchmark eval quality scripts` is empty, checked on every PR |
| No fabricated citation in the bench sample (E2) | ✅ | 0 dangling citations in every bench run; the citation filter drops any `[n]` not in the sources |
| No 2xx answer on a provider exception (A1) | ✅ | Provider failure → 502 before the stream, SSE `error` event after it; tested (no OpenAI credits, Mongo outage) |
| No capped run reported as `done` (A2) | ✅ | `terminated` is set at the call site (`cap` / `error` / `done`); A2 passes |
| `plan_research` never called from a quick search (R2) | ✅ | Not in the quick gear's toolbelt at all; bench `quickNeverEscalates` passes |
| Design section answers the five questions in the learner's own words | ⚠️ | `DESIGN.md` was drafted from Claude's recommendations, and two paragraphs are now out of date: see [task 3](SUBMISSION_TASKS.md#3-designmd-the-design-section-in-the-leads-own-words) |

## Stretch bonus (+5 each, none attempted yet)

| Bonus | Pts | Notes |
|---|---|---|
| New rule with a real precedent | +5 | Strong candidates from this build: "never trust `AbortSignal.any()` / `AbortSignal.timeout()` to cancel a fetch" (an answer hung 5 min, #27) and "bound every DB call" (#23) |
| Sub-questions as parallel isolated subagents | +5 | Sub-questions already run in parallel; would need isolated contexts and a trace tree |
| Semantic answer cache with a freshness guard | +5 | Not started |

## Where we stand

- **Automated (graded run):** 50 of 85 pass outright (contract 10, search 20, RAG 15, logging 5).
  Memory (10) has a code fix in progress; Deep search (15) and Performance & SLA (10) both
  trace to the single vCPU. Owner of Performance & SLA: @nivesh22.
- **Highest-value next steps:** (1) the memory fix (10 points, code); (2) the 2-vCPU agent, now
  worth up to 25 points (Deep search 15 + Performance & SLA 10) for ~$2 over two weeks, owner
  @nivesh22; (3) the human tasks (15 points and the design red line).

## Feedback log

Add a dated line: who, which row, what you think. Disagreement is welcome; it is how rows get
better.

| Date | Who | Row | Feedback |
|---|---|---|---|
| 2026-10-07 | @nivesh22 | Performance & SLA | Nivesh will take care of it. |
