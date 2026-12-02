---
name: site-health
description: >-
  Read-only health report for the site, its GitHub repo and CI: local repo state, node_modules, Node, npm audit/outdated, GitHub
  security alerts, deploy.yml runs and the daily build, the watchdog, the 60-day rule, anonymous public visibility of
  the profile and repo, repo settings, the live site, and open [daily build] issues. Prints OK / WARN / FAIL per check.
disable-model-invocation: true
allowed-tools: Bash(npm run health), PowerShell(npm run health)
---

# /site-health

A read-only check of everything that can silently break this site (Task 2.28, `docs/plan.md`). It was prompted by
2026-11-28, when GitHub's anti-spam system flagged the account: logged in, everything looked normal, but the profile
and repo were 404 to logged-out visitors, PRs started no workflows, and the Actions API showed 0 runs. The checks and
their OK / WARN / FAIL rules live in `scripts/health/site-health.ts` (unit-tested in `tests/site-health.test.ts`).

## Steps

1. Run `npm run health` once, from the repo root. It exits 1 when any check is FAIL; that's expected, not a crash.
2. Show the report exactly as printed: the table, the summary line, and the "What to do" list. Don't add checks,
   reword lines, drop WARN lines, or soften a FAIL. If the run failed before printing a table, show its error message
   and stop.
3. After the report, offer to run `npm run test:live` (the read-only smoke run against the deployed site). Don't run
   it unless the user says yes.

## Rules

- **Read-only.** This skill checks and reports, nothing else. Never fix anything, edit or create files, install
  packages, run `git add` / `commit` / `push` / `fetch` / `pull`, open or close issues or PRs, trigger, enable or
  disable workflows, or call any GitHub endpoint that writes. The "What to do" lines are for the user to act on.
- Don't replace a failed check with your own `gh` or `curl` commands. The public-visibility checks must stay
  anonymous: `gh` is logged in, so it can't see what a logged-out visitor sees.
- Never print a token, the `CV_PHONE` value, or the email address. The script masks them (`[token]`, `[phone]`,
  `[email]`). Keep them masked, and don't read `.env`.
