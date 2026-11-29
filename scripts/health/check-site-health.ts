// CLI for the read-only health report (scripts/health/site-health.ts, Task 2.28): npm run health, or /site-health.
//
// Usage: npm run health
// Token: GITHUB_TOKEN or GH_TOKEN if set, else `gh auth token` (kept in memory, sent only to api.github.com).
// .env:  only the CV_PHONE line is read, into memory, so the report can mask it. Nothing from .env goes into
//        process.env, and child processes (git, npm, gh) get an env without any token or secret.
//
// Prints the report (every line masked) and exits 1 if any check is FAIL.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type Exec,
  commandRunner,
  formatReport,
  makeMasker,
  parseDailyCron,
  parseSiteUrl,
  readPhoneFromDotEnv,
  resolveToken,
  runHealth,
} from './site-health.ts';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const MAX_OUTPUT = 32 * 1024 * 1024;

/** Runs a command without a shell (npm on Windows is npm.cmd, which needs one; its arguments are fixed strings). */
const exec: Exec = (command, args, { env, timeoutMs }) =>
  new Promise((resolve) => {
    const viaShell = process.platform === 'win32' && command === 'npm';
    const child = viaShell
      ? spawn([command, ...args].join(' '), { cwd: ROOT, env, shell: true, windowsHide: true, stdio: 'pipe' })
      : spawn(command, args, { cwd: ROOT, env, windowsHide: true, stdio: 'pipe' });
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    let error: string | undefined;
    const timer = setTimeout(() => {
      error = `timed out after ${timeoutMs / 1000} s`;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
    });
    child.on('error', (spawnError) => {
      error ??= spawnError.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ...(error === undefined ? {} : { error }) });
    });
  });

const dotEnv = path.join(ROOT, '.env');
const phones = [
  fs.existsSync(dotEnv) ? readPhoneFromDotEnv(fs.readFileSync(dotEnv, 'utf8')) : null,
  process.env.CV_PHONE,
];
let mask = makeMasker({ phones });

try {
  const { token, problem } = await resolveToken(process.env, commandRunner(exec, process.env));
  mask = makeMasker({ tokens: [token], phones });
  const results = await runHealth({
    fetch,
    exec,
    env: process.env,
    token,
    tokenProblem: problem,
    now: new Date(),
    nodeVersion: process.version,
    engines: (JSON.parse(read('package.json')) as { engines: { node: string } }).engines.node,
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
