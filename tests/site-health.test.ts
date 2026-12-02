// The read-only health report (Task 2.28; scripts/health/site-health.ts): OK, WARN and FAIL for every check through a
// fake fetch and a fake exec; the anonymous visibility checks (a 404 is the 2026-11-28 "account flagged" symptom);
// a 403 or a missing token is a WARN and the rest still runs; read-only by construction (GET only, the command
// allow-list); the token only ever goes to api.github.com (never through a redirect); child processes get no secrets;
// and no token, phone or email ever reaches the printed report. Nothing here logs page text or the email.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_COMMANDS,
  CommandNotAllowedError,
  MISSING_PAGE,
  NO_PROMPT_ENV,
  OUTDATED_COMMAND,
  PROFILE_URL,
  REPO,
  REPO_URL,
  childEnv,
  commandRunner,
  decisionLine,
  formatReport,
  hoursMinutes,
  isSecretEnvName,
  lateness,
  makeMasker,
  matchesNvmrc,
  outdatedProblem,
  parseDailyCron,
  parseSiteUrl,
  readOutdated,
  readPhoneFromDotEnv,
  registryFetches,
  resolveToken,
  runHealth,
  satisfiesRange,
  type CheckResult,
  type Exec,
  type ExecResult,
  type HealthOptions,
  type NodeModulesState,
  type PackageJson,
  NODE_MODULES_TODO,
  OUTDATED_REGISTRY_TODO,
  OUTDATED_SKIPPED,
  nodeModulesLine,
  nodeModulesState,
  outdatedRecheckTodo,
} from '../scripts/health/site-health.ts';

const ROOT = path.join(import.meta.dirname, '..');
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-29T14:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

// Fakes only: none of these is a real token, phone or address.
const TOKEN = 'ghp_FAKEfakeFAKEfake0123456789abcdefABCD';
const PHONE = '+972 55-555-0199';
const EMAIL = 'someone@example.com';
const SITE = 'https://site.example/';
const API = `https://api.github.com/repos/${REPO}`;
const LOG_URL = 'https://logs.example/job-88?sig=abc';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

// --- fakes ---

type Route = () => Response;
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
const page = (status: number, type = 'text/html') =>
  new Response('<p>page</p>', { status, headers: { 'content-type': type } });

const run = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  created_at: ago(1),
  run_started_at: ago(1),
  ...overrides,
});

function defaultRoutes(): Map<string, Route> {
  return new Map<string, Route>([
    [API, () => json({ visibility: 'public', has_issues: true, default_branch: 'main' })],
    [`${API}/commits/main`, () => json({ commit: { committer: { date: ago(3) } } })],
    [`${API}/dependabot/alerts?state=open&per_page=100`, () => json([])],
    [`${API}/secret-scanning/alerts?state=open&per_page=100`, () => json([])],
    [`${API}/code-scanning/alerts?state=open&per_page=100`, () => json([])],
    [
      `${API}/actions/workflows/deploy.yml/runs?per_page=5`,
      () =>
        json({
          total_count: 120,
          workflow_runs: [
            run({ event: 'schedule', created_at: '2026-11-29T10:00:00Z' }),
            run({ event: 'push', created_at: ago(1) }),
            run({ event: 'pull_request', created_at: ago(2) }),
          ],
        }),
    ],
    [
      `${API}/actions/workflows/deploy.yml/runs?event=schedule&per_page=1`,
      () =>
        json({
          total_count: 30,
          workflow_runs: [
            run({ event: 'schedule', created_at: '2026-11-29T03:17:05Z', run_started_at: '2026-11-29T11:00:00Z' }),
          ],
        }),
    ],
    [`${API}/actions/workflows/deploy.yml`, () => json({ state: 'active' })],
    [`${API}/actions/workflows/daily-build-watch.yml`, () => json({ state: 'active' })],
    [
      `${API}/actions/workflows/daily-build-watch.yml/runs?per_page=5`,
      () =>
        json({
          total_count: 3,
          workflow_runs: [
            run({ id: 99, event: 'pull_request', created_at: '2026-11-29T12:00:00Z' }),
            run({
              id: 77,
              event: 'schedule',
              created_at: '2026-11-29T06:10:00Z',
              run_started_at: '2026-11-29T06:10:00Z',
            }),
          ],
        }),
    ],
    [`${API}/actions/runs/77/jobs`, () => json({ jobs: [{ id: 88 }] })],
    [`${API}/actions/jobs/88/logs`, () => new Response(null, { status: 302, headers: { location: LOG_URL } })],
    [
      LOG_URL,
      () =>
        new Response(
          '2026-11-29T06:10:01Z Default branch main: last commit ...\n' +
            '2026-11-29T06:10:01Z Nothing to do: all good: last commit 3 days ago, deploy.yml is active\n',
          { status: 200 },
        ),
    ],
    [PROFILE_URL, () => page(200)],
    [REPO_URL, () => page(200)],
    [`${API}/rulesets`, () => json([{ id: 5, name: 'protect-main', enforcement: 'active' }])],
    [
      `${API}/rulesets/5`,
      () =>
        json({
          id: 5,
          name: 'protect-main',
          enforcement: 'active',
          rules: [
            { type: 'deletion' },
            { type: 'non_fast_forward' },
            { type: 'pull_request' },
            { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build' }] } },
          ],
        }),
    ],
    [`${API}/actions/permissions`, () => json({ enabled: true })],
    [
      `${API}/actions/permissions/workflow`,
      () => json({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }),
    ],
    [`${SITE}`, () => page(200)],
    [`${SITE}resume`, () => page(200)],
    [`${SITE}resume.pdf`, () => page(200, 'application/pdf')],
    [`${SITE}${MISSING_PAGE.slice(1)}`, () => page(404)],
    [`${API}/issues?state=open&per_page=100`, () => json([])],
  ]);
}

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });

const OUTDATED = OUTDATED_COMMAND.join(' ');
/** The direct dependencies of the fake package.json (one scoped, so the %2f name is covered). */
const PACKAGE_JSON: PackageJson = {
  dependencies: { astro: '^7.4.7' },
  devDependencies: { eslint: '^10.15.0', '@types/react': '^19.3.0' },
};
const COMPLETE: NodeModulesState = { status: 'complete', problems: [], checked: 3 };
const MISSING: NodeModulesState = { status: 'missing', problems: [], checked: 3 };
/** npm's --loglevel=http lines, one per packument fetch, as npm 10 prints them. */
const fetchLog = (fetches: [string, number][]) =>
  fetches
    .map(
      ([name, status]) =>
        `npm http fetch GET ${status} https://registry.npmjs.org/${name.replace('/', '%2f')} 812ms (cache revalidated)`,
    )
    .join('\n');
const ALL_FETCHED = fetchLog([
  ['astro', 200],
  ['eslint', 200],
  ['@types/react', 200],
]);
/** An npm outdated reply: exit 1 when something is outdated, every packument fetched. */
const outdated = (packages: Record<string, unknown>, stderr = ALL_FETCHED): ExecResult => ({
  code: Object.keys(packages).length ? 1 : 0,
  stdout: JSON.stringify(packages),
  stderr,
});

function defaultCommands(): Map<string, ExecResult> {
  const audit = { metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } };
  return new Map([
    ['git rev-parse --abbrev-ref HEAD', ok('task/2-28-site-health\n')],
    ['git status --porcelain', ok('')],
    ['git rev-parse main', ok(`${SHA}\n`)],
    ['git rev-parse origin/main', ok(`${SHA}\n`)],
    ['git ls-remote origin refs/heads/main', ok(`${SHA}\trefs/heads/main\n`)],
    ['git rev-list --left-right --count main...origin/main', ok('0\t0\n')],
    ['npm audit --json', ok(JSON.stringify(audit))],
    [OUTDATED, outdated({})],
    ['gh auth token', ok(`${TOKEN}\n`)],
  ]);
}

interface RecordedRequest {
  url: string;
  method: string;
  auth: string | null;
  redirect: string | undefined;
}

interface ExecCall {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  timeoutMs: number;
}

/** A parent env full of things that must never reach a child process. */
const PARENT_ENV = {
  PATH: '/usr/bin',
  HOME: '/home/user',
  GITHUB_TOKEN: TOKEN,
  GH_TOKEN: TOKEN,
  CV_PHONE: PHONE,
  CLOUDFLARE_API_TOKEN: 'cf-token',
  CLOUDFLARE_ACCOUNT_ID: 'cf-account',
  NPM_TOKEN: 'npm-token',
  Some_Secret: 'shh',
  api_key: 'k',
  Github_Token: TOKEN,
};

function world() {
  const routes = defaultRoutes();
  const commands = defaultCommands();
  const requests: RecordedRequest[] = [];
  const execCalls: ExecCall[] = [];

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({ url, method: init?.method ?? 'GET', auth: headers.get('Authorization'), redirect: init?.redirect });
    const route = routes.get(url);
    return route ? route() : json({ message: 'Not Found' }, 404);
  }) as typeof fetch;

  const exec: Exec = async (command, args, options) => {
    execCalls.push({ command, args, ...options });
    return commands.get([command, ...args].join(' ')) ?? { code: 1, stdout: '', stderr: 'unknown command' };
  };

  async function check(overrides: Partial<HealthOptions> = {}) {
    const results = await runHealth({
      fetch: fakeFetch,
      exec,
      env: PARENT_ENV,
      token: TOKEN,
      now: NOW,
      nodeVersion: 'v22.23.5',
      engines: '>=22.23.4 <23',
      nvmrc: '22\n',
      siteUrl: SITE,
      dailyCron: { hour: 3, minute: 17 },
      packageJson: PACKAGE_JSON,
      nodeModules: COMPLETE,
      ...overrides,
    });
    const report = formatReport(results, makeMasker({ tokens: [TOKEN], phones: [PHONE] }));
    return { results, report, get: (name: string) => find(results, name) };
  }

  return { routes, commands, requests, execCalls, check, fetch: fakeFetch, exec };
}

function find(results: CheckResult[], name: string): CheckResult {
  const result = results.find((candidate) => candidate.name === name);
  assert.ok(result, `no check named "${name}"`);
  return result;
}

async function one(name: string, setup: (w: ReturnType<typeof world>) => void = () => {}) {
  const w = world();
  setup(w);
  const { get } = await w.check();
  return get(name);
}

const failed = (overrides: Record<string, unknown> = {}) => run({ conclusion: 'failure', ...overrides });

// --- the whole report ---

test('everything healthy: 23 checks, all OK, and "Nothing to do."', async () => {
  const { results, report } = await world().check();
  assert.equal(results.length, 23);
  assert.deepEqual(
    results.filter((result) => result.status !== 'OK').map((result) => `${result.name}: ${result.detail}`),
    [],
  );
  assert.match(report, /^\| Status \| Check \| Detail \|$/m);
  assert.match(report, /Summary: 23 OK, 0 WARN, 0 FAIL/);
  assert.match(report, /Nothing to do\./);
});

test('formatReport: "What to do" lists only WARN and FAIL, FAIL first, and pipes in a detail are escaped', () => {
  const report = formatReport([
    { name: 'A', status: 'OK', detail: 'fine', todo: 'never shown' },
    { name: 'B', status: 'WARN', detail: 'a | b', todo: 'do b' },
    { name: 'C', status: 'FAIL', detail: 'broken', todo: 'do c' },
  ]);
  const todo = report.slice(report.indexOf('What to do'));
  assert.deepEqual(todo.split('\n').slice(1), ['- FAIL C: do c', '- WARN B: do b']);
  assert.ok(!report.includes('never shown'));
  assert.match(report, /\| WARN \| B \| a \\\| b \|/);
  assert.match(report, /Summary: 1 OK, 1 WARN, 1 FAIL/);
});

// --- a. local repo ---

test('branch: OK with its name', async () => {
  assert.deepEqual(await one('Branch'), { name: 'Branch', status: 'OK', detail: 'on task/2-28-site-health' });
});

test('working tree: clean is OK, changes are a WARN with the count', async () => {
  assert.equal((await one('Working tree')).status, 'OK');
  const dirty = await one('Working tree', (w) => w.commands.set('git status --porcelain', ok(' M a.ts\n?? b.ts\n')));
  assert.equal(dirty.status, 'WARN');
  assert.match(dirty.detail, /2 changed or untracked files/);
});

// Task 2.32: on 2026-11-30 node_modules had been deleted, and npm outdated returned 6 of 16.
test('nodeModulesState: missing, incomplete (not installed, or not the lockfile version) and complete', () => {
  const lock = {
    '': {},
    'node_modules/astro': { version: '7.4.7' },
    'node_modules/eslint': { version: '10.15.0' },
  };
  const installed = (versions: Record<string, string>) => (name: string) => versions[name] ?? null;
  const all = { astro: '7.4.7', eslint: '10.15.0', '@types/react': '19.3.0' };

  assert.deepEqual(nodeModulesState(PACKAGE_JSON, lock, false, installed(all)), MISSING);
  assert.deepEqual(nodeModulesState(PACKAGE_JSON, lock, true, installed(all)), COMPLETE);
  // @types/react has no lockfile entry here: being installed is enough.
  const incomplete = nodeModulesState(
    PACKAGE_JSON,
    lock,
    true,
    installed({ astro: '7.4.6', '@types/react': '19.3.0' }),
  );
  assert.equal(incomplete.status, 'incomplete');
  assert.deepEqual(incomplete.problems, ['astro 7.4.6, lockfile 7.4.7', 'eslint not installed']);
  // No lockfile at all: presence only.
  assert.equal(nodeModulesState(PACKAGE_JSON, null, true, installed({ ...all, astro: '1.0.0' })).status, 'complete');

  assert.deepEqual(nodeModulesLine(COMPLETE), {
    ok: true,
    detail: 'all 3 direct dependencies installed, matching the lockfile',
  });
  assert.deepEqual(nodeModulesLine(MISSING), {
    ok: false,
    detail: 'node_modules missing or incomplete: run npm ci (no node_modules folder)',
  });
  const many: NodeModulesState = {
    status: 'incomplete',
    problems: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `${name} not installed`),
    checked: 7,
  };
  assert.match(nodeModulesLine(many).detail, /\(a not installed, .*e not installed, \+2 more\)$/);
});

test('node_modules: right after the working tree; missing or incomplete is a WARN saying to run npm ci', async () => {
  const healthy = await world().check();
  const names = healthy.results.map((result) => result.name);
  assert.equal(names.indexOf('node_modules'), names.indexOf('Working tree') + 1);
  assert.equal(healthy.get('node_modules').status, 'OK');

  const incomplete: NodeModulesState = { status: 'incomplete', problems: ['eslint not installed'], checked: 3 };
  const { get, report } = await world().check({ nodeModules: incomplete });
  assert.deepEqual(get('node_modules'), {
    name: 'node_modules',
    status: 'WARN',
    detail: 'node_modules missing or incomplete: run npm ci (eslint not installed)',
    todo: NODE_MODULES_TODO,
  });
  assert.match(report, /- WARN node_modules: Run npm ci \(never npm i\), then run the report again\./);
});

test("npm outdated is not run without a complete node_modules: its result can't be trusted until npm ci", async () => {
  for (const nodeModules of [MISSING, { status: 'incomplete', problems: ['astro not installed'], checked: 3 }]) {
    const w = world();
    // What npm printed on 2026-11-30: a short list, with packages it never fetched.
    w.commands.set(OUTDATED, outdated({}, fetchLog([['astro', 200]])));
    const outdatedLine = (await w.check({ nodeModules: nodeModules as NodeModulesState })).get('npm outdated');
    assert.deepEqual(outdatedLine, {
      name: 'npm outdated',
      status: 'WARN',
      detail: OUTDATED_SKIPPED,
      todo: NODE_MODULES_TODO,
    });
    assert.match(outdatedLine.detail, /can't be trusted until npm ci/);
    assert.doesNotMatch(outdatedLine.detail, /couldn't check|no registry response/);
    assert.ok(!w.execCalls.some((call) => call.command === 'npm' && call.args[0] === 'outdated'));
  }
});

test('the "npm couldn\'t check" advice: npm ci first when node_modules is not complete, else rerun then registry', () => {
  assert.equal(outdatedRecheckTodo(MISSING), NODE_MODULES_TODO);
  assert.equal(
    outdatedRecheckTodo({ status: 'incomplete', problems: ['x not installed'], checked: 1 }),
    NODE_MODULES_TODO,
  );
  assert.equal(outdatedRecheckTodo(COMPLETE), OUTDATED_REGISTRY_TODO);
  assert.ok(OUTDATED_REGISTRY_TODO.indexOf('Run the report again') < OUTDATED_REGISTRY_TODO.indexOf('registry'));
});

test('main vs origin: equal is OK; behind, a stale origin/main ref, or ls-remote failing are WARNs', async () => {
  assert.equal((await one('main vs origin/main')).status, 'OK');

  const behind = await one('main vs origin/main', (w) => {
    w.commands.set('git rev-parse main', ok(OTHER_SHA));
    w.commands.set('git rev-list --left-right --count main...origin/main', ok('0\t3'));
  });
  assert.equal(behind.status, 'WARN');
  assert.match(behind.detail, /0 ahead and 3 behind/);
  assert.match(behind.todo ?? '', /git pull/);

  const ahead = await one('main vs origin/main', (w) => {
    w.commands.set('git rev-parse main', ok(OTHER_SHA));
    w.commands.set('git rev-list --left-right --count main...origin/main', ok('2\t0'));
  });
  assert.match(ahead.todo ?? '', /move them to a branch/);

  const stale = await one('main vs origin/main', (w) =>
    w.commands.set('git ls-remote origin refs/heads/main', ok(`${OTHER_SHA}\trefs/heads/main`)),
  );
  assert.equal(stale.status, 'WARN');
  assert.match(stale.detail, /origin\/main ref .* is behind GitHub's main/);

  const offline = await one('main vs origin/main', (w) =>
    w.commands.set('git ls-remote origin refs/heads/main', {
      code: null,
      stdout: '',
      stderr: '',
      error: 'timed out after 15 s',
    }),
  );
  assert.equal(offline.status, 'WARN');
  assert.match(offline.detail, /couldn't read origin's main: .*timed out after 15 s/);
});

// --- b. Node ---

test('node: in engines and .nvmrc is OK; another .nvmrc major is a WARN; outside engines is a FAIL', async () => {
  const w = world();
  assert.equal((await w.check()).get('Node version').status, 'OK');
  assert.equal((await w.check({ nvmrc: '24' })).get('Node version').status, 'WARN');
  const old = (await w.check({ nodeVersion: 'v22.20.0' })).get('Node version');
  assert.equal(old.status, 'FAIL');
  assert.match(old.detail, /outside engines ">=22\.23\.4 <23"/);
  assert.equal((await w.check({ nodeVersion: 'v23.0.0' })).get('Node version').status, 'FAIL');
});

test('satisfiesRange and matchesNvmrc', () => {
  assert.equal(satisfiesRange('v22.23.4', '>=22.23.4 <23'), true);
  assert.equal(satisfiesRange('22.23.3', '>=22.23.4 <23'), false);
  assert.equal(satisfiesRange('23.0.0', '>=22.23.4 <23'), false);
  assert.equal(satisfiesRange('22.1.0', '22.1.0'), true);
  assert.equal(matchesNvmrc('v22.23.5', '22\n'), true);
  assert.equal(matchesNvmrc('v22.23.5', '22.23'), true);
  assert.equal(matchesNvmrc('v220.1.0', '22'), false);
});

test('the real package.json engines and .nvmrc parse', () => {
  const engines = (
    JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { engines: { node: string } }
  ).engines.node;
  const nvmrc = fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8');
  assert.doesNotThrow(() => satisfiesRange('v22.23.5', engines));
  assert.match(nvmrc.trim(), /^\d+(\.\d+){0,2}$/);
});

// --- c. dependencies ---

const audit = (counts: Record<string, number>) =>
  ok(
    JSON.stringify({
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, ...counts } },
    }),
  );

test('npm audit: 0 is OK, moderate is a WARN, high is a FAIL, and a failed audit is a WARN', async () => {
  assert.equal((await one('npm audit')).detail, '0 vulnerabilities');
  const moderate = await one('npm audit', (w) =>
    w.commands.set('npm audit --json', { ...audit({ moderate: 2 }), code: 1 }),
  );
  assert.equal(moderate.status, 'WARN');
  assert.match(moderate.detail, /2 vulnerabilities \(2 moderate\)/);
  const high = await one('npm audit', (w) =>
    w.commands.set('npm audit --json', { ...audit({ high: 1, low: 1 }), code: 1 }),
  );
  assert.equal(high.status, 'FAIL');
  assert.match(high.detail, /1 high, 1 low/);
  const offline = await one('npm audit', (w) =>
    w.commands.set('npm audit --json', {
      code: 1,
      stdout: JSON.stringify({ error: { summary: 'request to registry failed' } }),
      stderr: '',
    }),
  );
  assert.equal(offline.status, 'WARN');
  assert.match(offline.detail, /request to registry failed/);
});

test('npm outdated: within the same major is OK with the count; behind a major is a WARN; never a FAIL', async () => {
  assert.equal((await one('npm outdated')).detail, 'everything is up to date');
  const minor = await one('npm outdated', (w) =>
    w.commands.set(
      OUTDATED,
      outdated({
        astro: { current: '7.4.7', wanted: '7.5.0', latest: '7.5.0' },
        eslint: { current: '10.15.0', wanted: '10.16.0', latest: '10.16.1' },
      }),
    ),
  );
  assert.deepEqual([minor.status, minor.detail], ['OK', '2 outdated, all within their major version']);
  const major = await one('npm outdated', (w) =>
    w.commands.set(
      OUTDATED,
      outdated({
        astro: { current: '7.4.7', wanted: '7.4.7', latest: '8.0.0' },
        eslint: { current: '10.15.0', wanted: '10.16.0', latest: '10.16.1' },
      }),
    ),
  );
  assert.equal(major.status, 'WARN');
  assert.match(major.detail, /2 outdated, 1 behind a major: astro 7\.4\.7 → 8\.0\.0/);
});

// Task 2.30: npm outdated skips a package whose packument fetch fails (ETARGET/E404, and a 403 in practice) without
// any error, so the list just gets shorter. On 2026-11-29 and 11-30 the same lockfile gave 16 (WARN) and 6 (OK).
test('npm outdated: a package npm skipped (failed fetch) is a WARN naming it, not a shorter "all fine" list', async () => {
  const skipped = await one('npm outdated', (w) =>
    w.commands.set(
      OUTDATED,
      // astro is listed; eslint and @types/react got a 403, so npm left them out (eslint is really a major behind).
      outdated(
        { astro: { current: '7.4.7', wanted: '7.4.13', latest: '7.4.13' } },
        fetchLog([
          ['astro', 200],
          ['eslint', 403],
          ['@types/react', 403],
        ]),
      ),
    ),
  );
  // Before 2.30 this was OK: "1 outdated, all within their major version".
  assert.equal(skipped.status, 'WARN');
  assert.equal(
    skipped.detail,
    "1 outdated, all within their major version; npm couldn't check 2: @types/react (HTTP 403), eslint (HTTP 403)",
  );
  // node_modules is complete here, so the advice is a rerun, then the registry (Task 2.32), never "npm view" alone.
  assert.equal(skipped.todo, OUTDATED_REGISTRY_TODO);
  assert.match(skipped.todo ?? '', /^Run the report again\. .*check the registry: npm ping/);
  assert.doesNotMatch(skipped.todo ?? '', /deps-fix/);

  const missing = await one('npm outdated', (w) => w.commands.set(OUTDATED, outdated({}, fetchLog([['astro', 200]]))));
  assert.equal(missing.status, 'WARN');
  assert.match(missing.detail, /npm couldn't check 2: @types\/react \(no registry response\), eslint \(no registry/);
});

test('npm outdated: 304 Not Modified counts as checked, like a 2xx; a retry that succeeds counts too', async () => {
  const result = await one('npm outdated', (w) =>
    w.commands.set(
      OUTDATED,
      outdated(
        {},
        fetchLog([
          ['astro', 304],
          ['eslint', 503],
          ['eslint', 200],
          ['@types/react', 304],
        ]),
      ),
    ),
  );
  assert.deepEqual([result.status, result.detail], ['OK', 'everything is up to date']);
});

test('npm outdated: no npm http log lines at all is one WARN (unverified), not every dependency listed', async () => {
  const result = await one('npm outdated', (w) =>
    w.commands.set(
      OUTDATED,
      outdated({ astro: { current: '7.4.7', wanted: '7.4.13', latest: '7.4.13' } }, 'some future log format\n'),
    ),
  );
  assert.equal(result.status, 'WARN');
  assert.equal(
    result.detail,
    "1 outdated, all within their major version; couldn't read npm's http log lines; the outdated check can't be verified",
  );
  assert.doesNotMatch(result.detail, /astro \(|eslint|@types/);
});

test('npm outdated: an {"error": …} reply is an error line, not "1 outdated"; non-JSON too', async () => {
  const npmError = await one('npm outdated', (w) =>
    w.commands.set(OUTDATED, {
      code: 1,
      stdout: JSON.stringify({ error: { code: 'ECONNRESET', summary: 'request to registry failed, reason: reset' } }),
      stderr: '',
    }),
  );
  assert.equal(npmError.status, 'WARN');
  assert.match(npmError.detail, /request to registry failed, reason: reset/);
  assert.doesNotMatch(npmError.detail, /outdated,/);
  const garbage = await one('npm outdated', (w) => w.commands.set(OUTDATED, { code: 1, stdout: 'oops', stderr: '' }));
  assert.match(garbage.detail, /output is not JSON/);
});

test('registryFetches(): unscoped and scoped names (%2f or two segments), statuses kept, other lines ignored', () => {
  const fetches = registryFetches(
    [
      'npm http fetch GET 200 https://registry.npmjs.org/astro 120ms (cache revalidated)',
      'npm http fetch GET 304 https://registry.npmjs.org/@types%2freact 99ms',
      'npm http fetch GET 403 https://mirror.example/npm/@scope/name 10ms',
      'npm http fetch GET 500 https://registry.npmjs.org/astro 10ms',
      'npm http fetch POST 200 https://registry.npmjs.org/-/npm/v1/security/advisories/bulk 1ms',
      'npm warn something else',
    ].join('\r\n'),
  );
  assert.deepEqual(Object.fromEntries(fetches), {
    astro: [200, 500],
    '@types/react': [304],
    '@scope/name': [403],
  });
});

test('readOutdated(): only registry specs are checked (file:, git and npm: aliases are not fetched by name)', async () => {
  const run = commandRunner(async () => outdated({}, fetchLog([['astro', 200]])), {});
  const read = await readOutdated(run, {
    dependencies: { astro: '^7.4.7', local: 'file:../local', fork: 'github:me/fork', alias: 'npm:other@^1' },
  });
  assert.deepEqual([read.verified, read.unchecked], [true, []]);
  assert.equal(outdatedProblem(read), null);
});

test('npm missing: a WARN with the reason, and the other checks still run', async () => {
  const w = world();
  w.commands.set('npm audit --json', { code: null, stdout: '', stderr: '', error: 'spawn npm ENOENT' });
  const { get, results } = await w.check();
  assert.equal(get('npm audit').status, 'WARN');
  assert.match(get('npm audit').detail, /spawn npm ENOENT/);
  assert.equal(results.filter((result) => result.status === 'OK').length, 22);
});

// --- d. GitHub security ---

test('Dependabot: none is OK, moderate is a WARN with package names, high is a FAIL', async () => {
  assert.equal((await one('Dependabot alerts')).status, 'OK');
  const alert = (severity: string, name: string) => ({
    security_advisory: { severity },
    security_vulnerability: { severity, package: { name } },
  });
  const moderate = await one('Dependabot alerts', (w) =>
    w.routes.set(`${API}/dependabot/alerts?state=open&per_page=100`, () =>
      json([alert('medium', 'undici'), alert('low', 'minimatch'), alert('medium', 'undici')]),
    ),
  );
  assert.equal(moderate.status, 'WARN');
  assert.equal(moderate.detail, '3 open (2 medium, 1 low): minimatch, undici');
  const high = await one('Dependabot alerts', (w) =>
    w.routes.set(`${API}/dependabot/alerts?state=open&per_page=100`, () => json([alert('high', 'astro')])),
  );
  assert.equal(high.status, 'FAIL');
});

test('dependency problems point to /deps-fix (one direction only): Dependabot, npm audit and npm outdated', async () => {
  const w = world();
  w.routes.set(`${API}/dependabot/alerts?state=open&per_page=100`, () =>
    json([{ security_advisory: { severity: 'high' }, security_vulnerability: { package: { name: 'undici' } } }]),
  );
  w.commands.set('npm audit --json', { ...audit({ moderate: 1 }), code: 1 });
  w.commands.set(OUTDATED, outdated({ astro: { current: '7.4.7', wanted: '7.4.7', latest: '8.0.0' } }));
  const { get, report } = await w.check();
  for (const name of ['Dependabot alerts', 'npm audit', 'npm outdated']) {
    assert.notEqual(get(name).status, 'OK', name);
    assert.match(get(name).todo ?? '', /Run \/deps-fix on a task branch \(or npm run deps:report for the details\)/);
  }
  assert.match(get('npm audit').todo ?? '', /Never npm audit fix/);
  assert.equal((report.match(/\/deps-fix/g) ?? []).length, 3);
  // Healthy dependency checks don't mention it.
  const healthy = await world().check();
  assert.ok(!healthy.report.includes('/deps-fix'));
});

test('secret scanning: none is OK; any open alert is a FAIL with the count only; a 403 is a WARN', async () => {
  assert.equal((await one('Secret scanning alerts')).status, 'OK');
  const open = await one('Secret scanning alerts', (w) =>
    w.routes.set(`${API}/secret-scanning/alerts?state=open&per_page=100`, () =>
      json([{ secret_type: 'github_personal_access_token', secret: TOKEN }]),
    ),
  );
  assert.deepEqual([open.status, open.detail], ['FAIL', '1 open alert']);
  const forbidden = await one('Secret scanning alerts', (w) =>
    w.routes.set(`${API}/secret-scanning/alerts?state=open&per_page=100`, () =>
      json({ message: 'Resource not accessible by personal access token' }, 403),
    ),
  );
  assert.equal(forbidden.status, 'WARN');
  assert.match(forbidden.detail, /HTTP 403 \(Resource not accessible by personal access token\): missing permission/);
  assert.match(forbidden.todo ?? '', /gh auth status/);
});

test('code scanning: not set up (404 "no analysis found") is OK; open alerts are a WARN; another 404 is a WARN', async () => {
  const notSetUp = await one('Code scanning alerts', (w) =>
    w.routes.set(`${API}/code-scanning/alerts?state=open&per_page=100`, () =>
      json({ message: 'no analysis found' }, 404),
    ),
  );
  assert.deepEqual([notSetUp.status, notSetUp.detail], ['OK', 'not set up (no analysis; optional)']);
  const open = await one('Code scanning alerts', (w) =>
    w.routes.set(`${API}/code-scanning/alerts?state=open&per_page=100`, () => json([{}, {}])),
  );
  assert.deepEqual([open.status, open.detail], ['WARN', '2 open alerts']);
  const other = await one('Code scanning alerts', (w) =>
    w.routes.set(`${API}/code-scanning/alerts?state=open&per_page=100`, () => json({ message: 'Not Found' }, 404)),
  );
  assert.equal(other.status, 'WARN');
});

// --- e. CI ---

const deployRuns = (w: ReturnType<typeof world>, total: number, runs: unknown[]) =>
  w.routes.set(`${API}/actions/workflows/deploy.yml/runs?per_page=5`, () =>
    json({ total_count: total, workflow_runs: runs }),
  );

test('deploy.yml runs: 0 runs is a FAIL (the flagged-account symptom)', async () => {
  const none = await one('deploy.yml runs', (w) => deployRuns(w, 0, []));
  assert.equal(none.status, 'FAIL');
  assert.match(none.detail, /no runs visible for deploy\.yml: account flagged, or Actions turned off\?/);
  assert.match(none.todo ?? '', /private window/);
});

test('deploy.yml runs: newest finished run failed is a FAIL; an older failure is a WARN; cancelled runs are ignored', async () => {
  const newest = await one('deploy.yml runs', (w) =>
    deployRuns(w, 3, [run({ status: 'in_progress', conclusion: null }), failed({ event: 'push' }), run()]),
  );
  assert.equal(newest.status, 'FAIL');
  assert.match(newest.detail, /newest finished run failed \(push/);
  const older = await one('deploy.yml runs', (w) =>
    deployRuns(w, 3, [run({ conclusion: 'cancelled' }), run(), failed()]),
  );
  assert.equal(older.status, 'WARN');
  const fine = await one('deploy.yml runs');
  assert.equal(fine.status, 'OK');
  assert.match(fine.detail, /^last 5: schedule success 2026-11-29, push success/);
});

const scheduled = (w: ReturnType<typeof world>, overrides: Record<string, unknown>) =>
  w.routes.set(`${API}/actions/workflows/deploy.yml/runs?event=schedule&per_page=1`, () =>
    json({ total_count: 1, workflow_runs: [run({ event: 'schedule', ...overrides })] }),
  );

test('daily build: on time-ish is OK with how late it started; over 12 h late is a WARN', async () => {
  const onTime = await one('Daily build');
  assert.deepEqual([onTime.status, onTime.detail], ['OK', '2026-11-29, success, started 7h43m after 03:17 UTC']);
  const late = await one('Daily build', (w) => scheduled(w, { run_started_at: '2026-11-28T16:00:00Z' }));
  assert.equal(late.status, 'WARN');
  assert.match(late.detail, /started 12h43m after 03:17 UTC/);
});

test('daily build: failed, missed (over 36 h old) or never run are FAILs', async () => {
  const fail = await one('Daily build', (w) =>
    scheduled(w, { conclusion: 'failure', run_started_at: '2026-11-29T04:00:00Z' }),
  );
  assert.equal(fail.status, 'FAIL');
  const missed = await one('Daily build', (w) => scheduled(w, { run_started_at: '2026-11-27T23:00:00Z' }));
  assert.equal(missed.status, 'FAIL');
  assert.match(missed.detail, /nothing newer for 39h00m/);
  const never = await one('Daily build', (w) =>
    w.routes.set(`${API}/actions/workflows/deploy.yml/runs?event=schedule&per_page=1`, () =>
      json({ total_count: 0, workflow_runs: [] }),
    ),
  );
  assert.equal(never.status, 'FAIL');
});

test('lateness and hoursMinutes', () => {
  const cron = { hour: 3, minute: 17 };
  assert.equal(hoursMinutes(lateness(new Date('2026-11-29T11:00:00Z'), cron)), '7h43m');
  assert.equal(hoursMinutes(lateness(new Date('2026-11-29T03:17:00Z'), cron)), '0h00m');
  // Started after midnight UTC for the day before's 03:17 run.
  assert.equal(hoursMinutes(lateness(new Date('2026-11-29T01:00:00Z'), cron)), '21h43m');
});

test('deploy.yml state: active is OK; anything else is a FAIL with the enable command', async () => {
  assert.equal((await one('deploy.yml state')).status, 'OK');
  const disabled = await one('deploy.yml state', (w) =>
    w.routes.set(`${API}/actions/workflows/deploy.yml`, () => json({ state: 'disabled_inactivity' })),
  );
  assert.deepEqual([disabled.status, disabled.detail], ['FAIL', 'disabled_inactivity']);
  assert.match(disabled.todo ?? '', /gh workflow enable deploy\.yml/);
});

test('watchdog: OK with its decision line, skipping PR dry runs', async () => {
  const watchdog = await one('Watchdog');
  assert.equal(watchdog.status, 'OK');
  assert.equal(
    watchdog.detail,
    'last run 2026-11-29 (schedule, success): Nothing to do: all good: last commit 3 days ago, deploy.yml is active',
  );
});

test('watchdog: failed is a FAIL; disabled is a FAIL; stale or unreadable logs are WARNs', async () => {
  const watchRuns = (w: ReturnType<typeof world>, runs: unknown[]) =>
    w.routes.set(`${API}/actions/workflows/daily-build-watch.yml/runs?per_page=5`, () =>
      json({ total_count: runs.length, workflow_runs: runs }),
    );
  const fail = await one('Watchdog', (w) =>
    watchRuns(w, [failed({ id: 77, event: 'schedule', created_at: ago(0.3) })]),
  );
  assert.equal(fail.status, 'FAIL');
  const disabled = await one('Watchdog', (w) =>
    w.routes.set(`${API}/actions/workflows/daily-build-watch.yml`, () => json({ state: 'disabled_manually' })),
  );
  assert.equal(disabled.status, 'FAIL');
  const stale = await one('Watchdog', (w) =>
    watchRuns(w, [run({ id: 77, event: 'schedule', created_at: ago(3), run_started_at: ago(3) })]),
  );
  assert.equal(stale.status, 'WARN');
  const noLog = await one('Watchdog', (w) => w.routes.set(LOG_URL, () => new Response('gone', { status: 410 })));
  assert.equal(noLog.status, 'WARN');
  assert.match(noLog.detail, /couldn't read its log/);
});

test('decisionLine finds each of the watchdog’s decision lines', () => {
  assert.equal(decisionLine('x\n2026 Nothing to do: all good\n'), 'Nothing to do: all good');
  assert.equal(
    decisionLine('t [dry run] would open an issue: [daily build] x\r\n'),
    '[dry run] would open an issue: [daily build] x',
  );
  assert.equal(decisionLine('t close reminder #9\n'), 'close reminder #9');
  assert.equal(decisionLine('nothing here'), null);
});

test('the job log redirect is followed without the token', async () => {
  const w = world();
  await w.check();
  const logApi = w.requests.find((request) => request.url === `${API}/actions/jobs/88/logs`);
  assert.equal(logApi?.redirect, 'manual');
  assert.equal(logApi?.auth, `Bearer ${TOKEN}`);
  const storage = w.requests.find((request) => request.url === LOG_URL);
  assert.ok(storage, 'the Location URL was fetched');
  assert.equal(storage.auth, null);
});

// --- f. the 60-day rule ---

test('60-day rule: 44 days OK, 45 a WARN, 60 a FAIL, using the watchdog’s own day math', async () => {
  const at = (days: number) =>
    one('60-day rule', (w) =>
      w.routes.set(`${API}/commits/main`, () => json({ commit: { committer: { date: ago(days) } } })),
    );
  const fresh = await at(44);
  assert.equal(fresh.status, 'OK');
  assert.equal(fresh.detail, '44 days since the last commit on main; day 60 = 2026-12-15');
  assert.equal((await at(45)).status, 'WARN');
  assert.equal((await at(60)).status, 'FAIL');
});

// --- g. public visibility, anonymous ---

test('profile and repo 404 for logged-out visitors: FAIL, "account flagged?"', async () => {
  const w = world();
  w.routes.set(PROFILE_URL, () => page(404));
  w.routes.set(REPO_URL, () => page(404));
  const { get } = await w.check();
  for (const name of ['Profile public (anonymous)', 'Repo public (anonymous)']) {
    assert.equal(get(name).status, 'FAIL');
    assert.match(get(name).detail, /404 for logged-out visitors: account flagged/);
    assert.match(get(name).todo ?? '', /GitHub Support/);
  }
});

test('profile 200 is OK; a 429 or a network error is a WARN', async () => {
  assert.equal((await one('Profile public (anonymous)')).status, 'OK');
  const limited = await one('Repo public (anonymous)', (w) => w.routes.set(REPO_URL, () => page(429)));
  assert.equal(limited.status, 'WARN');
  const offline = await one('Profile public (anonymous)', (w) =>
    w.routes.set(PROFILE_URL, () => {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND github.com') });
    }),
  );
  assert.equal(offline.status, 'WARN');
  assert.match(offline.detail, /ENOTFOUND/);
});

test('a timeout is a WARN', async () => {
  const timedOut = await one('Profile public (anonymous)', (w) =>
    w.routes.set(PROFILE_URL, () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }),
  );
  assert.deepEqual([timedOut.status, timedOut.detail], ['WARN', 'timed out after 15 s']);
});

test('the visibility and live-site requests carry no Authorization header', async () => {
  const w = world();
  await w.check();
  const anonymous = w.requests.filter((request) => !request.url.startsWith('https://api.github.com/'));
  assert.ok(anonymous.some((request) => request.url === PROFILE_URL));
  assert.ok(anonymous.some((request) => request.url === REPO_URL));
  assert.ok(anonymous.some((request) => request.url.startsWith(SITE)));
  for (const request of anonymous) assert.equal(request.auth, null, request.url);
});

// --- h. repo settings ---

test('repo settings: public with Issues is OK; Issues off is a WARN; private is a FAIL', async () => {
  assert.equal((await one('Repo visibility and Issues')).status, 'OK');
  const noIssues = await one('Repo visibility and Issues', (w) =>
    w.routes.set(API, () => json({ visibility: 'public', has_issues: false, default_branch: 'main' })),
  );
  assert.equal(noIssues.status, 'WARN');
  const hidden = await one('Repo visibility and Issues', (w) =>
    w.routes.set(API, () => json({ visibility: 'private', has_issues: true, default_branch: 'main' })),
  );
  assert.equal(hidden.status, 'FAIL');
});

test('protect-main: complete and active is OK; a missing rule is a WARN; missing or not active is a FAIL; 403 a WARN', async () => {
  assert.equal((await one('protect-main ruleset')).status, 'OK');
  const partial = await one('protect-main ruleset', (w) =>
    w.routes.set(`${API}/rulesets/5`, () =>
      json({
        id: 5,
        name: 'protect-main',
        enforcement: 'active',
        rules: [
          { type: 'pull_request' },
          { type: 'required_status_checks', parameters: { required_status_checks: [] } },
        ],
      }),
    ),
  );
  assert.equal(partial.status, 'WARN');
  assert.match(partial.detail, /missing: deletion, non_fast_forward, the "build" check/);
  const evaluate = await one('protect-main ruleset', (w) =>
    w.routes.set(`${API}/rulesets/5`, () => json({ id: 5, name: 'protect-main', enforcement: 'evaluate', rules: [] })),
  );
  assert.equal(evaluate.status, 'FAIL');
  const gone = await one('protect-main ruleset', (w) => w.routes.set(`${API}/rulesets`, () => json([])));
  assert.equal(gone.status, 'FAIL');
  const forbidden = await one('protect-main ruleset', (w) =>
    w.routes.set(`${API}/rulesets`, () => json({ message: 'Must have admin rights to Repository.' }, 403)),
  );
  assert.equal(forbidden.status, 'WARN');
});

test('Actions enabled and workflow permissions: OK, else FAIL', async () => {
  assert.equal((await one('Actions enabled')).status, 'OK');
  assert.equal(
    (await one('Actions enabled', (w) => w.routes.set(`${API}/actions/permissions`, () => json({ enabled: false }))))
      .status,
    'FAIL',
  );
  assert.equal((await one('Workflow permissions')).status, 'OK');
  const loose = await one('Workflow permissions', (w) =>
    w.routes.set(`${API}/actions/permissions/workflow`, () =>
      json({ default_workflow_permissions: 'write', can_approve_pull_request_reviews: true }),
    ),
  );
  assert.equal(loose.status, 'FAIL');
  assert.equal(loose.detail, 'default permissions are write; Actions may create or approve PRs');
});

// --- i. live site ---

test('live site: 200, 200, 200 PDF and 404 is OK; a wrong status or type is a FAIL; unreachable is a WARN', async () => {
  const fine = await one('Live site');
  assert.equal(fine.status, 'OK');
  assert.equal(fine.detail, `${SITE}: / 200, /resume 200, /resume.pdf 200, ${MISSING_PAGE} 404`);
  const down = await one('Live site', (w) => w.routes.set(`${SITE}resume`, () => page(500)));
  assert.equal(down.status, 'FAIL');
  assert.match(down.detail, /\/resume 500/);
  const html = await one('Live site', (w) => w.routes.set(`${SITE}resume.pdf`, () => page(200, 'text/html')));
  assert.equal(html.status, 'FAIL');
  const soft404 = await one('Live site', (w) => w.routes.set(`${SITE}${MISSING_PAGE.slice(1)}`, () => page(200)));
  assert.equal(soft404.status, 'FAIL');
  const offline = await one('Live site', (w) => {
    for (const url of [SITE, `${SITE}resume`, `${SITE}resume.pdf`, `${SITE}${MISSING_PAGE.slice(1)}`]) {
      w.routes.set(url, () => {
        throw new TypeError('fetch failed');
      });
    }
  });
  assert.equal(offline.status, 'WARN');
});

test('parseSiteUrl reads the real astro.config.mjs; parseDailyCron reads deploy.yml’s 03:17', () => {
  assert.match(parseSiteUrl(fs.readFileSync(path.join(ROOT, 'astro.config.mjs'), 'utf8')), /^https:\/\//);
  assert.throws(() => parseSiteUrl('export default {}'), /no site/);
  assert.deepEqual(parseDailyCron(fs.readFileSync(path.join(ROOT, '.github/workflows/deploy.yml'), 'utf8')), {
    hour: 3,
    minute: 17,
  });
});

// --- j. reminder issues ---

test('[daily build] issues: none is OK; an open one is a WARN; PRs and other titles are ignored', async () => {
  assert.equal((await one('[daily build] issues')).status, 'OK');
  const open = await one('[daily build] issues', (w) =>
    w.routes.set(`${API}/issues?state=open&per_page=100`, () =>
      json([
        { number: 12, title: '[daily build] main has gone 45 days without a commit' },
        { number: 13, title: '[daily build] a PR', pull_request: {} },
        { number: 14, title: 'Something else' },
      ]),
    ),
  );
  assert.equal(open.status, 'WARN');
  assert.equal(open.detail, '#12 [daily build] main has gone 45 days without a commit');
});

// --- the token and permissions ---

test('no token: every GitHub API check is a WARN, and the anonymous and local checks still run', async () => {
  const w = world();
  const { results, get } = await w.check({
    token: null,
    tokenProblem: 'gh auth token gave no token (run gh auth login)',
  });
  assert.match(get('deploy.yml state').detail, /^no GitHub token: gh auth token gave no token/);
  assert.equal(get('Profile public (anonymous)').status, 'OK');
  assert.equal(get('Live site').status, 'OK');
  assert.equal(get('Branch').status, 'OK');
  assert.equal(results.filter((result) => result.status === 'WARN').length, 13);
  assert.ok(w.requests.every((request) => request.auth === null));
});

test('resolveToken: GITHUB_TOKEN first, then gh auth token, else a reason', async () => {
  const w = world();
  const runner = commandRunner(w.exec, {});
  assert.deepEqual(await resolveToken({ GITHUB_TOKEN: 'from-env' }, runner), { token: 'from-env' });
  assert.deepEqual(await resolveToken({}, runner), { token: TOKEN });
  w.commands.set('gh auth token', { code: 1, stdout: '', stderr: 'not logged in' });
  assert.equal((await resolveToken({}, runner)).token, null);
});

// --- read-only by construction ---

test('every request is a GET, and the token goes only to api.github.com with redirect: manual', async () => {
  const w = world();
  await w.check();
  assert.ok(w.requests.length > 20);
  for (const request of w.requests) {
    assert.equal(request.method, 'GET', request.url);
    if (request.auth !== null) {
      assert.ok(request.url.startsWith('https://api.github.com/'), request.url);
      assert.equal(request.redirect, 'manual', request.url);
    }
  }
});

test('only allow-listed commands run; anything else is refused before exec', async () => {
  const w = world();
  await w.check();
  for (const call of w.execCalls) {
    const command = [call.command, ...call.args];
    assert.ok(
      ALLOWED_COMMANDS.some((entry) => entry.join(' ') === command.join(' ')),
      `ran ${command.join(' ')}`,
    );
  }
  const runner = commandRunner(w.exec, {});
  const before = w.execCalls.length;
  for (const command of [
    ['git', 'push'],
    ['git', 'fetch'],
    ['gh', 'issue', 'create'],
    ['npm', 'audit', 'fix'],
    ['gh', 'auth', 'token', '--x'],
    // Task 2.30: the old form (no --prefer-online, no http log) is no longer allowed.
    ['npm', 'outdated', '--json'],
  ]) {
    await assert.rejects(runner(...command), CommandNotAllowedError);
  }
  assert.equal(w.execCalls.length, before);
});

test('child processes get no tokens or secrets; git also gets no prompts; all get the timeout', async () => {
  const w = world();
  await w.check();
  await resolveToken({}, commandRunner(w.exec, PARENT_ENV));
  assert.equal(w.execCalls.length, 8, '5 git, 2 npm, gh auth token');
  for (const call of w.execCalls) {
    const names = Object.keys(call.env);
    assert.deepEqual(names.filter(isSecretEnvName), [], `${call.command} ${call.args.join(' ')}`);
    assert.ok(!Object.values(call.env).includes(TOKEN));
    assert.ok(!Object.values(call.env).includes(PHONE));
    assert.equal(call.env.PATH, '/usr/bin');
    assert.equal(call.timeoutMs, 15_000);
    if (call.command === 'git') {
      for (const [name, value] of Object.entries(NO_PROMPT_ENV)) assert.equal(call.env[name], value);
    }
  }
  const lsRemote = w.execCalls.find((call) => call.args.join(' ') === 'ls-remote origin refs/heads/main');
  assert.equal(lsRemote?.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(lsRemote?.env.GCM_INTERACTIVE, 'never');
});

test('childEnv and isSecretEnvName', () => {
  assert.deepEqual(
    childEnv({ PATH: '/bin', Gh_Token: 'x', MY_API_KEY: 'k', CLOUDFLARE_ACCOUNT_ID: 'a', EMPTY: undefined }),
    {
      PATH: '/bin',
    },
  );
  for (const name of [
    'GITHUB_TOKEN',
    'gh_token',
    'CV_PHONE',
    'cloudflare_account_id',
    'NPM_TOKEN',
    'X_SECRET',
    'DB_PASSWORD',
  ]) {
    assert.ok(isSecretEnvName(name), name);
  }
  for (const name of ['PATH', 'HOME', 'APPDATA', 'GIT_TERMINAL_PROMPT', 'KEYBOARD'])
    assert.ok(!isSecretEnvName(name), name);
});

// --- no leaks ---

test('readPhoneFromDotEnv reads only CV_PHONE (quoted, export, comments) and nothing else', () => {
  assert.equal(readPhoneFromDotEnv('CLOUDFLARE_API_TOKEN=cf\nCV_PHONE=+972 55-555-0199\n'), PHONE);
  assert.equal(readPhoneFromDotEnv('export CV_PHONE="+972 55-555-0199" # mobile'), PHONE);
  assert.equal(readPhoneFromDotEnv("CV_PHONE='055-555-0199'"), '055-555-0199');
  assert.equal(readPhoneFromDotEnv('CV_PHONE=055-555-0199 # comment'), '055-555-0199');
  assert.equal(readPhoneFromDotEnv('# CV_PHONE=1\nOTHER=2'), null);
  assert.equal(readPhoneFromDotEnv('CV_PHONE='), null);
  assert.equal(readPhoneFromDotEnv(''), null);
});

test('makeMasker hides the token, token-shaped strings, the phone in any form, emails and +phones', () => {
  const mask = makeMasker({ tokens: [TOKEN], phones: [PHONE] });
  const masked = mask(
    `t=${TOKEN} other=gho_${'x'.repeat(36)} pat=github_pat_${'y'.repeat(30)} ` +
      `local=055 555 0199 digits=0555550199 mail=${EMAIL} intl=+1 202-555-0100 date=2026-11-29 pkg=@astrojs/check`,
  );
  assert.ok(!masked.includes(TOKEN));
  assert.ok(!masked.includes('gho_'));
  assert.ok(!masked.includes('github_pat_'));
  assert.ok(!masked.includes('555'));
  assert.ok(!masked.includes(EMAIL));
  assert.match(masked, /date=2026-11-29 pkg=@astrojs\/check$/);
});

test('a token, phone or email planted in API data, job logs and command output never reaches the report', async () => {
  const w = world();
  w.routes.set(`${API}/issues?state=open&per_page=100`, () =>
    json([{ number: 12, title: `[daily build] ping ${EMAIL} ${PHONE} ${TOKEN}` }]),
  );
  w.routes.set(`${API}/dependabot/alerts?state=open&per_page=100`, () =>
    json([{ security_vulnerability: { severity: 'low', package: { name: `pkg-${TOKEN}` } } }]),
  );
  w.routes.set(LOG_URL, () => new Response(`t Nothing to do: ${EMAIL} ${PHONE} ${TOKEN}\n`, { status: 200 }));
  w.routes.set(`${API}/secret-scanning/alerts?state=open&per_page=100`, () =>
    json({ message: `Bad credentials for ${TOKEN} ${EMAIL}` }, 403),
  );
  w.commands.set('git rev-parse --abbrev-ref HEAD', ok(`branch-${EMAIL}`));
  w.commands.set('npm audit --json', {
    code: 1,
    stdout: JSON.stringify({ error: { summary: `${TOKEN} ${PHONE}` } }),
    stderr: '',
  });
  const { report } = await w.check();
  assert.ok(report.includes('[token]') && report.includes('[email]') && report.includes('[phone]'));
  assert.ok(!report.includes(TOKEN), 'token in the report');
  assert.ok(!report.includes(EMAIL), 'email in the report');
  assert.ok(!report.includes('555-0199'), 'phone in the report');
});
