# GRADING.md: the rubric, where we stand, and feedback

## Expected score: 85 / 85 automated, + up to 15 manual

| | Points | Source |
|---|---|---|
| **Automated** | **85 / 85** | `eval/build-report.mjs`, run on graded run 5's results ([37557650906](https://github.com/nivesh22/lumina/actions/runs/37557650906), deployed app, 2026-10-07): **gates 0–4 all pass** |
| **Manual** | **0–15** | Deep search quality, human gate, deploy & docs: a grader awards these; they depend on [`SUBMISSION_TASKS.md`](SUBMISSION_TASKS.md) tasks 1–4 |
| **If every manual row is earned** | **100 / 100** | |

> Computed, not estimated: Claude ran the builder on that run's `eval-results` artifact.
> **Use run 37557650906's artifact for the final report.** First-token p95 passed with little
> margin (2,472 ms vs 2,500 ms); a re-run can tip either way on OpenAI latency.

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
Latest: run [37557650906](https://github.com/nivesh22/lumina/actions/runs/37557650906) (2026-10-07, graded run 5): **gates 0–4 pass**; every SLA target and all 22 checks; gate 5 is the human gate. Earlier: [1](https://github.com/nivesh22/lumina/actions/runs/37551300944), [2](https://github.com/nivesh22/lumina/actions/runs/37552957500), [3](https://github.com/nivesh22/lumina/actions/runs/37554091352), [4](https://github.com/nivesh22/lumina/actions/runs/37556916352) (stopped at gate 2).
**Logs and results** (eval artifact, trajectories, Fly logs, trace, `/stats`): see [where to find them](SUBMISSION_TASKS.md#where-to-find-logs-trajectories-and-results).
**Evidence below** is from that graded run on the deployed app unless a row says "local"
(the last full local eval passed gates 1–4 on 2026-10-06).

## Automated rows (85 points)

| Row | Pts | What is checked | Status | Evidence | Owner | Feedback |
|---|---|---|---|---|---|---|
| UI lights up & contract | 10 | Every route returns the declared shape and status through the gateway (401, 404, 413, 429, 501, 502); `ask` streams `trace → sources → token → done`, sources before the first token | ✅ 10/10 | Contract probes 4/4; sources before first token 1.0; 413/429/502 tested in #1, #15, #23 | | |
| Search & cited answers | 20 | Citation grounding ≥ 0.95 against the fetched page; retrieval rate 1.0; pages fetched, not snippets; repeat query `searchCached: true` | ✅ 20/20 | Grounding 0.993, 0 dangling, error rate 0, cache hit rate 97.5 % | | |
| Memory | 10 | Preference saved in thread A changes thread B, trace shows `recall_memory`; listed; deleted and the effect disappears | ✅ 10/10 | Save, recall in a new thread, delete all pass. Was ❌ in run 1 (the model refused to save without sources); fixed in #44 by forcing `save_memory` on an explicit "remember this" | | |
| RAG over documents | 15 | `202` < 300 ms; indexed via the worker; `kind: doc` citation with a page; `auto` picks documents; recall@5 ≥ 0.70 | ✅ 15/15 | recall@5 1.0; 202 p95 258 ms; page locators; router picks docs; search during ingest 0.43× idle | | |
| Deep search | 15 | Plan (≥ 3 sub-questions) before any retrieval; every step and source tagged; contiguous numbering; ≥ 2× quick's sources; inside cost and time budget; cap + 1 → 429 with `resetsAt`; no quick run calls `plan_research` | ✅ 15/15 | Plan p95 2.1 s; 4.33× quick's sources (min); answer p95 11.5 s; $0.019; cap 429 ✅; no quick escalation. Was ❌ in run 1 (one run, 0 sources); fixed by the 2-vCPU agent (#44) | | |
| Performance & SLA | 10 | `bench.mjs` exits 0 (every SLA target) and `quality/check.mjs` has no error-severity failure | ✅ 10/10 | Every SLA target met: **first-token p95 2,472 ms** (≤ 2,500; little margin), grounding 1.0, 0 errors. History: 9.6 s → 4.6 s → 3.9 s → pass, via 2 vCPUs (#44), replacing failed page reads at once (#46), the snippet fallback (#48) and hedging the model's first token (#52) | @nivesh22 | Nivesh will take care of it. |
| Logging, tracing & stats | 5 | One `X-Request-Id` across gateway and agent logs; every failed tool call has an error string; `/stats` reconciles within 1 %; `/health` names model, provider, vector store | ✅ 5/5 | `statsReconciles`, `requestIdEchoed`, `healthNames` pass; A1 passes | | |

## Manual rows (15 points), judged by a person

| Row | Pts | What is checked | Status | What's needed | Owner | Feedback |
|---|---|---|---|---|---|---|
| Deep search quality | 5 | Same question at both depths: deep must be **better**, not longer (broader, sources quick missed, sub-questions a person would ask, no padding) | ✅ verdict in | Team's verdict: [`DEEP_VS_QUICK.md`](DEEP_VS_QUICK.md) ("What are the best places to see in LA?": deep preferred). Worked example to compare against: [`DEEP_VS_QUICK_REFERENCE.md`](DEEP_VS_QUICK_REFERENCE.md) (reference only). Known risk: the planner sometimes overlaps or pads sub-questions ([task 5](SUBMISSION_TASKS.md#5-improve-the-planner-optional)) | | |
| Human gate & answer quality | 5 | `/evals` shows one successful and one failing trajectory, every step, with what each taught us; grader samples five answers | ☐ | [Task 1](SUBMISSION_TASKS.md#1-the-human-gate-read-two-trajectories-p1). Worked example to compare against: [`GATE5_REFERENCE.md`](GATE5_REFERENCE.md) (reference only, not for submission) | | |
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

- **Automated (graded run 5):** 85 of 85, gates 0–4 pass on the deployed app.
- **Highest-value next steps:** the human tasks in SUBMISSION_TASKS.md (15 points and the
  design red line), then build the report from run 37557650906's artifact and publish `/evals`.

## Feedback log

Add a dated line: who, which row, what you think. Disagreement is welcome; it is how rows get
better.

| Date | Who | Row | Feedback |
|---|---|---|---|
| 2026-10-07 | @nivesh22 | Performance & SLA | Nivesh will take care of it. |
| 2026-10-10 | teammates | Deep search quality | Deep preferred for recommendations; "some repetition and it could be organised better" (see `DEEP_VS_QUICK.md`). |
| 2026-10-10 | teammates | Phase 3 UI walkthrough | Clicked through the app: nothing broken. |
