// A read-only health report for the site, its repo and its CI (Task 2.28): npm run health, or /site-health in Claude
// Code (.claude/skills/site-health/SKILL.md). Each check prints OK, WARN or FAIL with one line of detail, then a short
// "What to do" list for the WARN and FAIL lines.
//
// Why it exists: on 2026-11-28 GitHub's anti-spam system flagged the account for about 15 hours. Logged in, everything
// looked normal. Logged out, the profile and the repo were 404, PRs started no workflows, and the Actions API listed 0
// runs. Nothing warned. So the public-visibility checks are anonymous requests (never gh, which is logged in), and
// "deploy.yml has no runs" is a FAIL.
//
// Read-only by construction:
//   - GitHub API calls are GET only, to https://api.github.com only, with redirect: 'manual', so the token never
//     follows a redirect. The job-log redirect is fetched anonymously.
//   - Commands run only from ALLOWED_COMMANDS, with an env that has no tokens or secrets (childEnv()), and git can't
//     prompt for a login (NO_PROMPT_ENV).
//   - Every printed line goes through makeMasker(): the token, the phone and any email address are replaced.
//
// runHealth() takes an injected fetch and exec, so tests use fakes (tests/site-health.test.ts).
// CLI: scripts/health/check-site-health.ts.

import { PHONE_DIGITS, phonePattern } from '../checks/phone.ts';
import {
  DEFAULT_THRESHOLD_DAYS,
  DEPLOY_WORKFLOW,
  INACTIVITY_LIMIT_DAYS,
  ISSUE_MARKER,
  dayCount,
  daysSince,
  inactivityDeadline,
} from '../ci/daily-build-watch.ts';
import { SOURCE_REPO_URL } from '../../src/lib/site.ts';

export const API_ORIGIN = 'https://api.github.com';
export const WATCHDOG_WORKFLOW = 'daily-build-watch.yml';
export const RULESET_NAME = 'protect-main';
export const REQUIRED_CHECK = 'build';
export const REQUEST_TIMEOUT_MS = 15_000;
/** A daily run older than this means a day was missed. */
export const STALE_RUN_HOURS = 36;
/** GitHub often starts the 03:17 UTC build hours late (design-doc §13.3); past this it's worth a look. */
export const LATE_WARN_HOURS = 12;
export const MISSING_PAGE = '/site-health-no-such-page';

const repoUrl = new URL(SOURCE_REPO_URL);
/** owner/name, from SOURCE_REPO_URL (src/lib/site.ts). */
export const REPO = repoUrl.pathname.replace(/^\/+|\/+$/g, '');
export const PROFILE_URL = `${repoUrl.origin}/${REPO.split('/')[0]}`;
export const REPO_URL = `${repoUrl.origin}/${REPO}`;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type Status = 'OK' | 'WARN' | 'FAIL';

export interface CheckResult {
  name: string;
  status: Status;
  detail: string;
  /** What to do about a WARN or FAIL. Printed for the user to act on; never run. */
  todo?: string;
}

type Outcome = Omit<CheckResult, 'name'>;

// --- commands ---

/** The only commands runHealth() may run, exactly as listed. All of them only read. */
export const ALLOWED_COMMANDS: readonly (readonly string[])[] = [
  ['git', 'rev-parse', '--abbrev-ref', 'HEAD'],
  ['git', 'status', '--porcelain'],
  ['git', 'rev-parse', 'main'],
  ['git', 'rev-parse', 'origin/main'],
  ['git', 'ls-remote', 'origin', 'refs/heads/main'],
  ['git', 'rev-list', '--left-right', '--count', 'main...origin/main'],
  ['npm', 'audit', '--json'],
  ['npm', 'outdated', '--json', '--prefer-online', '--loglevel=http'],
  ['gh', 'auth', 'token'],
];

/** Added to every git command: no terminal prompt, no Git Credential Manager window. */
export const NO_PROMPT_ENV: Readonly<Record<string, string>> = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

export interface ExecOptions {
  env: Record<string, string>;
  timeoutMs: number;
}

export interface ExecResult {
  /** Exit code; null when the process didn't exit normally. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the command couldn't run or was stopped (not found, timed out). */
  error?: string;
}

export type Exec = (command: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;

export type Env = Record<string, string | undefined>;

const SECRET_ENV_NAME =
  /^(?:GITHUB_TOKEN|GH_TOKEN|CV_PHONE|CLOUDFLARE_.*|.*_TOKEN|.*_SECRET|.*_KEY|.*PASSWORD.*|.*AUTHTOKEN.*)$/i;

/** True for env names that hold (or may hold) a secret. Case-insensitive, like Windows env names. */
export function isSecretEnvName(name: string): boolean {
  return SECRET_ENV_NAME.test(name);
}

/** The env for a child process: the given env without any secret (isSecretEnvName) and without unset values. */
export function childEnv(env: Env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !isSecretEnvName(entry[0]),
    ),
  );
}

export class CommandNotAllowedError extends Error {
  constructor(command: readonly string[]) {
    super(`refused to run a command that isn't on the allow-list: ${command.join(' ')}`);
    this.name = 'CommandNotAllowedError';
  }
}

export class CommandFailedError extends Error {
  constructor(command: readonly string[], result: ExecResult) {
    const reason = result.error ?? (firstLine(result.stderr) || `exit code ${result.code}`);
    super(`${command.join(' ')} failed: ${reason}`);
    this.name = 'CommandFailedError';
  }
}

export type RunCommand = (...command: string[]) => Promise<ExecResult>;

/**
 * Runs only the commands on the allow-list (ALLOWED_COMMANDS unless another list is given, as the dependency report
 * does), with childEnv() (plus NO_PROMPT_ENV for git) and a timeout.
 */
export function commandRunner(
  exec: Exec,
  env: Env,
  timeoutMs = REQUEST_TIMEOUT_MS,
  allowList: readonly (readonly string[])[] = ALLOWED_COMMANDS,
): RunCommand {
  return async (...command) => {
    const allowed = allowList.some(
      (entry) => entry.length === command.length && entry.every((part, i) => part === command[i]),
    );
    const [name, ...args] = command;
    if (!allowed || name === undefined) throw new CommandNotAllowedError(command);
    const extra = name === 'git' ? NO_PROMPT_ENV : {};
    return exec(name, args, { env: { ...childEnv(env), ...extra }, timeoutMs });
  };
}

/** stdout of a command that must exit 0. */
async function output(run: RunCommand, ...command: string[]): Promise<string> {
  const result = await run(...command);
  if (result.error !== undefined || result.code !== 0) throw new CommandFailedError(command, result);
  return result.stdout.trim();
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  ).slice(0, 160);
}

// --- the token ---

export interface TokenSource {
  token: string | null;
  /** Why there's no token, when there isn't one. */
  problem?: string;
}

/** GITHUB_TOKEN or GH_TOKEN if set, else `gh auth token`. The token is only returned, never printed. */
export async function resolveToken(env: Env, run: RunCommand): Promise<TokenSource> {
  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv };
  try {
    const result = await run('gh', 'auth', 'token');
    const token = result.stdout.trim();
    if (result.error === undefined && result.code === 0 && token) return { token };
    return { token: null, problem: 'gh auth token gave no token (run gh auth login)' };
  } catch {
    return { token: null, problem: 'gh is not available' };
  }
}

// --- secrets in the output ---

/** CV_PHONE's value from .env text, or null. Reads only that one line; every other key is ignored. */
export function readPhoneFromDotEnv(text: string): string | null {
  let phone: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?CV_PHONE\s*=\s*(.*)$/.exec(raw);
    if (!match) continue;
    let value = (match[1] ?? '').trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    value = value.trim();
    phone = value || null;
  }
  return phone;
}

const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INTERNATIONAL_PHONE_PATTERN = /\+\d[\d\s().-]{7,}\d/g;

/** Replaces the given secrets, anything shaped like a GitHub token, any email and any +-prefixed phone number. */
export function makeMasker(secrets: {
  tokens?: (string | null | undefined)[];
  phones?: (string | null | undefined)[];
}) {
  const tokens = (secrets.tokens ?? []).filter((token): token is string => !!token && token.length >= 8);
  const phones = (secrets.phones ?? []).flatMap((phone) =>
    phone && phone.replace(/\D/g, '').length >= PHONE_DIGITS ? [phonePattern(phone)] : [],
  );
  return (text: string): string => {
    let masked = text;
    for (const token of tokens) masked = masked.split(token).join('[token]');
    for (const pattern of phones) masked = masked.replace(pattern, '[phone]');
    return masked
      .replace(TOKEN_PATTERN, '[token]')
      .replace(EMAIL_PATTERN, '[email]')
      .replace(INTERNATIONAL_PHONE_PATTERN, '[phone]');
  };
}

// --- config parsing ---

/** `site: '…'` from astro.config.mjs, so a domain change there needs no change here. */
export function parseSiteUrl(astroConfig: string): string {
  const match = /\bsite:\s*['"]([^'"]+)['"]/.exec(astroConfig);
  if (!match?.[1]) throw new Error('astro.config.mjs has no site: URL');
  return new URL(match[1]).toString();
}

export interface DailyCron {
  hour: number;
  minute: number;
}

/** The first daily cron (`"M H * * *"`) in a workflow file, e.g. deploy.yml's 03:17 UTC. */
export function parseDailyCron(workflow: string): DailyCron {
  const match = /cron:\s*["'](\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*["']/.exec(workflow);
  if (!match) throw new Error('no daily cron schedule found in the workflow');
  return { minute: Number(match[1]), hour: Number(match[2]) };
}

type Version = [number, number, number];

function parseVersion(text: string): Version {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text.trim());
  if (!match) throw new Error(`not a version: "${text}"`);
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}

/** Whether a version meets a range of space-separated comparators (`>=22.23.4 <23`). No `||`, `^` or `~`. */
export function satisfiesRange(version: string, range: string): boolean {
  const current = parseVersion(version);
  return range
    .trim()
    .split(/\s+/)
    .every((part) => {
      const match = /^(>=|<=|>|<|=)?(.+)$/.exec(part);
      if (!match?.[2]) throw new Error(`unsupported range part: "${part}"`);
      const diff = compareVersions(current, parseVersion(match[2]));
      switch (match[1]) {
        case '>=':
          return diff >= 0;
        case '<=':
          return diff <= 0;
        case '>':
          return diff > 0;
        case '<':
          return diff < 0;
        default:
          return diff === 0;
      }
    });
}

/** Whether a Node version matches .nvmrc (`22` → any 22.x; `22.23` → any 22.23.x). */
export function matchesNvmrc(version: string, nvmrc: string): boolean {
  const want = nvmrc.trim().replace(/^v/, '');
  const have = version.trim().replace(/^v/, '');
  return have === want || have.startsWith(`${want}.`);
}

function majorOf(version: string | undefined): number | null {
  if (!version) return null;
  try {
    return parseVersion(version)[0];
  } catch {
    return null;
  }
}

// --- HTTP ---

export class NoTokenError extends Error {
  constructor(problem: string) {
    super(`no GitHub token: ${problem}`);
    this.name = 'NoTokenError';
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly apiMessage: string;
  constructor(what: string, status: number, apiMessage = '') {
    super(`${what}: HTTP ${status}${apiMessage ? ` (${apiMessage})` : ''}`);
    this.name = 'HttpError';
    this.status = status;
    this.apiMessage = apiMessage;
  }
}

async function apiMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    return typeof body.message === 'string' ? body.message.slice(0, 120) : '';
  } catch {
    return '';
  }
}

export interface GitHub {
  /** The raw response (no redirect is followed). */
  raw(endpoint: string): Promise<Response>;
  /** The JSON body of a 200; anything else throws HttpError. Each endpoint is fetched once per run. */
  json<T>(endpoint: string): Promise<T>;
}

/** A GET-only client for api.github.com (the token goes nowhere else, and no redirect is followed). */
export function gitHub(fetchFn: typeof fetch, token: string | null, problem: string, timeoutMs: number): GitHub {
  const cache = new Map<string, Promise<unknown>>();

  async function raw(endpoint: string): Promise<Response> {
    if (!token) throw new NoTokenError(problem);
    const url = new URL(`${API_ORIGIN}/${endpoint}`);
    if (url.origin !== API_ORIGIN) throw new Error(`refused to send the token outside ${API_ORIGIN}`);
    return fetchFn(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'site-health',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  function json<T>(endpoint: string): Promise<T> {
    let pending = cache.get(endpoint);
    if (!pending) {
      pending = (async () => {
        const response = await raw(endpoint);
        if (response.status !== 200) {
          throw new HttpError(`GET /${endpoint.split('?')[0]}`, response.status, await apiMessage(response));
        }
        return response.json();
      })();
      cache.set(endpoint, pending);
    }
    return pending as Promise<T>;
  }

  return { raw, json };
}

/** A GET with no Authorization header and no cookies: what a logged-out visitor gets. */
type AnonFetch = (url: string) => Promise<Response>;

function anonymous(fetchFn: typeof fetch, timeoutMs: number): AnonFetch {
  return (url) =>
    fetchFn(url, {
      method: 'GET',
      redirect: 'follow',
      credentials: 'omit',
      headers: { 'User-Agent': 'site-health (read-only check)' },
      signal: AbortSignal.timeout(timeoutMs),
    });
}

/** Status only: the body is thrown away unread. */
async function statusOf(anon: AnonFetch, url: string): Promise<{ status: number; type: string }> {
  const response = await anon(url);
  const type = response.headers.get('content-type') ?? '';
  await response.body?.cancel().catch(() => {});
  return { status: response.status, type };
}

// --- errors → WARN ---

const TOKEN_TODO = 'Run gh auth login (read access is enough), then run the report again.';
const PERMISSION_TODO =
  "Check the token's scopes with gh auth status. This check needs read access to that setting; skip it if that's expected.";

/** An error as a WARN with its reason and what to do: a check that can't run never stops the others. */
export function describeError(error: unknown): Outcome {
  if (error instanceof NoTokenError) return { status: 'WARN', detail: error.message, todo: TOKEN_TODO };
  if (error instanceof HttpError) {
    if (error.status === 401) return { status: 'WARN', detail: `${error.message}: token rejected`, todo: TOKEN_TODO };
    if (error.status === 403 || error.status === 404) {
      return { status: 'WARN', detail: `${error.message}: missing permission or not available`, todo: PERMISSION_TODO };
    }
    return { status: 'WARN', detail: error.message, todo: 'GitHub may be having trouble; run the report again later.' };
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { status: 'WARN', detail: `timed out after ${REQUEST_TIMEOUT_MS / 1000} s`, todo: 'Run the report again.' };
  }
  if (error instanceof CommandFailedError || error instanceof CommandNotAllowedError) {
    return { status: 'WARN', detail: error.message, todo: 'Check that the tool is installed and on PATH.' };
  }
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
  const message = error instanceof Error ? error.message : String(error);
  return { status: 'WARN', detail: `check failed: ${message}${cause}`.slice(0, 200), todo: 'Run the report again.' };
}

async function guard(name: string, check: () => Promise<Outcome>): Promise<CheckResult> {
  try {
    return { name, ...(await check()) };
  } catch (error) {
    return { name, ...describeError(error) };
  }
}

// --- the checks ---

interface Context {
  run: RunCommand;
  github: GitHub;
  anon: AnonFetch;
  now: Date;
  nodeVersion: string;
  engines: string;
  nvmrc: string;
  siteUrl: string;
  dailyCron: DailyCron;
  packageJson: PackageJson;
  nodeModules: NodeModulesState;
}

const API_REPO = `repos/${REPO}`;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

interface RepoInfo {
  visibility: string;
  has_issues: boolean;
  default_branch: string;
}

interface WorkflowRun {
  id: number;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  run_started_at?: string;
}

interface RunList {
  total_count: number;
  workflow_runs: WorkflowRun[];
}

const day = (iso: string) => iso.slice(0, 10);
const runResult = (run: WorkflowRun) => run.conclusion ?? run.status;
const startedAt = (run: WorkflowRun) => new Date(run.run_started_at ?? run.created_at);

/** "7h43m" */
export function hoursMinutes(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

/** How long after its scheduled time (the same UTC day, or the day before) a scheduled run started. */
export function lateness(started: Date, cron: DailyCron): number {
  let scheduled = Date.UTC(
    started.getUTCFullYear(),
    started.getUTCMonth(),
    started.getUTCDate(),
    cron.hour,
    cron.minute,
  );
  if (started.getTime() < scheduled) scheduled -= DAY_MS;
  return started.getTime() - scheduled;
}

async function checkBranch({ run }: Context): Promise<Outcome> {
  const branch = await output(run, 'git', 'rev-parse', '--abbrev-ref', 'HEAD');
  return { status: 'OK', detail: `on ${branch}` };
}

async function checkWorkingTree({ run }: Context): Promise<Outcome> {
  const lines = (await output(run, 'git', 'status', '--porcelain')).split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return { status: 'OK', detail: 'clean' };
  return {
    status: 'WARN',
    detail: `${lines.length} changed or untracked ${lines.length === 1 ? 'file' : 'files'}`,
    todo: 'Commit them on a branch (the PR flow), or discard them. git status lists them.',
  };
}

async function checkMainVsOrigin({ run }: Context): Promise<Outcome> {
  const local = await output(run, 'git', 'rev-parse', 'main');
  const tracking = await output(run, 'git', 'rev-parse', 'origin/main');
  let remote: string;
  try {
    remote = (await output(run, 'git', 'ls-remote', 'origin', 'refs/heads/main')).split(/\s+/)[0] ?? '';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: 'WARN',
      detail: `couldn't read origin's main: ${reason}`,
      todo: 'Check the network and git credentials (git ls-remote origin), then run the report again.',
    };
  }
  const short = (sha: string) => sha.slice(0, 7);
  if (local === remote && tracking === remote) return { status: 'OK', detail: `main = origin/main (${short(remote)})` };
  if (tracking !== remote) {
    return {
      status: 'WARN',
      detail: `the origin/main ref (${short(tracking)}) is behind GitHub's main (${short(remote)})`,
      todo: 'git switch main, then git pull, then git fetch --prune.',
    };
  }
  const counts = (await output(run, 'git', 'rev-list', '--left-right', '--count', 'main...origin/main')).split(/\s+/);
  const ahead = Number(counts[0] ?? 0);
  const behind = Number(counts[1] ?? 0);
  return {
    status: 'WARN',
    detail: `local main is ${ahead} ahead and ${behind} behind origin/main`,
    todo:
      ahead > 0
        ? 'Local commits on main never reach GitHub (main takes PRs only): move them to a branch, then reset main to origin/main.'
        : 'git switch main, then git pull.',
  };
}

async function checkNode({ nodeVersion, engines, nvmrc }: Context): Promise<Outcome> {
  if (!satisfiesRange(nodeVersion, engines)) {
    return {
      status: 'FAIL',
      detail: `${nodeVersion} is outside engines "${engines}"`,
      todo: `Install a Node version in "${engines}" (.nvmrc says ${nvmrc.trim()}).`,
    };
  }
  if (!matchesNvmrc(nodeVersion, nvmrc)) {
    return {
      status: 'WARN',
      detail: `${nodeVersion} doesn't match .nvmrc (${nvmrc.trim()})`,
      todo: 'Use the .nvmrc version, the one CI uses.',
    };
  }
  return { status: 'OK', detail: `${nodeVersion} (engines "${engines}", .nvmrc ${nvmrc.trim()})` };
}

export const SEVERITIES = ['critical', 'high', 'moderate', 'medium', 'low', 'info'] as const;

/** The dependency fixes go through /deps-fix (Task 2.29). This report only points there; it never runs it. */
export const DEPS_FIX_TODO = 'Run /deps-fix on a task branch (or npm run deps:report for the details).';

/** "2 high, 1 low" */
export function severityText(counts: Record<string, number>): string {
  return SEVERITIES.filter((level) => (counts[level] ?? 0) > 0)
    .map((level) => `${counts[level]} ${level}`)
    .join(', ');
}

async function checkAudit({ run }: Context): Promise<Outcome> {
  const result = await run('npm', 'audit', '--json');
  if (result.error !== undefined) throw new CommandFailedError(['npm', 'audit', '--json'], result);
  let report: { metadata?: { vulnerabilities?: Record<string, number> }; error?: { summary?: string } };
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new CommandFailedError(['npm', 'audit', '--json'], { ...result, error: 'output is not JSON' });
  }
  const counts = report.metadata?.vulnerabilities;
  if (!counts) {
    throw new CommandFailedError(['npm', 'audit', '--json'], {
      ...result,
      error: firstLine(report.error?.summary ?? '') || 'no vulnerability counts in the output',
    });
  }
  const total = SEVERITIES.reduce((sum, level) => sum + (counts[level] ?? 0), 0);
  if (total === 0) return { status: 'OK', detail: '0 vulnerabilities' };
  const serious = (counts.critical ?? 0) + (counts.high ?? 0) > 0;
  return {
    status: serious ? 'FAIL' : 'WARN',
    detail: `${total} ${total === 1 ? 'vulnerability' : 'vulnerabilities'} (${severityText(counts)})`,
    todo: `${DEPS_FIX_TODO} Never npm audit fix.`,
  };
}

// --- npm outdated (shared with deps-report.ts, Task 2.30) ---

/**
 * The one npm outdated command both reports run. npm outdated skips a package without any error when it can't
 * resolve its packument (npm 10: ETARGET and E404), so a registry hiccup gives a shorter list that looks fine. So:
 * --prefer-online revalidates every cached packument (cache age stops mattering), and --loglevel=http prints one
 * "npm http fetch GET <status> <url>" line per packument on stderr, which readOutdated() checks against package.json.
 */
export const OUTDATED_COMMAND: readonly string[] = ['npm', 'outdated', '--json', '--prefer-online', '--loglevel=http'];

export interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
}

export interface OutdatedEntry {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  type: 'dependency' | 'devDependency' | 'other';
}

export interface OutdatedRead {
  entries: OutdatedEntry[];
  /** Direct registry dependencies with no successful packument fetch: npm may have skipped them. */
  unchecked: { name: string; reason: string }[];
  /** false when stderr had no npm http fetch line at all (e.g. a new log format), so nothing could be verified. */
  verified: boolean;
}

type OutdatedInfo = { current?: string; wanted?: string; latest?: string };

const FETCH_LINE = /^npm http fetch GET (\d{3}) (\S+)/;

/** The packument fetches in npm's --loglevel=http output: package name → the HTTP statuses it got. */
export function registryFetches(stderr: string): Map<string, number[]> {
  const fetches = new Map<string, number[]>();
  for (const line of stderr.split(/\r?\n/)) {
    const match = FETCH_LINE.exec(line.trim());
    if (!match?.[1] || !match[2]) continue;
    let segments: string[];
    try {
      segments = new URL(match[2]).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      continue;
    }
    const last = segments.at(-1);
    if (last === undefined) continue;
    // A scope is one segment (%2f, as npm sends it) or, from some registries, two (@scope/name).
    const previous = segments.at(-2);
    const name = !last.startsWith('@') && previous?.startsWith('@') ? `${previous}/${last}` : last;
    fetches.set(name, [...(fetches.get(name) ?? []), Number(match[1])]);
  }
  return fetches;
}

/** 2xx, or 304 Not Modified (the cached packument is still current). */
function fetchSucceeded(status: number): boolean {
  return (status >= 200 && status < 300) || status === 304;
}

export function outdatedEntries(raw: Record<string, OutdatedInfo>, pkg: PackageJson): OutdatedEntry[] {
  return Object.entries(raw)
    .map(([name, info]): OutdatedEntry => ({
      name,
      current: info.current ?? '?',
      wanted: info.wanted ?? '?',
      latest: info.latest ?? '?',
      type:
        name in (pkg.dependencies ?? {})
          ? 'dependency'
          : name in (pkg.devDependencies ?? {})
            ? 'devDependency'
            : 'other',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** True when the latest version is a major ahead of what's installed (or wanted, when it isn't installed). */
export function behindMajor(entry: OutdatedEntry): boolean {
  const have = majorOf(entry.current !== '?' ? entry.current : entry.wanted);
  const latest = majorOf(entry.latest);
  return have !== null && latest !== null && have < latest;
}

/**
 * Runs OUTDATED_COMMAND and reads it. npm outdated exits 1 when something is outdated; only a missing tool, a
 * timeout, output that isn't a JSON object, or npm's own {"error": …} reply is an error.
 */
export async function readOutdated(run: RunCommand, pkg: PackageJson): Promise<OutdatedRead> {
  const command = [...OUTDATED_COMMAND];
  const result = await run(...command);
  if (result.error !== undefined) throw new CommandFailedError(command, result);
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout.trim() || '{}');
  } catch {
    throw new CommandFailedError(command, { ...result, error: 'output is not JSON' });
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CommandFailedError(command, { ...result, error: 'output is not a JSON object' });
  }
  const record = raw as Record<string, unknown>;
  const npmError = record.error as { summary?: unknown; code?: unknown; latest?: unknown } | undefined;
  if (npmError && typeof npmError === 'object' && npmError.latest === undefined) {
    const summary = typeof npmError.summary === 'string' ? firstLine(npmError.summary) : '';
    throw new CommandFailedError(command, { ...result, error: summary || 'npm reported an error' });
  }

  const fetches = registryFetches(result.stderr);
  // Registry specs only: file:, link:, git, URL and npm: alias specs aren't fetched under their own name.
  const direct = [...Object.entries(pkg.dependencies ?? {}), ...Object.entries(pkg.devDependencies ?? {})]
    .filter(([, spec]) => !spec.includes(':'))
    .map(([name]) => name)
    .sort();
  const verified = fetches.size > 0 || direct.length === 0;
  const unchecked = verified
    ? direct.flatMap((name) => {
        const statuses = fetches.get(name) ?? [];
        if (statuses.some(fetchSucceeded)) return [];
        return [{ name, reason: statuses.length ? `HTTP ${statuses.at(-1)}` : 'no registry response' }];
      })
    : [];
  return { entries: outdatedEntries(record as Record<string, OutdatedInfo>, pkg), unchecked, verified };
}

// --- node_modules (shared with deps-report.ts, Task 2.32) ---

/**
 * Whether node_modules can be trusted. On 2026-11-30 a deleted node_modules made npm outdated fetch only some
 * packuments and return a short list ("6 outdated" instead of 16), so both reports check this first.
 */
export interface NodeModulesState {
  status: 'complete' | 'missing' | 'incomplete';
  /** Direct dependencies that aren't installed, or don't match the lockfile ("astro 7.4.6, lockfile 7.4.7"). */
  problems: string[];
  /** How many direct dependencies were checked. */
  checked: number;
}

/** package-lock.json's `packages` (lockfile v2/v3): location → version and dependency ranges ("" is the root). */
export type LockPackages = Record<
  string,
  {
    version?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  }
>;

export const NODE_MODULES_TODO = 'Run npm ci (never npm i), then run the report again.';

/**
 * Every direct dependency in package.json must be installed (installedVersion() gives its node_modules/<name>/
 * package.json version, or null) at the version the lockfile records for node_modules/<name>. A dependency the lockfile
 * has no entry for only has to be installed.
 */
export function nodeModulesState(
  pkg: PackageJson,
  lockPackages: LockPackages | null,
  nodeModulesExists: boolean,
  installedVersion: (name: string) => string | null,
): NodeModulesState {
  const direct = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].sort();
  if (!nodeModulesExists) return { status: 'missing', problems: [], checked: direct.length };
  const problems = direct.flatMap((name) => {
    const installed = installedVersion(name);
    if (installed === null) return [`${name} not installed`];
    const locked = lockPackages?.[`node_modules/${name}`]?.version;
    return locked !== undefined && locked !== installed ? [`${name} ${installed}, lockfile ${locked}`] : [];
  });
  return { status: problems.length ? 'incomplete' : 'complete', problems, checked: direct.length };
}

/** The node_modules line both reports print: OK when complete; the caller picks WARN (health) or FAIL (deps-report). */
export function nodeModulesLine(state: NodeModulesState): { ok: boolean; detail: string } {
  if (state.status === 'complete') {
    return { ok: true, detail: `all ${state.checked} direct dependencies installed, matching the lockfile` };
  }
  const listed = state.problems.slice(0, 5).join(', ');
  const more = state.problems.length > 5 ? `, +${state.problems.length - 5} more` : '';
  const why = state.status === 'missing' ? 'no node_modules folder' : listed + more;
  return { ok: false, detail: `node_modules missing or incomplete: run npm ci (${why})` };
}

export const OUTDATED_UNVERIFIED = "couldn't read npm's http log lines; the outdated check can't be verified";
export const OUTDATED_SKIPPED =
  "not run: node_modules missing or incomplete, so npm outdated can't be trusted until npm ci";
export const OUTDATED_REGISTRY_TODO =
  'Run the report again. If the same packages stay unchecked, check the registry: npm ping, then npm view <name> ' +
  'version for one of them.';

/**
 * What to do about an npm outdated read that can't be trusted: npm ci first when node_modules isn't complete (the
 * 2026-11-30 cause), and only otherwise a rerun and then the registry.
 */
export function outdatedRecheckTodo(state: NodeModulesState): string {
  return state.status === 'complete' ? OUTDATED_REGISTRY_TODO : NODE_MODULES_TODO;
}

/** Why an npm outdated read can't be trusted as complete, or null when it can. */
export function outdatedProblem(read: OutdatedRead): string | null {
  if (!read.verified) return OUTDATED_UNVERIFIED;
  if (read.unchecked.length === 0) return null;
  const listed = read.unchecked
    .slice(0, 5)
    .map(({ name, reason }) => `${name} (${reason})`)
    .join(', ');
  const more = read.unchecked.length > 5 ? `, +${read.unchecked.length - 5} more` : '';
  return `npm couldn't check ${read.unchecked.length}: ${listed}${more}`;
}

async function checkNodeModules({ nodeModules }: Context): Promise<Outcome> {
  const { ok, detail } = nodeModulesLine(nodeModules);
  return ok ? { status: 'OK', detail } : { status: 'WARN', detail, todo: NODE_MODULES_TODO };
}

async function checkOutdated({ run, packageJson, nodeModules }: Context): Promise<Outcome> {
  // Without a complete node_modules, npm outdated returns a partial list (2026-11-30), so it isn't run at all.
  if (nodeModules.status !== 'complete') return { status: 'WARN', detail: OUTDATED_SKIPPED, todo: NODE_MODULES_TODO };
  const read = await readOutdated(run, packageJson);
  const problem = outdatedProblem(read);
  const majors = read.entries.filter(behindMajor);
  const count = read.entries.length;
  let detail: string;
  if (count === 0) detail = 'everything is up to date';
  else if (majors.length === 0) detail = `${count} outdated, all within their major version`;
  else {
    const listed = majors
      .slice(0, 5)
      .map((entry) => `${entry.name} ${entry.current} → ${entry.latest}`)
      .join(', ');
    const more = majors.length > 5 ? `, +${majors.length - 5} more` : '';
    detail = `${count} outdated, ${majors.length} behind a major: ${listed}${more}`;
  }
  if (majors.length === 0 && problem === null) return { status: 'OK', detail };
  const todo = [
    ...(majors.length ? [`${DEPS_FIX_TODO} Majors need their own yes there.`] : []),
    ...(problem ? [outdatedRecheckTodo(nodeModules)] : []),
  ].join(' ');
  return { status: 'WARN', detail: problem ? `${detail}; ${problem}` : detail, todo };
}

interface DependabotAlert {
  security_advisory?: { severity?: string };
  security_vulnerability?: { severity?: string; package?: { name?: string } };
  dependency?: { package?: { name?: string } };
}

async function checkDependabot({ github }: Context): Promise<Outcome> {
  const alerts = await github.json<DependabotAlert[]>(`${API_REPO}/dependabot/alerts?state=open&per_page=100`);
  if (alerts.length === 0) return { status: 'OK', detail: '0 open alerts' };
  const counts: Record<string, number> = {};
  const packages = new Set<string>();
  for (const alert of alerts) {
    const severity = alert.security_advisory?.severity ?? alert.security_vulnerability?.severity ?? 'unknown';
    counts[severity] = (counts[severity] ?? 0) + 1;
    const name = alert.security_vulnerability?.package?.name ?? alert.dependency?.package?.name;
    if (name) packages.add(name);
  }
  const serious = (counts.critical ?? 0) + (counts.high ?? 0) > 0;
  return {
    status: serious ? 'FAIL' : 'WARN',
    detail: `${alerts.length} open (${severityText(counts) || 'severity unknown'}): ${[...packages].sort().join(', ')}`,
    todo: DEPS_FIX_TODO,
  };
}

async function checkSecretScanning({ github }: Context): Promise<Outcome> {
  const alerts = await github.json<unknown[]>(`${API_REPO}/secret-scanning/alerts?state=open&per_page=100`);
  if (alerts.length === 0) return { status: 'OK', detail: '0 open alerts' };
  return {
    status: 'FAIL',
    detail: `${alerts.length} open ${alerts.length === 1 ? 'alert' : 'alerts'}`,
    todo: 'Open Security → Secret scanning on GitHub, rotate each leaked secret first, then close the alert.',
  };
}

async function checkCodeScanning({ github }: Context): Promise<Outcome> {
  try {
    const alerts = await github.json<unknown[]>(`${API_REPO}/code-scanning/alerts?state=open&per_page=100`);
    if (alerts.length === 0) return { status: 'OK', detail: '0 open alerts' };
    return {
      status: 'WARN',
      detail: `${alerts.length} open ${alerts.length === 1 ? 'alert' : 'alerts'}`,
      todo: 'Review them under Security → Code scanning.',
    };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && /no analysis found/i.test(error.apiMessage)) {
      return { status: 'OK', detail: 'not set up (no analysis; optional)' };
    }
    throw error;
  }
}

async function checkDeployRuns({ github }: Context): Promise<Outcome> {
  const list = await github.json<RunList>(`${API_REPO}/actions/workflows/${DEPLOY_WORKFLOW}/runs?per_page=5`);
  const runs = list.workflow_runs ?? [];
  if (list.total_count === 0 || runs.length === 0) {
    return {
      status: 'FAIL',
      detail: `no runs visible for ${DEPLOY_WORKFLOW}: account flagged, or Actions turned off?`,
      todo:
        `Open ${REPO_URL} in a private window. If it's 404 there, GitHub has probably flagged the account ` +
        '(as on 2026-11-28): contact GitHub Support. Otherwise check Settings → Actions.',
    };
  }
  const listed = runs.map((run) => `${run.event} ${runResult(run)} ${day(run.created_at)}`).join(', ');
  const completed = runs.filter((run) => run.status === 'completed' && run.conclusion !== 'cancelled');
  const [newest] = completed;
  if (newest && FAILED.has(newest.conclusion ?? '')) {
    return {
      status: 'FAIL',
      detail: `the newest finished run failed (${newest.event}, ${day(newest.created_at)}). Last 5: ${listed}`,
      todo: `Open the run: gh run list --workflow ${DEPLOY_WORKFLOW}, then gh run view <id> --log-failed.`,
    };
  }
  if (completed.some((run) => FAILED.has(run.conclusion ?? ''))) {
    return {
      status: 'WARN',
      detail: `an older run among the last 5 failed: ${listed}`,
      todo: `Check that the failure is fixed: gh run list --workflow ${DEPLOY_WORKFLOW}.`,
    };
  }
  return { status: 'OK', detail: `last 5: ${listed}` };
}

async function checkDailyBuild({ github, now, dailyCron }: Context): Promise<Outcome> {
  const list = await github.json<RunList>(
    `${API_REPO}/actions/workflows/${DEPLOY_WORKFLOW}/runs?event=schedule&per_page=1`,
  );
  const [run] = list.workflow_runs ?? [];
  const schedule = `${String(dailyCron.hour).padStart(2, '0')}:${String(dailyCron.minute).padStart(2, '0')} UTC`;
  if (!run) {
    return {
      status: 'FAIL',
      detail: 'no scheduled run found',
      todo: `Check that ${DEPLOY_WORKFLOW} is active and still has its daily schedule.`,
    };
  }
  const started = startedAt(run);
  const late = hoursMinutes(lateness(started, dailyCron));
  const age = now.getTime() - started.getTime();
  const detail = `${day(started.toISOString())}, ${runResult(run)}, started ${late} after ${schedule}`;
  if (FAILED.has(run.conclusion ?? '')) {
    return {
      status: 'FAIL',
      detail,
      todo: `Open the run: gh run view ${run.id} --log-failed. The live site keeps the last good build.`,
    };
  }
  if (age > STALE_RUN_HOURS * HOUR_MS) {
    return {
      status: 'FAIL',
      detail: `${detail}; nothing newer for ${hoursMinutes(age)}`,
      todo: `A daily run was missed: check ${DEPLOY_WORKFLOW}'s state and GitHub's status page.`,
    };
  }
  if (lateness(started, dailyCron) > LATE_WARN_HOURS * HOUR_MS) {
    return {
      status: 'WARN',
      detail,
      todo: 'Usually GitHub load; nothing to do unless it keeps happening.',
    };
  }
  return { status: 'OK', detail };
}

async function checkDeployState({ github }: Context): Promise<Outcome> {
  const workflow = await github.json<{ state: string }>(`${API_REPO}/actions/workflows/${DEPLOY_WORKFLOW}`);
  if (workflow.state === 'active') return { status: 'OK', detail: 'active' };
  return {
    status: 'FAIL',
    detail: workflow.state,
    todo: `Re-enable it: gh workflow enable ${DEPLOY_WORKFLOW}. Then merge a real PR so the 60-day window starts again.`,
  };
}

/** The watchdog's decision line in its job log (scripts/ci/daily-build-watch.ts logs exactly one). */
export function decisionLine(log: string): string | null {
  const match = /(?:\[dry run\] would )?(?:open an issue: [^\r\n]+|close reminder #\d+)|Nothing to do: [^\r\n]+/.exec(
    log,
  );
  return match ? match[0].trim().slice(0, 160) : null;
}

async function readJobLog(github: GitHub, anon: AnonFetch, jobId: number): Promise<string> {
  const response = await github.raw(`${API_REPO}/actions/jobs/${jobId}/logs`);
  if (response.status === 200) return response.text();
  const location = response.headers.get('location');
  await response.body?.cancel().catch(() => {});
  if (response.status >= 300 && response.status < 400 && location) {
    // The log lives on a storage host: fetched without the token.
    const log = await anon(location);
    if (log.status !== 200) throw new HttpError('the job log', log.status);
    return log.text();
  }
  throw new HttpError(`GET /${API_REPO}/actions/jobs/${jobId}/logs`, response.status);
}

async function checkWatchdog({ github, anon, now }: Context): Promise<Outcome> {
  const workflow = await github.json<{ state: string }>(`${API_REPO}/actions/workflows/${WATCHDOG_WORKFLOW}`);
  if (workflow.state !== 'active') {
    return {
      status: 'FAIL',
      detail: `${WATCHDOG_WORKFLOW} is ${workflow.state}`,
      todo: `Re-enable it: gh workflow enable ${WATCHDOG_WORKFLOW}.`,
    };
  }
  const list = await github.json<RunList>(`${API_REPO}/actions/workflows/${WATCHDOG_WORKFLOW}/runs?per_page=5`);
  const run = (list.workflow_runs ?? []).find((candidate) => candidate.event !== 'pull_request');
  if (!run) {
    return {
      status: 'WARN',
      detail: 'no scheduled or manual run yet',
      todo: `It runs daily on its schedule; or run it by hand: gh workflow run ${WATCHDOG_WORKFLOW} -f dry_run=true.`,
    };
  }
  const when = `${day(run.created_at)} (${run.event}, ${runResult(run)})`;
  if (FAILED.has(run.conclusion ?? '')) {
    return { status: 'FAIL', detail: `last run failed: ${when}`, todo: `Open it: gh run view ${run.id} --log-failed.` };
  }
  if (now.getTime() - startedAt(run).getTime() > STALE_RUN_HOURS * HOUR_MS) {
    return {
      status: 'WARN',
      detail: `last run ${when}, more than ${STALE_RUN_HOURS} h ago`,
      todo: `Check its schedule: gh run list --workflow ${WATCHDOG_WORKFLOW}.`,
    };
  }
  let decision: string | null = null;
  try {
    const jobs = await github.json<{ jobs: { id: number }[] }>(`${API_REPO}/actions/runs/${run.id}/jobs`);
    const [job] = jobs.jobs ?? [];
    if (job) decision = decisionLine(await readJobLog(github, anon, job.id));
  } catch (error) {
    const reason = describeError(error).detail;
    return {
      status: 'WARN',
      detail: `last run ${when}; couldn't read its log: ${reason}`,
      todo: `Read it by hand: gh run view ${run.id} --log.`,
    };
  }
  if (!decision) {
    return {
      status: run.status === 'completed' ? 'WARN' : 'OK',
      detail: `last run ${when}; no decision line in its log${run.status === 'completed' ? '' : ' yet'}`,
      todo: `Read it by hand: gh run view ${run.id} --log.`,
    };
  }
  return { status: 'OK', detail: `last run ${when}: ${decision}` };
}

async function checkSixtyDays({ github, now }: Context): Promise<Outcome> {
  const repo = await github.json<RepoInfo>(API_REPO);
  const commit = await github.json<{ commit: { committer: { date: string } } }>(
    `${API_REPO}/commits/${encodeURIComponent(repo.default_branch)}`,
  );
  const last = new Date(commit.commit.committer.date);
  const days = daysSince(last, now);
  const deadline = inactivityDeadline(last);
  const detail = `${dayCount(days)} since the last commit on ${repo.default_branch}; day ${INACTIVITY_LIMIT_DAYS} = ${deadline}`;
  if (days >= INACTIVITY_LIMIT_DAYS) {
    return {
      status: 'FAIL',
      detail,
      todo: `Merge a real PR, and check ${DEPLOY_WORKFLOW} is active (gh workflow enable ${DEPLOY_WORKFLOW} if not).`,
    };
  }
  if (days >= DEFAULT_THRESHOLD_DAYS) {
    return { status: 'WARN', detail, todo: `Merge a real PR before ${deadline}; that resets the 60-day window.` };
  }
  return { status: 'OK', detail };
}

async function checkPublic(anon: AnonFetch, url: string): Promise<Outcome> {
  const { status } = await statusOf(anon, url);
  if (status === 200) return { status: 'OK', detail: `${url} → 200 (no login)` };
  if (status === 404) {
    return {
      status: 'FAIL',
      detail: `${url} → 404 for logged-out visitors: account flagged, or repo private?`,
      todo:
        `Open ${url} in a private window. If it's 404 there but fine when logged in, GitHub has probably flagged ` +
        'the account (as on 2026-11-28): contact GitHub Support. PRs won’t trigger workflows until it’s lifted.',
    };
  }
  return {
    status: 'WARN',
    detail: `${url} → ${status}`,
    todo: 'GitHub may be rate-limiting or having trouble; run the report again later.',
  };
}

async function checkRepoSettings({ github }: Context): Promise<Outcome> {
  const repo = await github.json<RepoInfo>(API_REPO);
  if (repo.visibility !== 'public') {
    return {
      status: 'FAIL',
      detail: `visibility is ${repo.visibility}`,
      todo: 'The repo is meant to be public (action item #11): check Settings → General → Danger Zone.',
    };
  }
  if (!repo.has_issues) {
    return {
      status: 'WARN',
      detail: 'public, but Issues are off (the watchdog needs them)',
      todo: 'Turn Issues back on: Settings → General → Features → Issues.',
    };
  }
  return { status: 'OK', detail: 'public, Issues on' };
}

interface Ruleset {
  id: number;
  name: string;
  enforcement: string;
  rules?: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[];
}

const REQUIRED_RULES = ['deletion', 'non_fast_forward', 'pull_request', 'required_status_checks'];

async function checkRuleset({ github }: Context): Promise<Outcome> {
  const list = await github.json<Ruleset[]>(`${API_REPO}/rulesets`);
  const summary = list.find((ruleset) => ruleset.name === RULESET_NAME);
  const todo = `Check Settings → Rules → Rulesets → ${RULESET_NAME} (README, "Contributing and deploy flow").`;
  if (!summary) return { status: 'FAIL', detail: `no ruleset named ${RULESET_NAME}`, todo };
  const ruleset = await github.json<Ruleset>(`${API_REPO}/rulesets/${summary.id}`);
  if (ruleset.enforcement !== 'active')
    return { status: 'FAIL', detail: `enforcement is ${ruleset.enforcement}`, todo };
  const rules = ruleset.rules ?? [];
  const types = new Set(rules.map((rule) => rule.type));
  const missing = REQUIRED_RULES.filter((type) => !types.has(type));
  const checks = rules
    .filter((rule) => rule.type === 'required_status_checks')
    .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
    .map((check) => check.context);
  if (types.has('required_status_checks') && !checks.includes(REQUIRED_CHECK)) {
    missing.push(`the "${REQUIRED_CHECK}" check`);
  }
  if (missing.length > 0) return { status: 'WARN', detail: `active, but missing: ${missing.join(', ')}`, todo };
  return { status: 'OK', detail: `active; PR, "${REQUIRED_CHECK}" check, no force push, no deletion` };
}

async function checkActionsEnabled({ github }: Context): Promise<Outcome> {
  const permissions = await github.json<{ enabled: boolean }>(`${API_REPO}/actions/permissions`);
  if (permissions.enabled) return { status: 'OK', detail: 'enabled' };
  return { status: 'FAIL', detail: 'Actions are turned off', todo: 'Settings → Actions → General → Allow actions.' };
}

async function checkWorkflowPermissions({ github }: Context): Promise<Outcome> {
  const settings = await github.json<{
    default_workflow_permissions: string;
    can_approve_pull_request_reviews: boolean;
  }>(`${API_REPO}/actions/permissions/workflow`);
  const problems = [
    ...(settings.default_workflow_permissions === 'read'
      ? []
      : [`default permissions are ${settings.default_workflow_permissions}`]),
    ...(settings.can_approve_pull_request_reviews ? ['Actions may create or approve PRs'] : []),
  ];
  if (problems.length === 0) return { status: 'OK', detail: 'read-only; Actions can’t create or approve PRs' };
  return {
    status: 'FAIL',
    detail: problems.join('; '),
    todo:
      'Settings → Actions → General → Workflow permissions: "Read repository contents", and clear "Allow GitHub ' +
      'Actions to create and approve pull requests".',
  };
}

const LIVE_PAGES: { path: string; status: number; type?: string }[] = [
  { path: '/', status: 200 },
  { path: '/resume', status: 200 },
  { path: '/resume.pdf', status: 200, type: 'application/pdf' },
  { path: MISSING_PAGE, status: 404 },
];

async function checkLiveSite({ anon, siteUrl }: Context): Promise<Outcome> {
  const results = await Promise.all(
    LIVE_PAGES.map(async (page) => {
      try {
        const { status, type } = await statusOf(anon, new URL(page.path, siteUrl).toString());
        const wrongType = page.type !== undefined && !type.includes(page.type);
        const ok = status === page.status && !wrongType;
        return { ok, error: false, text: `${page.path} ${status}${wrongType ? ` (${type || 'no type'})` : ''}` };
      } catch (error) {
        return { ok: false, error: true, text: `${page.path} ${describeError(error).detail}` };
      }
    }),
  );
  const detail = results.map((result) => result.text).join(', ');
  if (results.every((result) => result.ok)) return { status: 'OK', detail: `${siteUrl}: ${detail}` };
  const mismatch = results.some((result) => !result.ok && !result.error);
  return {
    status: mismatch ? 'FAIL' : 'WARN',
    detail: `${siteUrl}: ${detail} (want 200, 200, 200 PDF, 404)`,
    todo: mismatch
      ? 'Check the last deploy (gh run list --workflow deploy.yml) and the Cloudflare dashboard; npm run test:live shows more.'
      : 'The site couldn’t be reached from here; check the network, then run the report again.',
  };
}

async function checkReminderIssues({ github }: Context): Promise<Outcome> {
  const issues = await github.json<{ number: number; title: string; pull_request?: unknown }[]>(
    `${API_REPO}/issues?state=open&per_page=100`,
  );
  const reminders = issues.filter((issue) => !issue.pull_request && issue.title.startsWith(ISSUE_MARKER));
  if (reminders.length === 0) return { status: 'OK', detail: `no open "${ISSUE_MARKER}" issues` };
  return {
    status: 'WARN',
    detail: reminders.map((issue) => `#${issue.number} ${issue.title}`).join('; '),
    todo: 'Do what the issue says (merge a real PR, or re-enable deploy.yml); the watchdog closes it on its next run.',
  };
}

// --- the report ---

export interface HealthOptions {
  fetch: typeof fetch;
  exec: Exec;
  /** The parent's env. Children get childEnv() of it; the token is passed separately. */
  env: Env;
  token: string | null;
  /** Why there's no token (shown in the WARN lines), when token is null. */
  tokenProblem?: string;
  now: Date;
  nodeVersion: string;
  /** package.json "engines.node" */
  engines: string;
  /** .nvmrc's text */
  nvmrc: string;
  siteUrl: string;
  dailyCron: DailyCron;
  /** package.json: npm outdated's result is checked against its direct dependencies. */
  packageJson: PackageJson;
  /** nodeModulesState() of the working copy: npm outdated runs only when it's complete. */
  nodeModules: NodeModulesState;
  timeoutMs?: number;
}

export async function runHealth(options: HealthOptions): Promise<CheckResult[]> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const context: Context = {
    run: commandRunner(options.exec, options.env, timeoutMs),
    github: gitHub(options.fetch, options.token, options.tokenProblem ?? 'not logged in', timeoutMs),
    anon: anonymous(options.fetch, timeoutMs),
    now: options.now,
    nodeVersion: options.nodeVersion,
    engines: options.engines,
    nvmrc: options.nvmrc,
    siteUrl: options.siteUrl,
    dailyCron: options.dailyCron,
    packageJson: options.packageJson,
    nodeModules: options.nodeModules,
  };
  const checks: [string, (context: Context) => Promise<Outcome>][] = [
    ['Branch', checkBranch],
    ['Working tree', checkWorkingTree],
    ['node_modules', checkNodeModules],
    ['main vs origin/main', checkMainVsOrigin],
    ['Node version', checkNode],
    ['npm audit', checkAudit],
    ['npm outdated', checkOutdated],
    ['Dependabot alerts', checkDependabot],
    ['Secret scanning alerts', checkSecretScanning],
    ['Code scanning alerts', checkCodeScanning],
    [`${DEPLOY_WORKFLOW} runs`, checkDeployRuns],
    ['Daily build', checkDailyBuild],
    [`${DEPLOY_WORKFLOW} state`, checkDeployState],
    ['Watchdog', checkWatchdog],
    ['60-day rule', checkSixtyDays],
    ['Profile public (anonymous)', (ctx) => checkPublic(ctx.anon, PROFILE_URL)],
    ['Repo public (anonymous)', (ctx) => checkPublic(ctx.anon, REPO_URL)],
    ['Repo visibility and Issues', checkRepoSettings],
    [`${RULESET_NAME} ruleset`, checkRuleset],
    ['Actions enabled', checkActionsEnabled],
    ['Workflow permissions', checkWorkflowPermissions],
    ['Live site', checkLiveSite],
    [`${ISSUE_MARKER} issues`, checkReminderIssues],
  ];
  return Promise.all(checks.map(([name, check]) => guard(name, () => check(context))));
}

/** The Markdown table, a summary line, and "What to do" for WARN and FAIL only (FAIL first). Masked. */
export function formatReport(results: CheckResult[], mask: (text: string) => string = (text) => text): string {
  const cell = (text: string) => text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  const count = (status: Status) => results.filter((result) => result.status === status).length;
  const lines = [
    '| Status | Check | Detail |',
    '|---|---|---|',
    ...results.map((result) => `| ${result.status} | ${cell(result.name)} | ${cell(result.detail)} |`),
    '',
    `Summary: ${count('OK')} OK, ${count('WARN')} WARN, ${count('FAIL')} FAIL`,
    '',
  ];
  const problems = [
    ...results.filter((result) => result.status === 'FAIL'),
    ...results.filter((result) => result.status === 'WARN'),
  ];
  if (problems.length === 0) {
    lines.push('Nothing to do.');
  } else {
    lines.push('What to do');
    for (const result of problems) lines.push(`- ${result.status} ${result.name}: ${result.todo ?? 'see the detail.'}`);
  }
  return mask(lines.join('\n'));
}
