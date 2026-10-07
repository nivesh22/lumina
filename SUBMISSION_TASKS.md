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
| 1 | Read one successful and one failing trajectory end to end | Gate 5 / rule P1 (human gate, 5 pts) | | ⬜ |
| 2 | Judge deep vs quick on one question: better, or only longer? | Deep search quality (5 pts, manual) | | ⬜ |
| 3 | Rewrite the "unsure" trade-off in `DESIGN.md` in your own words | Design section on `/evals` | @nivesh22 | ⬜ |
| 4 | Record the 60–90 s video | Deploy & docs row | | ⬜ |
| 5 | Improve the deep-search planner prompt (optional, raises task 2's score) | Deep search quality | | ⬜ |
| 6 | Click through every feature in the UI and report bugs (Phase 3) | — | | ⬜ |
| 7 | Run the graded eval, assemble and publish `report.json` | All automated rows | @nivesh22 | ⬜ |

---

## 1. The human gate: read two trajectories (P1)

A trajectory is the run log of one answer: every tool call, in order, with errors. Rule P1
says a person reads one that worked and one that failed, **every step**, and says what each
taught them. It cannot be automated, by design.

Ask Claude:

> List the run logs in `runs/` and `runs/failing/` with their `terminated` value and tool
> sequence. Print one successful run and one failing run in full, step by step.

Real failing runs already exist in `runs/failing/`, for example the first answer ever
attempted, which failed because the OpenAI account had no credits (a provider exception →
`502`, `terminated: "error"`). Then answer, in your own words, for each run: what happened at
each step, why it ended the way it did, and what you would change or watch for. Paste the
request ids and your answers here:

- **Successful run** — request id: `____________`
  - What it taught me:
- **Failing run** — request id: `____________`
  - What it taught me:

## 2. Deep search quality: better, or only longer? (E3)

Ask the same multi-part question at both depths on the live site (toggle Quick / Deep), or ask
Claude to run it against the gateway and put the two answers side by side. Then judge, as a
grader would:

- Is the deep answer *better* (more angles, more sources, clearer structure), or just longer?
- Are the sub-questions in the plan ones a person would have asked? Any that overlap or pad?

Question used: `________________________________`
Verdict, in your words:

## 3. `DESIGN.md`: the unsure trade-off

The last trade-off in `DESIGN.md` ("`gpt-4o-mini` for every step… the one I am unsure about")
was drafted from Claude's recommendations. Rewrite it, and anything else you could not explain
out loud, in your own words. The page parses `DESIGN.md` by its five headings: keep them.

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

Accepted by the lead (2026-10-06): the deployed first-token p95 misses its target (4.3 s vs
2.5 s on the smoke run). The agent machine has one shared vCPU and page parsing is CPU-bound.
Everything else passes. Fix if wanted: resize the agent to shared-cpu-2x (~+$4/month).
