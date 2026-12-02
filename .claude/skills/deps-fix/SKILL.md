---
name: deps-fix
description: >-
  Fixes Dependabot alerts, npm audit findings and packages behind a major, under the user's control, the way Task 2.26
  did: read the alerts, check whether each vulnerable package is reachable here, propose a plan, wait for approval,
  update only what was approved, verify everything, and hand over the commit commands. Run on a task/* branch.
disable-model-invocation: true
allowed-tools: Bash(npm run deps:report), Bash(npm run deps:report -- --lock-diff), PowerShell(npm run deps:report), PowerShell(npm run deps:report -- --lock-diff)
---

# /deps-fix

The tool that fixes what `/site-health` reports (Task 2.29, `docs/plan.md`). `/site-health` only reports; this skill
changes `package.json` and `package-lock.json`, and only with the user's approval. Dependabot security-update PRs are
off on purpose: every update goes through a task branch, the tests, the user's review and the user's commit.

The data comes from `npm run deps:report` (`scripts/health/deps-report.ts`, read-only, unit-tested in
`tests/deps-report.test.ts`). It masks the token, the phone and any email address.

## Steps

### a. Preconditions

1. Run `npm run deps:report` once. It exits 1 when a precondition fails; that's expected, not a crash.
2. Read the **Preconditions** table:
   - **Branch** FAIL (not a `task/*` branch, e.g. `main`): stop, say why, and suggest
     `git switch -c task/<milestone>-<n>-<slug>`. Don't create the branch yourself.
   - **Working tree** FAIL: stop and say why (the update must be the only change on the branch).
   - **node_modules** FAIL (missing, or a direct dependency not installed or not at the lockfile's version): run
     `npm ci` (never `npm i`: it can change the lockfile), then run the report again. Without it, `npm outdated` and
     the tree can't be trusted (Task 2.32: a deleted `node_modules` gave "6 outdated" instead of 16).
3. If the run failed before printing the tables, show its error and stop.

### b. Gather

Show the **Sources** table and the summary as printed: open Dependabot alerts, open secret-scanning alerts (a count
only), `npm audit`, `npm outdated`, the dependency tree. A WARN line (a 403, no token, npm missing) doesn't stop the
rest: say which data is missing. An `npm outdated` line that says "npm couldn't check" or "can't be verified" means
the outdated list may be short (npm skips a package whose registry fetch failed): say so, and don't treat a missing
package as up to date. Its "What to do" line says what's next: `npm ci` first if `node_modules` isn't complete, and only
otherwise a rerun and then a registry check. A **GitHub advisories** line appears when an advisory is only in
`npm audit` with no version in its range: the report asked GitHub's advisory API for the fixed version. "Fixed in:
unknown" means nobody said there's no fix (for example, that lookup failed); only "no fix yet" means no fix was
released. Secret-scanning alerts are not something this skill fixes: point to Security → Secret
scanning and say the secret is rotated first.

### c. Analyze

For each row of **Findings**, give: package, chain (the path that pulls it in), severity, fixed version, and
**reachability** with a one-line reason. The report's scope hint (`dev-only` / `prod-dep`) is a starting point, not
the answer. Decide between:

- **dev-only**: only reached through devDependencies (lint, tests, `wrangler dev`, the CV scripts).
- **build-time only**: a dependency, but it only runs during `astro build`. The site is static: no SSR, no adapter, no
  server routes.
- **runtime on the site**: its code ships to visitors' browsers (in `dist/_astro/`, e.g. React in an island). Check
  `dist/` before saying so, and read the advisory: which function is vulnerable, and does this project call it?

Task 2.26 is the worked example: `astro`'s XSS needed dynamic tag names (none here), `@astrojs/node` isn't installed,
`minimatch` only ran in lint on our own globs, `undici` only ran in `wrangler dev`. Not reachable still gets fixed;
reachability sets the urgency and the risk.

Also list **Behind a major** (`npm outdated`) as its own section.

### d. Plan, then stop

1. A short table, one row per proposed change:

   | Package | Change | Closes | Risk |
   |---|---|---|---|

   Change is one of:
   - **Direct bump** to the first patched release (`pkg@x.y.z`), raising the `package.json` floor to it so a fresh
     resolve can't fall back to a vulnerable version.
   - **Lockfile-only refresh** (`npm update <pkg>`, that one package): for a transitive package whose fixed version is
     already inside **every** parent's range, so only `package-lock.json` changes. The report flags it
     `lockfile-only`, lists the parents' ranges under the table, and gives `npm update <pkg>` as **Install as**.
     Task 2.31 is the example: `cross-spawn` 7.1.2 was inside eslint's `^7.0.6`.
   - **Parent bump**: an in-major bump of the direct dependency that pulls the fixed version in (npm audit's "via").
   - **Override** (`overrides` in `package.json`): the last resort. Only when no lockfile-only refresh and no in-major
     bump of a direct dependency brings the fix.
   - **No change**, with the reason (no fix released yet, not reachable and the fix needs a major, …).

   Before proposing an override, check whether the fixed version is inside every parent's range: the
   `lockfile-only` flag, or, if the report couldn't tell (no flag and no "Fixed in"), each parent's range in
   `package-lock.json`. If it is, propose the lockfile-only refresh instead.
2. List **major bumps** in their own table, and **overrides** in their own table.
3. Ask with AskUserQuestion (question tabs): one tab for the in-major changes, then one tab per major bump and one per
   override. Each major and each override needs its own explicit yes. Don't apply anything until the user answers.

### e. Apply only what was approved

1. Use the report's **Install as** command for a direct dependency. It keeps the version style `package.json` already
   uses: an exact pin stays exact (`npm install --save-exact pkg@x.y.z`), a caret stays a caret
   (`npm install pkg@x.y.z`). If it says `ask` (a tilde or another range), ask the user how to write it. Never change
   a pinned version to a range, or a range to a pin, without asking.
2. An approved lockfile-only refresh: `npm update <pkg>` for exactly that one package, never a bare `npm update`. Then
   check that `package.json` didn't change (`git diff --stat package.json` prints nothing). If it changed, stop, show
   the diff and ask: it's no longer lockfile-only.
3. An approved override: add it to `overrides` in `package.json` with the Edit tool, then `npm install`.
4. Then `npm ci`, to confirm the lockfile installs cleanly.
5. Run `npm run deps:report -- --lock-diff` (HEAD's lockfile against the new one). If it says STOP (a new package, or
   a second copy of one, like the duplicate `vite` in 2.26): stop. For each, show name, version, why it came in
   (`npm ls <name>`) and its size (`npm view <name>@<version> dist.unpackedSize`), and ask. Hard rule 5: no new
   dependency without asking. An approved one goes in `docs/plan.md`, "New dependencies introduced by this plan".

### f. Verify

Run in this order, each only after the previous one passed:

1. `npm audit`
2. `npm run build`
3. `npm run doodle:build`
4. `npm run check`
5. `npm test`
6. `npm run test:e2e`
7. `npm run test:e2e:linux` (Docker Desktop must be running)
8. `npm run health`

If one fails: stop. Show the error, and propose options (a different version, a parent bump, leaving that package for
now, or a source change). Don't change source code to make a bump pass without asking first.

### g. Report

- Before and after: open alerts, `npm audit` counts by severity, and each changed package's version.
- Test counts: `npm test` and e2e (Windows and Linux), old → new.
- `git status`.
- A `docs/plan.md` entry for the work (what changed and why, reachability, before/after), written with the Edit tool.
- An explicit `git add` list: normally `package.json`, `package-lock.json` and `docs/plan.md` only.
- The commit message for cmd: `git commit -m "fix: subject" -m "One line." -m "Another line."`, one line per `-m`, no
  `>` character anywhere, no Co-Authored-By or other AI trailer. Then the branch and PR steps from CLAUDE.md ("How to
  work"). Stop there.

## Rules

- **Never** commit, push, open or merge PRs, dismiss or reopen alerts, or change GitHub settings. Never run `git add`.
- **Never add a new dependency.** Only update or override packages that are already in the tree. A new package that
  an approved update brings in is a question for the user (step e.5).
- Never run `npm audit fix` or `npm update`: they change more than what was approved. **One scoped exception:**
  `npm update <pkg>` for a single package whose fix is inside every parent's range (`lockfile-only`), after the user
  approved that row, followed by the `package.json` check, `npm ci` and `--lock-diff` (step e.2, e.4, e.5).
- Overrides stay the last resort, each with its own yes.
- Never print a token, the `CV_PHONE` value or the email address, and don't read `.env`.
- Never change source code, configs or tests to make an update pass without asking first.
- If a check fails after an update, stop, show the error and propose options. Don't retry blindly.
- This skill doesn't run `/site-health` at the start; step f runs `npm run health` at the end.
