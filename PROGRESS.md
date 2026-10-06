# PROGRESS.md: where LUMINA is right now

> Claude: this file is loaded at the start of every session (via CLAUDE.md). Tell your
> teammate where the project is before starting work, and update this file in the same PR
> whenever a step changes status. Open issues (`gh issue list`) show work in flight that is
> not merged yet; check them too, so two people never start the same step.
>
> Status: ✅ done · 🔨 in progress · ⛔ blocked · ⬜ not started

**Now:** Phases 1 (agent, steps 1–9) and 2 (gateway) are built and run locally. Next: Phase 3 checks in the UI, the Phase 4 full benchmark, then deploy (hosting not yet chosen). First-token speed is close to target (#9).
**Lead:** @nivesh22 · **Live UI:** https://lumina-hazel-one.vercel.app (no backend deployed yet)
**Last updated:** 2026-10-05

## Blockers and open decisions

- Branch protection on `main` needs the repo public or GitHub Pro (lead's decision). Until then,
  CLAUDE.md is the only thing stopping a direct push to `main`.

## Known issues

- First token, measured over 32 asks (half repeats, like the bench): median 1.8 s fresh / 0.55 s repeat, p95 2.56 s vs the 2.5 s target (#9). Re-measure on the real host.
- Source snippets sometimes quote page boilerplate instead of the relevant sentence.

## Phase 0: setup

| Step | Status | Owner | Notes |
|---|---|---|---|
| Install, `.env`, dev servers | ✅ | @nivesh22 | Each teammate needs `.env` from the lead, shared privately |
| Atlas M0 cluster + indexes | ✅ | @nivesh22 | All 3 search indexes queryable; the M0 limit is 3, so do not add more |
| `DESIGN.md` | ✅ | @nivesh22 | Draft; the "unsure" trade-off should be rewritten in the lead's own words |

## Phase 1: agent service (`backend/agent/`)

| # | Step | Status | Owner | Notes |
|---|---|---|---|---|
| 1 | Quick loop: `web_search` + `fetch_page`, SSE `trace → sources → token → done` | ✅ | @nivesh22 | Citation filter, caps, 502 on provider failure, run logs |
| 2 | Search cache: in-process LRU + `searchCache` (TTL) | ✅ | @nivesh22 | #7; time-sensitive queries bypass it; Mongo down → live search |
| 3 | Threads + messages; follow-ups see history | ✅ | @nivesh22 | #11; short follow-ups search with the previous question; model sees last 2 exchanges |
| 4 | Memory: `save_memory` / `recall_memory`, `GET`/`DELETE /memory` | ✅ | @nivesh22 | #13; recall runs in parallel with the search; bench's save → recall → delete scenario passes |
| 5 | Run log per answer | ✅ | @nivesh22 | `runs/` + `runs` collection; failed runs go in `runs/failing/` |
| 6 | Spaces + jobs worker (upload → indexed) | ✅ | @nivesh22 | #15; worker is its own process (`npm run dev` starts it); crash-tested; 202 ≈ 150–260 ms locally (Atlas is ~100 ms away) |
| 7 | Hybrid retrieval (vector + text, RRF) | ✅ | @nivesh22 | #17; recall@5 39/39 on the gold set; `auto` router thresholds in env |
| 8 | Deep search: plan, fan-out, merge, daily cap | ✅ | @nivesh22 | #21; on the bench's 4 questions: plan 1.9–2.4 s, 4.7–7.5× quick's sources, ~15 s, ~$0.03. **Plan quality can improve: good teammate task** |
| 9 | `/stats` | ✅ | @nivesh22 | #19; service-wide counts, per-user `deepToday`; reconciles exactly with answers' `done.costUsd` |

## Phase 2: gateway (`backend/gateway/`)

| Step | Status | Owner | Notes |
|---|---|---|---|
| Auth, validation, rate limit, SSE proxy, `/evals/report.json` | ✅ | @nivesh22 | #1; rate limit covers ask + upload only, so polling and the bench are unaffected |

## Phase 3: check it in the UI

| Step | Status | Owner |
|---|---|---|
| Cited answer, memory across threads, document page citation, quick vs deep | ⬜ | |

## Phase 4: measure

| Step | Status | Owner |
|---|---|---|
| `bench.mjs` exits 0 | 🔨 | @nivesh22 | Local run: 15/16 SLA + 21/22 checks; only miss is 202 accept p95 304 ms vs 300 (Atlas ~40–100 ms from home; expect < 100 ms deployed). See #23 |
| `quality/check.mjs .` ≤ 1 | ✅ | @nivesh22 | 0 errors; warnings A3 (fetch runs) and P2 (cohort precedents) |
| `eval/eval.mjs` six gates | ⬜ | |

## Phase 5: deploy

| Step | Status | Owner | Notes |
|---|---|---|---|
| UI on Vercel | ✅ | @nivesh22 | `npx vercel deploy --prod`; needs `VITE_API_URL` once the gateway is live |
| Agent on Fly.io (private) | ⬜ | | |
| Gateway on Fly.io (public) | ⬜ | | |

## Phase 6: submit

| Step | Status | Owner |
|---|---|---|
| `/fde-lumina-eval` against the deployed app, `/evals` renders | ⬜ | |
| 60–90 s video | ⬜ | |
