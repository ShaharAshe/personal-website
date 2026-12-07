# Portfolio Site — Task List

> Source of truth for what's done and what's next. Update checkboxes as tasks complete. Full
> reasoning behind each decision lives in `design-doc.md`; this file is the execution plan.

## Context

Starting from a design doc (`docs/design-doc.md`, decisions final) plus `CLAUDE.md`, `.claude/rules/*`,
`src/data/resume.yaml`, and `scripts/cv/create_cv.js`. No code exists yet — not even a git repo or
`package.json`. The goal of this plan is to sequence the build so the riskiest, hardest-to-debug-later
pieces (resume→PDF pipeline, GitHub project fetch, Cloudflare CI/CD) are proven working — in CI, not
just locally — before any real page is built. Everything else follows design-doc §16's phase structure
(Prep → MVP → Depth → Launch).

Reality check performed before this plan:
- Node v22.22.2, git 2.45.1, gh 2.96.0 (authenticated as `ShaharAshe`) are installed locally (Windows).
  LibreOffice will be installed locally before Task 1.2.
- Current GitHub repos confirm design-doc §6.5 exactly: `log-analytics-platform`, `NeetCode`,
  `project_euler` have no description; none of the 7 repos have any `portfolio-*` topic yet.
- Latest stable Astro is 7.4.x. Tailwind integration for Astro today is the `@tailwindcss/vite` Vite
  plugin (CSS-first config, no `tailwind.config.js`) — `@astrojs/tailwind` is legacy/v3-only.
- A static Astro site needs **no** `@astrojs/cloudflare` adapter — only once a server-rendered route
  (the contact form, Phase 2) is added.

## Doc corrections

- [x] `docs/design-doc.md` §14: `wrangler.toml` → `wrangler.jsonc` (current Cloudflare convention).
- [x] `docs/design-doc.md` §14: `src/content/config.ts` → `src/content.config.ts` (correct Astro 5+/7 location).
- [x] `docs/design-doc.md` §7.5/§13.3: add the CI font-fidelity detail — the published PDF is built on
      `ubuntu-24.04` with `libreoffice-writer` + `fonts-liberation`, verified via `fc-match Arial`
      resolving to Liberation Sans; this is the only PDF that ever gets published.
- [x] `docs/design-doc.md` §13.3: replace the "every PR gets a preview deployment" line with "PRs and
      other branches run build + check only; no preview deployments for now".

## Decisions locked in during planning

- Lint/format: ESLint + `typescript-eslint` + `eslint-plugin-astro`, plus Prettier +
  `prettier-plugin-astro` + `prettier-plugin-tailwindcss`.
- PDF page-count check: ~~`pdf-lib`~~ `pdf-parse` (changed in Task 1.2, also used for the phone-text check in 1.4).
- GitHub repo metadata fixes (descriptions, `portfolio-*` topics, README typo) — user does these
  themselves, outside Claude Code, before Milestone 2 Task 2.8 needs real data.
- Milestone 1 includes an early, CI-only deploy spike: scaffold → `npm run cv` → deploy to Cloudflare,
  all through GitHub Actions, so `/resume.pdf` is live from day one — and by the time that pipeline
  first runs, `npm run check` (Task 1.4) is already the real site-checks command, not a stub.
- **Phone check** (`npm run check`) scans only site-rendered files under `dist/` — `.html`, `.js`,
  `.json`, `.xml`, `.txt` — and explicitly excludes the resume `.pdf`/`.docx`, which are supposed to
  contain the phone number.
- **Phone matching rule** (all phone checks, `scripts/checks/phone.ts`): the phone is found by the
  **last 9 digits** of `CV_PHONE`, with separators (spaces, `-`, `.`, `(`, `)`) allowed between digits.
  `CV_PHONE` is stored in international form (`+972 …`), but a leak is just as likely in the local
  Israeli form (`0XX-…`); matching the last 9 digits catches both, whichever form either side uses, and
  tolerates PDF text extracted with spaces between characters. A `CV_PHONE` with fewer than 9 digits is
  a config error. Check output never prints the value or the matching line, only `file:line`.
- **PDF font fidelity**: CI runs on `ubuntu-24.04` (pinned, not `ubuntu-latest`), installs
  `libreoffice-writer` + `fonts-liberation`, and the job fails if `fc-match Arial` doesn't resolve to
  Liberation Sans. The CI-built PDF is the only one ever published. Locally-built PDFs (real Arial, on
  Windows) are previews only, for checking content/layout, not the shipped artifact.
- **Local `soffice` resolution** (used by `npm run cv`, Windows): `SOFFICE_PATH` env var → default
  Windows install path (`C:\Program Files\LibreOffice\program\soffice.exe`) → plain `soffice` (relies on
  PATH — this is the branch CI uses). User installs LibreOffice locally before Task 1.2.
- Content collections live in `src/content.config.ts` (Astro 5+/7 convention), not
  `src/content/config.ts`.
- **Deploy only from `main`.** PRs and other branches run `build` + `check` only — no deploy, no
  preview URL for now.
- The `/resume` page and the homepage Contact section both render the email via the same client-side
  `CopyEmail` component (`src/components/CopyEmail.astro`, an Astro component with a small script, not a
  React island; changed in 2.9) — nowhere does the email appear as plain text in built HTML.
- JSON-LD `Person` schema (Task 2.13) is built from `resume.yaml` but **excludes `email` and `phone`
  entirely** — it's for SEO rich results, not a contact-harvesting surface.
- Node version pinned via `.nvmrc` (`22`) + `package.json` `engines.node`, so CI matches local exactly.
- Milestone 3: for Tasks 3.1 (Log Analytics Platform page) and 3.2 (case study), **the user drafts the
  actual text**; Claude Code builds the layout, MDX wiring, and (for 3.1) the SVG diagram around it.
- **Theme (changed in Task 2.2, replaces "dark by default"):** a first-time visitor gets their OS setting
  (`prefers-color-scheme`, dark if none reported). Once they use the toggle (Task 2.3), their choice is
  saved in `localStorage` under the key **`theme`** (`"light"` | `"dark"`, defined in `src/lib/theme.ts`)
  and wins from then on. Any other stored value, or blocked storage, is ignored → OS setting.
- GitHub disables scheduled workflows after 60 days with no repository activity. Regular commits/PRs
  prevent that; if it does get disabled, re-enabling requires a manual click — Actions tab → select the
  workflow → "Enable workflow" banner. A `workflow_dispatch` run or a push does not auto-reinstate a
  disabled schedule. Since Task 2.27 (4.2b), a watchdog workflow (`.github/workflows/daily-build-watch.yml`)
  opens a reminder issue, which @mentions the owner, after 45 days without a commit on `main` or as soon as
  `deploy.yml` isn't active.

## Things the user needs to do themselves (and when)

| # | Action | Needed by |
|---|---|---|
| 1 | Install LibreOffice locally (24.2+) | Before Milestone 1, Task 1.2 |
| 2 | Add descriptions to `log-analytics-platform`, `NeetCode`, `project_euler`; add `portfolio-*` topics per §6.5; fix "About As"→"About Us" typo in `scam-reporting-app` README | Before Milestone 2, Task 2.8. **Done**: descriptions and `portfolio-*` topics verified from `projects.json` in Task 2.8; README typo fixed (user) |
| 3 | Create a free Cloudflare account | Milestone 1, Task 1.5 |
| 4 | Create a Cloudflare API token (Workers deploy scope) and the account ID; add both as GitHub Actions secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) | Milestone 1, Task 1.5 |
| 5 | Enable Cloudflare Web Analytics on the site once it has a URL, grab the beacon token | Milestone 2, Task 2.15. **Done**: site added for the workers.dev URL (manual JS snippet); token in `src/lib/analytics.ts` |
| 6 | Decide/approve the OG image design (or approve a simple generated placeholder) | Milestone 2, Task 2.13. **Done**: name + title + tagline, generated from `resume.yaml` (approved in 2.13's plan) |
| 7 | Draft the real content: Log Analytics Platform architecture + narrative, and the table-migration case study narrative (checked against §12 confidentiality) | Milestone 3, Tasks 3.1–3.2. **Not needed for now:** 3.1–3.2 deferred (user, 2026-11-30: no project pages for now) |
| 8 | Decide contact-form email provider: Cloudflare Email Routing vs Resend; provide its secret/API key as a Cloudflare secret | Milestone 3, Task 3.3 |
| 9 | Choose and purchase the domain via Cloudflare Registrar | Milestone 4, Task 4.1. **Done (user, 2026-11-30; recorded in 2.30):** `shaharasher.com`, bought at Cloudflare Registrar. Auto-renew on (renews on 2027-10-31), WHOIS redaction on, DNSSEC enabled (pending at the time), the zone shows as Active. No DNS records added and nothing connected to the Worker yet: that's 4.2 |
| 10 | Create a local `.env` (from `.env.example`) with your real `CV_PHONE`; add `CV_PHONE` as a GitHub Actions secret | Before Milestone 1, Task 1.2 (local), and Task 1.5 (CI secret) |
| 11 | Before making the repo public: delete the stale remote branch `ci/deploy`; then change the repo visibility to public | Task 2.16 (user decision in 2.5: make it public once the MVP is live; the pre-commit hook from 2.4c is already in place). `ci/deploy` is already gone (checked in 2.16). **Unblocked (2.24):** #13 and #14 are decided and the pre-public audit is done; nothing else waits. **Done (user, 2026-11-26; recorded in 2.27):** `gh repo edit --visibility public`, verified PUBLIC |
| 12 | Right after making it public: enable secret scanning + push protection and Dependabot alerts; confirm the `main` ruleset from Task 2.17 now shows as enforced (created by the user in 2.17: a PR is required, the `build` check must pass, the branch must be up to date, and force pushes and deletion are blocked; this deliberately reverses the earlier "no required PRs, no required status checks" wording, since direct pushes to `main` are no longer the workflow); check that PRs from forks need approval before they run Actions (Settings → Actions → General) | Task 2.16 (right after #11). **Done (user, 2026-11-26, verified with `gh api`; recorded in 2.27):** Secret Protection (secret scanning) and push protection on; Dependabot alerts on, Dependabot security-update PRs off on purpose (fixes go through tasks, as in 2.26); the `protect-main` ruleset is Active and enforced (restrict deletions, require a PR, require the `build` check with up-to-date branches, block force pushes); fork PR workflows need approval for all external contributors; workflow permissions are read-only, and Actions can't create or approve PRs |
| 13 | Email privacy: git now uses the GitHub noreply address for new commits (set on 2026-11-02; GitHub Settings → Emails: keep email private and block command-line pushes that expose it are on). Decide whether to rewrite the existing commits' author email, and whether to switch `resume.yaml` to a `contact@<domain>` address first (see #14), before the repo goes public | Task 2.16 (before making the repo public, #11). Audit in 2.16: 23 of 37 commits (2026-10-17 to 2026-11-01) carry the personal address; it's also in `resume.yaml`'s history by design. No phone, no secrets. **Decided (user, 2026-11-25; recorded in 2.24): no history rewrite.** The old commits keep their author email. The same address is on the site, in `resume.yaml` and in the PDF on purpose, so a rewrite would hide nothing and would need a force push to `main`. New commits use the noreply address (since 2026-11-02). Once the repo is public, consider adding a repo link to the console greeting (F.1, `src/lib/console-greeting.ts`): done in 2.27 |
| 14 | Consider a `contact@<domain>` address via Cloudflare Email Routing for `resume.yaml` and the PDF, so the personal Gmail isn't public anywhere. If wanted before the repo goes public, buy the domain (#9) before going public (#11) | Milestone 4, Task 4.2. **Decided (user, 2026-11-25; recorded in 2.24): no `contact@<domain>`.** The site, `resume.yaml` and the PDF keep the real address (still never as plain text in `dist/` HTML; hard rule 8 unchanged). The only domain address planned is `security@<domain>` for F.6 |

## New dependencies introduced by this plan

(beyond what `create_cv.js` already needs: `docx`, `js-yaml`)

`astro`, `typescript`, `tailwindcss` + `@tailwindcss/vite`, `@astrojs/react` + `react` + `react-dom`,
`@astrojs/mdx` (moved from Task 2.4 to Task 3.1, where the first MDX page is written), ~~`@astrojs/sitemap`~~ (dropped in Task 2.13: a small `sitemap.xml` endpoint instead), `pdf-parse` (replaced `pdf-lib` in Task 1.2), `@types/js-yaml`
(dev), ~~`tsx`~~ (dropped in Task 1.2: Node 22 runs the `.ts` scripts natively), `eslint` + `typescript-eslint` +
`eslint-plugin-astro`, `prettier` + `prettier-plugin-astro` + `prettier-plugin-tailwindcss`,
`@astrojs/check` (added in Task 1.4, needed by `astro check`), `wrangler` (dev, added in Task 1.5 for the Cloudflare deploy), `@playwright/test` (dev, added in Task 2.3a for e2e tests and review screenshots), `fontkitten` (dev, added in Task 2.21 to read the JetBrains Mono glyph outlines for `public/favicon.svg`; already installed as Astro's own dependency). `@astrojs/cloudflare` is added
later, only in Milestone 3 when the contact form needs a server-rendered route. Transitive, approved in Task 2.26:
`@isaacs/nonrecursive-glob-match` (dev, via `minimatch` 11, which `eslint` 10.15 and `typescript-eslint` 8.73 require).

---

## Milestone 1 — Risky infrastructure first

- [x] **1.1 Scaffold the project** (archived: docs/plan-archive.md)

- [x] **1.2 Resume → Word → PDF pipeline, wired and checked** (archived: docs/plan-archive.md)

- [x] **1.3 GitHub project fetch script** (archived: docs/plan-archive.md)

- [x] **1.4 Site checks wired into `npm run check`** (archived: docs/plan-archive.md)

- [x] **1.5 CI/CD: GitHub Actions → Cloudflare, deployed empty** (archived: docs/plan-archive.md)

## Milestone 2 — MVP (design-doc §16 Phase 1, remainder)

- [x] **2.1 Design tokens + global stylesheet** (archived: docs/plan-archive.md)

- [x] **2.2 BaseLayout + no-flash theme script** (archived: docs/plan-archive.md)

- [x] **2.3 ThemeToggle (Astro component)** (archived: docs/plan-archive.md)

- [x] **2.3a Playwright end-to-end tests** (archived: docs/plan-archive.md)

- [x] **2.4 Data layer: resume, projects, project-page frontmatter** (archived: docs/plan-archive.md)

- [x] **2.4b Project README** (archived: docs/plan-archive.md)

- [x] **2.4c Pre-commit hook: block commits containing the phone** (archived: docs/plan-archive.md)

- [x] **2.5 Hero** (archived: docs/plan-archive.md)

- [x] **2.6 Experience section** (archived: docs/plan-archive.md)

- [x] **2.7 Skills section** (archived: docs/plan-archive.md)

- [x] **2.8 Projects section** (archived: docs/plan-archive.md)

- [x] **2.9 Contact section (launch-level: no form yet)** (archived: docs/plan-archive.md)

- [x] **2.10 Footer + homepage assembly** (archived: docs/plan-archive.md)

- [x] **2.11 `/resume` page** (archived: docs/plan-archive.md)

- [x] **2.12 404 page** (archived: docs/plan-archive.md)

- [x] **2.13 SEO, OG image, sitemap, JSON-LD** (archived: docs/plan-archive.md)

- [x] **2.13a Site icon (favicon)** (archived: docs/plan-archive.md)

- [x] **2.13b Skills as a card** (archived: docs/plan-archive.md)

- [x] **2.14 Security headers** (archived: docs/plan-archive.md)

- [x] **2.15 Cloudflare Web Analytics** (archived: docs/plan-archive.md)

- [x] **2.16 MVP deploy + visual verification** (archived: docs/plan-archive.md)

- [x] **2.17 PR workflow and protected main** (archived: docs/plan-archive.md)

- [ ] **2.17a (optional, later) Per-PR Cloudflare preview** — a Workers preview version per PR, so a change can
  be seen live before merging.
  - Must not run for fork PRs (no secrets there).
  - Needs design-doc §13.3 updated in the same task, since it currently says "no preview deployments".
  - Depends on: 2.17.

- [x] **2.18 Docs in English** (archived: docs/plan-archive.md)

- [x] **2.19 Design doc refresh** (archived: docs/plan-archive.md)

- [x] **2.20 Linux e2e locally** (archived: docs/plan-archive.md)

- [x] **2.21 Favicon that follows the browser theme** (archived: docs/plan-archive.md)

- [x] **2.21a Favicon that also follows the site's theme choice** (archived: docs/plan-archive.md)

- [x] **2.21b A `>_` tab icon for terminal view, and the /resume.pdf icon note** (archived: docs/plan-archive.md)

- [x] **2.22 Maintenance: the toggle bundle leftover, the deploy.yml comment, Playwright workers** (archived: docs/plan-archive.md)

- [x] **2.23 Make the first-frame tab-icon recorder reliable** (archived: docs/plan-archive.md)

- [x] **2.24 Email decisions + pre-public audit** (archived: docs/plan-archive.md)

- [x] **2.25 Update the resume to the new CV (2026-11-26)** (archived: docs/plan-archive.md)

- [x] **2.26 Close the open Dependabot alerts** (archived: docs/plan-archive.md)

- [x] **2.27 Post-public follow-ups** (archived: docs/plan-archive.md)

- [x] **2.28 A `/site-health` skill for Claude Code** (archived: docs/plan-archive.md)

- [x] **2.29 A `/deps-fix` skill for Claude Code** (archived: docs/plan-archive.md)

- [x] **2.30 A stable `npm outdated` check, and the 2026-11-30 decisions** (archived: docs/plan-archive.md)

- [x] **2.31 Close the critical `cross-spawn` advisory** (archived: docs/plan-archive.md)

- [x] **2.32 Four follow-up fixes to `/site-health` and `/deps-fix`, and the end of the 2026-11-28 incident** (archived: docs/plan-archive.md)

- [x] **2.33 Close the high `ws` advisory and the low `minimatch` alert** — Both dev-only: `ws` 8.21.0 (GHSA-37g9-w4hg-h9qr)
  runs only in `wrangler dev`'s miniflare on 127.0.0.1; `minimatch` 11.0.9 (GHSA-3924-r96c-gp9w) only matches lint globs.
  miniflare pins `ws` exactly and wrangler pins miniflare. Only wrangler 4.171.0 brings a patched `ws`, but it adds ~40
  packages (34.5 MB) and changes the production deploy tool. So: override `{ "miniflare": { "ws": "8.23.1" } }` (wrangler
  stays ^4.153.0) and `npm update minimatch` (lockfile-only, 11.0.10). No new packages; npm audit 3 high + 1 low → 0.
  Remove the override when we bump wrangler to a 4.x release whose miniflare already depends on `ws` 8.23.0 or later and
  lock-diff shows no large set of new packages. Open: `/deps-fix` or `/site-health` should flag that. Tests unchanged
  (npm test 859, Windows e2e 455). Local Linux e2e couldn't finish: Docker dropped the container twice after 19/19
  passed; CI's Linux run gates it. Watchdog verified end to end on 2026-12-03: issue #28 opened, the owner got the
  notification, the next run closed it.

- [x] **2.34 Move finished tasks out of plan.md** — plan.md had grown to ~2,850 lines and was read in most sessions.
  Finished tasks moved word for word to `docs/plan-archive.md` (same order and milestone headings); plan.md keeps the
  top sections, open tasks in full and a one-line index entry per finished task. Done with a one-off script outside
  the repo (approved exception to CLAUDE.md rule 9, deleted after use). It was verified two ways against
  `HEAD:docs/plan.md`: swapping the index lines back for their archived blocks rebuilds the original exactly, and every
  non-blank line appears exactly once. CLAUDE.md now sets the rule (archive read only when needed, finished entries at
  most ~10 lines) and README links the archive. No code read plan.md's text, so nothing else changed.

- [x] **2.35 The daily build fails on doodle days** — On 2026-12-04 the Hanukkah doodle reached `dist/` and two tests
  failed (a script in the Hero; token names in `<main>`, from the doodle's inline style), so the daily build and every
  PR were red. Nothing had deployed. `withoutDoodle()` (`tests/helpers/doodle.ts`) removes only the doodle's div, style
  and script, found by `data-doodle` rather than by date. The built-site tests now pick their build through
  `tests/helpers/dist.ts`, and `npm run test:doodle-dist` (in `npm run check`) reruns them against `dist-doodle/`. The
  e2e keyboard test in `experience.spec.ts` (the doodle is a Tab stop) runs on both builds. Deviation: the PDF presence
  check in `cache-headers.test.ts` applies to `dist/` only, because `doodle:build` doesn't publish the PDF. Open: the
  rest of the e2e suite still runs against `dist/` only.

## Fun (after MVP)

Small extras for curious visitors, added after the MVP is live (2.16) and before Milestone 3. None of them
is part of the recruiter path: the homepage, `/resume` and the PDF work exactly the same without them. Each
one is its own task (one at a time, plan first, tests + e2e + screenshots as usual). Decided on 2026-11-12.

Note: the `>_` favicon for terminal view was done as Task 2.21b.

- [x] **F.1 Console greeting** (archived: docs/plan-archive.md)

- [x] **F.2 CTF chain** (archived: docs/plan-archive.md)

- [x] **F.3 404 game** (archived: docs/plan-archive.md)

- [x] **F.4 Doodles** (archived: docs/plan-archive.md)

- [ ] **F.5 curl easter egg** — `curl` on the site gets a plain-text resume (User-Agent / `Accept`
  negotiation).
  - Reads `resume.yaml` at build time. Never includes the phone or the email.
  - `wget` on the site root gets a minimal HTML page: the plain-text resume inside `<pre>`, with a first
    line `Full PDF: wget https://<site>/resume.pdf`. Reason: by default wget names the saved file after
    the requested URL (`index.html`), not after `Content-Disposition` or a redirect, so serving the PDF
    itself would save a PDF named `index.html`. The HTML version opens cleanly in a browser.
  - Notes: User-Agent detection (`Wget/…`) needs the Worker, like curl. Only the root path behaves
    differently; `wget -r` mirroring of the site won't work past the root (accepted for an easter egg).
    The PDF itself is never changed, and the text never includes the phone or the email.
  - Depends on: the Worker phase (3.3).

- [ ] **F.6 `/.well-known/security.txt`**
  - Note for planning: `Contact:` can't be the email in plain text (hard rule 8; `no-email-in-dist` scans
    `.txt` files in `dist/`). Options were a URL (e.g. the Contact section) or a domain address with the rule
    updated (action item #14's `contact@<domain>` was declined on 2026-11-25; see the decision below for
    `security@<domain>`). `Expires:` is required; the daily build can keep it current.
  - Decided (2026-11-17): `Contact:` will be `mailto:security@<domain>`, through Cloudflare Email Routing (it
    forwards to the user's inbox). This needs hard rule 8 in `CLAUDE.md` updated to allow the domain address
    while still banning the real one.
  - Decided (2026-11-17): no PGP. A static site has nothing sensitive to report. Key upkeep and the risk of
    losing the key outweigh the benefit. Signing would need the private key in CI, since `Expires:` changes
    daily. Revisit only with a real need.
  - Depends on: 4.2 (the domain) and Cloudflare Email Routing set up for `security@<domain>`.

- [x] **F.7 Terminal view** (archived: docs/plan-archive.md)

- [ ] **F.8 Game v2 (after launch, after 4.3)** — More to the 404 game (F.3), once the site is live on its domain.
  - More variety in rhythm: obstacle combos (pairs, a long gap then a quick run), not just random gaps.
  - More obstacles: ordinary objects, for every audience.
  - Maybe airborne obstacles with a duck move, but only if it stays easy on touch. Decide then: a second control
    breaks "one button".
  - Difficulty that rises by itself in stages (speed, new obstacles, maybe day/night by score), not a difficulty
    menu.
  - Keep: lazy-loaded on Play, under 8 KB gzipped, tokens only, the reduced-motion exception rules (design-doc
    §10.3).
  - Maybe (from F.7): an ASCII look for the character in terminal view (`<html data-style="terminal">`). Not done in
    F.7: draw.ts is shapes only, and text on the canvas needs the font loaded first and its own tests.
  - Depends on: F.3, 4.3.

## Milestone 3 — Depth (design-doc §16 Phase 2)

- [ ] **3.1 Log Analytics Platform project page + architecture diagram** — **Deferred (user, 2026-11-30: no
  project pages for now).** Kept as planned below, for later. User drafts TL;DR/problem/decisions/trade-offs text and architecture description; Claude Code builds `ArchitectureDiagram.astro` (SVG) and the MDX/page wiring around it.
  - Files: `src/content/projects/log-analytics-platform.mdx`, `src/components/ArchitectureDiagram.astro`, `src/pages/projects/[slug].astro`, `astro.config.mjs` + `package.json` (`@astrojs/mdx`).
  - Note (from 2.4): add `@astrojs/mdx` here (moved from 2.4) and confirm the `projects` collection now
    reads `.mdx` and validates its frontmatter. Then check whether the quiet glob wrapper
    (`src/lib/project-pages-loader.ts`) is still needed once the first project page exists; if not,
    replace it with plain `glob()` in `src/content.config.ts`.
  - Note (from 2.8): the homepage cards are already wired. Once `src/content/projects/<repo-name>.mdx`
    exists, its card gets a "Read more" link to `/projects/<entry id>` (matched to the repo name ignoring
    case; the route must use the same entry id), and its frontmatter title/description/status/team override
    the GitHub data (`src/lib/projects-section.ts`). `Projects.astro` calls `getCollection('projects')` only
    when a page file exists; if the glob wrapper goes, that guard can go too. No test edit is needed.
  - Note (from 2.13, re-homed in 2.16): add the new page to `SITEMAP_PATHS` (`src/lib/seo.ts`).
  - Depends on: 2.4; needs action item #7.

- [ ] **3.2 Table-migration case study** — **Deferred (user, 2026-11-30: no project pages for now).** Kept as
  planned below, for later. User drafts the narrative; Claude Code handles layout/MDX wiring.
  - Files: `src/content/case-studies/table-migration.mdx`, `src/pages/case-studies/[slug].astro`, `src/content.config.ts`.
  - Note (from 2.4): the `case-studies` collection (with its frontmatter schema) is added here, not in 2.4.
  - Note (from 2.6): add the "Read the migration case study →" link (design-doc §5.1) to the homepage
    Experience section (`src/components/Experience.astro`), with a test for its href.
  - Verify: Content reviewed against §12 — no internal names/numbers/screenshots.
  - Note (from 2.13, re-homed in 2.16): add the new page to `SITEMAP_PATHS` (`src/lib/seo.ts`).
  - Depends on: 2.4; needs action item #7.

- [ ] **3.3 Contact form (server-rendered)** — Switch to `output: 'server'` on that route via `@astrojs/cloudflare` (rest of site stays prerendered), `ContactForm.tsx` island, server validation, honeypot, Turnstile, basic rate limiting, email delivery.
  - Files: `src/pages/api/contact.ts`, `src/components/islands/ContactForm.tsx`, `astro.config.mjs`, `wrangler.jsonc`.
  - Note (from 2.14): the CSP (`buildPolicy()` in `scripts/csp/csp.mts`) has `form-action 'none'`. Change it to
    `'self'`, and add `https://challenges.cloudflare.com` to `script-src` and a `frame-src` for Turnstile. A server route
    responds through the Worker, which doesn't apply `_headers`, so the function must set its own headers (or the
    page must stay static). Check that the React island's inline bits, if any, are still covered by the build-time
    hashes.
  - Verify: Submitting works end-to-end to a real inbox; spam paths rejected correctly.
  - Depends on: 1.5, 2.9; needs action item #8.
  - Optional note (from 2.21b, to decide then): once a Worker serves routes, it could vary `/favicon.ico` on the
    `Sec-CH-Prefers-Color-Scheme` client hint, so `/resume.pdf`'s tab (the PDF viewer has no `<head>`, so it always
    shows the dark ICO) follows the browser's scheme. Limits: Chromium only (the hint needs `Accept-CH` and arrives
    only on later requests); the Worker must keep the CTF's `X-Clue` on `/favicon.ico`; browsers cache favicons hard,
    so a switch may not show until the cache expires. The site's own choice (localStorage) still can't reach it.

- [x] **3.4 Motion polish** (archived: docs/plan-archive.md)

- [x] **3.4a Font loading** (archived: docs/plan-archive.md)

- [ ] **3.5 Depth deploy + verification** — Same screenshot/Lighthouse pass as 2.16, plus the contact form (3.3)
  tested live.
  - Depends on: 3.3, 3.4. (Was 3.1–3.4 with the new pages; narrowed in 2.30 after 3.1–3.2 were deferred. If they
    come back, their pages join this pass.)

## Milestone 4 — Launch (design-doc §16 Phase 3)

- [x] **4.1 Domain purchase** (archived: docs/plan-archive.md)

- [ ] **4.2 Point domain at the site, update links**
  - Files: `wrangler.jsonc`/Cloudflare dashboard routes, `src/data/resume.yaml`, LinkedIn/GitHub profile links.
  - Depends on: 4.1.
  - Note (from 2.30): the domain is `shaharasher.com`. DNSSEC is on at the registrar. The user didn't add any DNS
    records by hand. `LAUNCH_DATE` is still to be chosen by the user.
  - Note (from 2.13): change `site` in `astro.config.mjs` (one line; every absolute URL derives from it, and the OG
    image doesn't show the URL, so it needs no regenerating). Then remove `X-Robots-Tag: noindex` from
    `public/_headers` (keep robots.txt without any Disallow), and submit `https://<domain>/sitemap.xml` in Google
    Search Console. Consider a redirect from the workers.dev URL to the domain.
  - Note (from 2.14): a zone can inject scripts the CSP blocks. On the new domain, recheck that Web Analytics
    auto-injection, Email Address Obfuscation and Rocket Loader are off, or allowed by the policy. Check with
    `curl -s https://<domain>/ | grep -iE "cloudflareinsights|email-decode|rocket"` and the browser console. Decide
    HSTS: on a `.com`, consider `includeSubDomains` (and `preload` only on purpose, since it's hard to undo). On a
    `.dev`, the TLD is preloaded already. Run securityheaders.com on the domain.
  - Note (from 2.16): after the domain switch, check the zone's Analytics alongside Web Analytics: the beacon misses
    visitors with blockers (e.g. Brave), and server-side counts include bots. Read them together.
  - Note (from 2.16): recheck the LinkedIn share card with Post Inspector (https://www.linkedin.com/post-inspector/)
    on the domain. It couldn't connect to workers.dev.
  - Note (from 2.16): `npm run test:live` follows `site` automatically; run it after the switch.
  - Note (from F.4): set `LAUNCH_DATE` in `src/lib/site.ts` (YYYY-MM-DD) to the launch day, which turns on the
    launch-day doodle on that date every year.

- [x] **4.2b Keep the daily build alive** (archived: docs/plan-archive.md)

- [ ] **4.2a (optional) Lighthouse CI** — `@lhci/cli` in GitHub Actions with score thresholds, so a regression fails
  the build.
  - Not now: it's a heavy new dependency, scores vary between runs on shared CI machines, and SEO fails on workers.dev
    because of the noindex (gone after 4.2).
  - Needs the user's approval of the dependency (CLAUDE.md rule 5) when we get there.
  - Depends on: 4.2.

- [ ] **4.3 Final QA** — Lighthouse 95+ all categories, every section at 375px, WCAG AA contrast both themes, every link resolves, full keyboard pass.
  - Check the `X-Robots-Tag: noindex` is gone from live responses (removed in 4.2, see its note).
  - README (from 2.4b): add a screenshot of the site and the custom-domain link; replace the
    `workers.dev` link and the work-in-progress line.
  - Making the repo public and branch protection on `main` moved out of this task (in 2.4c) to
    "Things the user needs to do" #11–#12, done at Task 2.16 once the MVP is live (decided in 2.5). The earlier
    "require the `build` check before merging" was dropped: a required status check blocks direct pushes
    to `main`, which amounts to required PRs; the deploy is already gated by CI. (Since 2.17 a PR and the `build`
    check are required on purpose. #11 and #12 were done on 2026-11-26, recorded in 2.27.)
  - Depends on: 4.2.
