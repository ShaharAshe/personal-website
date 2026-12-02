// CLI for the read-only dependency report behind /deps-fix (scripts/health/deps-report.ts, Task 2.29).
//
// Usage: npm run deps:report                 preconditions, alerts, audit, outdated, findings
//        npm run deps:report -- --lock-diff  HEAD's package-lock.json against the working file (after an update)
// Token: GITHUB_TOKEN or GH_TOKEN if set, else `gh auth token` (kept in memory, sent only to api.github.com).
// .env:  only the CV_PHONE line is read, into memory, so the output can mask it. Child processes get no secrets.
//
// Prints Markdown (every line masked). Exits 1 when a precondition fails (report mode) or the lockfile has new packages
// or copies (--lock-diff); that's expected, not a crash. It never installs or writes anything.

import fs from 'node:fs';
import path from 'node:path';
import {
  DEPS_ALLOWED_COMMANDS,
  DEPS_TIMEOUT_MS,
  type PackageJson,
  formatDepsReport,
  formatLockDiff,
  runDepsReport,
  runLockDiff,
} from './deps-report.ts';
import { ROOT, exec, readLockPackages, readNodeModules } from './exec.ts';
import { commandRunner, makeMasker, readPhoneFromDotEnv, resolveToken } from './site-health.ts';

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const dotEnv = path.join(ROOT, '.env');
const phones = [
  fs.existsSync(dotEnv) ? readPhoneFromDotEnv(fs.readFileSync(dotEnv, 'utf8')) : null,
  process.env.CV_PHONE,
];
let mask = makeMasker({ phones });

try {
  if (process.argv.includes('--lock-diff')) {
    const diff = await runLockDiff(exec, process.env, read('package-lock.json'));
    console.log(formatLockDiff(diff, mask));
    if (diff.added.length > 0 || diff.newDuplicates.length > 0) process.exitCode = 1;
  } else {
    const run = commandRunner(exec, process.env, DEPS_TIMEOUT_MS, DEPS_ALLOWED_COMMANDS);
    const { token, problem } = await resolveToken(process.env, run);
    mask = makeMasker({ tokens: [token], phones });
    const packageJson = JSON.parse(read('package.json')) as PackageJson;
    const lockPackages = readLockPackages();
    const report = await runDepsReport({
      fetch,
      exec,
      env: process.env,
      token,
      tokenProblem: problem,
      packageJson,
      nodeModules: readNodeModules(packageJson, lockPackages),
      lockPackages,
    });
    console.log(formatDepsReport(report, mask));
    if (report.preconditions.some((line) => line.status === 'FAIL')) process.exitCode = 1;
  }
} catch (error) {
  console.error(mask(`deps-report crashed: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
}
