// CLI for the daily build's watchdog (scripts/ci/daily-build-watch.ts), run by .github/workflows/daily-build-watch.yml.
//
// Usage: node scripts/ci/watch-daily-build.ts
// Env:   GITHUB_TOKEN       required (in CI the job's token: contents read, actions read, issues write)
//        GITHUB_REPOSITORY  optional; defaults to ShaharAshe/personal-website
//        THRESHOLD_DAYS     optional; days without a commit before the reminder opens (default 45)
//        DRY_RUN            "true" or "1": read everything, decide, but open or close nothing
//        GITHUB_STEP_SUMMARY set by Actions; the decision is appended there
//
// Exits 1 on any API error, a missing token, or Issues turned off on the repo, so the run fails visibly.

import fs from 'node:fs';
import { parseDryRun, parseThresholdDays, runWatch, stepSummary } from './daily-build-watch.ts';

try {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  const result = await runWatch({
    repo: process.env.GITHUB_REPOSITORY || 'ShaharAshe/personal-website',
    token,
    thresholdDays: parseThresholdDays(process.env.THRESHOLD_DAYS),
    dryRun: parseDryRun(process.env.DRY_RUN),
    now: new Date(),
    fetch,
    log: (line) => console.log(line),
  });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, stepSummary(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
