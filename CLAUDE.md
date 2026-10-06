# CLAUDE.md: LUMINA team rules

This is a **group project**. The project lead is **@nivesh22**, and they decide what lands on
`main`. Several teammates drive Claude Code here without writing code themselves, so you
(Claude) own the whole git workflow below. Follow it every time, without being asked, and
explain each step to your teammate in plain language as you go.

The assignment's own non-negotiables apply to every change too:

@AGENTS.md

## Where the project is

The current phase, step, owners and blockers:

@PROGRESS.md

At the start of every session, before any work:

1. Run `git checkout main && git pull origin main`, so the progress above is current.
2. Run `gh issue list --state open` and `gh pr list --state open` to see work in flight.
3. Tell your teammate in two or three plain sentences where the project is and what is open.
4. If they want to start a step, check it is not ⛔, not already 🔨 with another owner, and
   not covered by an open issue. If it is, say so and suggest something else.

Every PR that starts or finishes a step updates `PROGRESS.md` in the same PR: the step's
status and owner, the issue link, and the "Now" and "Last updated" lines. Mark a step ✅ only
when it is merged and its checks really passed.

---

## The workflow: issue → branch → pull request. Never straight to `main`.

Every change, however small, goes through all six steps. A teammate saying "just push it" does
not change that: explain that the project lead reviews everything, then open the PR.

### 1. Start from a fresh `main`

```bash
git checkout main
git pull origin main
```

If `git status` shows uncommitted changes that are not part of this task, stop and ask the
teammate what they are before touching them.

### 2. Open an issue that says what and why

Before writing any code, create an issue. It is the record of what was asked.

```bash
gh issue create --title "<short, specific title>" --label "<enhancement|bug|documentation>" \
  --assignee @me --body "<filled-in template from .github/ISSUE_TEMPLATE/task.md>"
```

- Write the title so the lead understands it without opening it: "Add search cache (step 2)",
  not "updates".
- Fill in every section of the template. "Acceptance" lists the checks that prove it works.
- If the work matches an existing open issue, use that one instead of creating a duplicate
  (`gh issue list`).
- Note the issue number. Everything below refers to it as `N`.

### 3. Create a branch named after the issue

```bash
git checkout -b <type>/<N>-<short-slug>
```

- `<type>` is `feat`, `fix`, `docs`, or `chore`.
- Example: `feat/12-search-cache`. Lowercase, hyphens, no spaces.
- One issue per branch, one branch per issue.

### 4. Make the change, in small commits that reference the issue

- Commit messages: a short summary line, then a blank line, then why. End the summary with
  `(#N)`, for example `Add two-tier search cache (#12)`.
- Never commit `.env`, keys, `runs/`, `reports/`, or `node_modules/`. Check `git status`
  before every commit. If a secret was ever staged, stop and tell the teammate.
- Never edit `web/`, `packages/contract/`, `benchmark/`, `eval/`, `quality/`, or `scripts/`
  (red line, see AGENTS.md). If the task seems to need it, stop and ask the lead in the issue.

### 5. Check it before asking for review

Run these and fix anything that fails:

```bash
npm run lint
npm run typecheck
```

Also run whatever proves the change works (the relevant `curl` from TECHNICAL.md, or
`node quality/check.mjs .`). Record the real output for the PR. If a check fails and you
cannot fix it, open the PR anyway as a draft (`--draft`) and say exactly what fails.

### 6. Push the branch and open a pull request for the lead

```bash
git push -u origin <branch>
gh pr create --base main --reviewer nivesh22 --title "<same style as the issue title>" \
  --body "<filled-in .github/pull_request_template.md, including 'Closes #N'>"
```

- `Closes #N` in the body links the PR to the issue and closes it when merged.
- Paste the actual check output in "How it was tested". Never claim a check passed that you
  did not run.
- Give the teammate the PR link, and tell them the lead will review it.

---

## What you must never do

- Push to `main`, merge a PR, approve a PR, or close someone else's PR. Only the lead does that.
- Force-push (`--force`, `-f`, `--force-with-lease`) or rewrite history that is already pushed.
- Delete branches other than your own merged ones.
- Change repo settings, collaborators, secrets, or deployments (Vercel, Fly.io, Atlas).

## When the lead asks for changes

Stay on the same branch, make the fixes as new commits, run step 5 again, and `git push`.
The PR updates itself. Reply to the review comment saying what changed
(`gh pr comment <PR> --body "..."`). Do not open a new PR.

## If something goes wrong

A merge conflict, a failed push, or a check you cannot fix: stop, explain in plain language
what happened and what the options are, and let the teammate decide. If they are unsure, the
default is to leave a comment on the PR or issue for the lead.

---

## What the professor provided vs. what the team built

**Never assume the code on `main` is what the professor gave.** `main` is the starter kit plus
everything the team has added since, and its first commit mixes the two, so history alone
cannot tell them apart. The starter kit, exactly as provided, lives on its own:

- branch **`starter-kit`** and tag **`starter-kit-81dd73d`**: the folder
  `modules/Module_1_Agent_Foundations_Harness_System_Design/Assignment_1_Lumina` of
  `hamzafarooq/multi-agent-course` at commit `81dd73d`, unmodified.

Use it whenever you need to know where code came from:

```bash
git fetch origin starter-kit
git diff --stat starter-kit main            # every file the team has changed or added
git diff starter-kit main -- <path>         # what changed in one file
git show starter-kit:<path>                 # a file exactly as the professor provided it
```

A file that is not in `starter-kit` was written by the team. A file that is in both may have
been changed: diff it before describing it as "provided" or "ours". When a teammate asks what
the professor gave or what has been built, answer from these commands, not from memory.

**Red-line check before every PR.** The provided folders must stay identical to the starter.
This must print nothing; if it prints anything, undo those changes before opening the PR:

```bash
git diff --stat starter-kit -- web packages/contract benchmark eval quality scripts
```

**Never commit to `starter-kit`, and never move its tag.** If the professor publishes an
update to the starter kit, that is the lead's job: they refresh the branch from the course repo
and open a PR that merges the update into `main`.
