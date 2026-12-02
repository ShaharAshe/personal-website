// CLI for the read-only health report (scripts/health/site-health.ts, Task 2.28): npm run health, or /site-health.
//
// Usage: npm run health
// Token: GITHUB_TOKEN or GH_TOKEN if set, else `gh auth token` (kept in memory, sent only to api.github.com).
// .env:  only the CV_PHONE line is read, into memory, so the report can mask it. Nothing from .env goes into
//        process.env, and child processes (git, npm, gh) get an env without any token or secret.
//
// Prints the report (every line masked) and exits 1 if any check is FAIL.

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, exec, readNodeModules } from './exec.ts';
import {
  type PackageJson,
  commandRunner,
  formatReport,
  makeMasker,
  parseDailyCron,
  parseSiteUrl,
  readPhoneFromDotEnv,
  resolveToken,
  runHealth,
} from './site-health.ts';

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const dotEnv = path.join(ROOT, '.env');
const phones = [
  fs.existsSync(dotEnv) ? readPhoneFromDotEnv(fs.readFileSync(dotEnv, 'utf8')) : null,
  process.env.CV_PHONE,
];
let mask = makeMasker({ phones });

try {
  const { token, problem } = await resolveToken(process.env, commandRunner(exec, process.env));
  mask = makeMasker({ tokens: [token], phones });
  const packageJson = JSON.parse(read('package.json')) as PackageJson & { engines: { node: string } };
  const results = await runHealth({
    fetch,
    exec,
    env: process.env,
    token,
    tokenProblem: problem,
    now: new Date(),
    nodeVersion: process.version,
    engines: packageJson.engines.node,
    packageJson,
    nodeModules: readNodeModules(packageJson),
    nvmrc: read('.nvmrc'),
    siteUrl: parseSiteUrl(read('astro.config.mjs')),
    dailyCron: parseDailyCron(read('.github/workflows/deploy.yml')),
  });
  console.log(formatReport(results, mask));
  if (results.some((result) => result.status === 'FAIL')) process.exitCode = 1;
} catch (error) {
  console.error(mask(`site-health crashed: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
}
