// The read-only dependency report behind /deps-fix (Task 2.29; scripts/health/deps-report.ts), through a fake fetch
// and a fake exec: no alerts; an alert with a fix, with no fix yet, on a dev-only package and on a prod dependency; a
// major bump; a 403 on an alert endpoint (a WARN, and the rest still runs); secret scanning as a count only; the
// preconditions; the install command that keeps package.json's version style; the lockfile diff; the command
// allow-list and a secret-free child env; the token only to api.github.com; and no token, phone or email in the output.
// Nothing here logs page text or the email.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEPS_ALLOWED_COMMANDS,
  behindMajor,
  findCopies,
  fixedFromRange,
  parentRanges,
  formatDepsReport,
  formatLockDiff,
  inRange,
  installCommand,
  lockDiff,
  runDepsReport,
  runLockDiff,
  scopeHint,
  type DepsOptions,
  type LsNode,
  type PackageJson,
} from '../scripts/health/deps-report.ts';
import {
  ALLOWED_COMMANDS,
  CommandNotAllowedError,
  NODE_MODULES_TODO,
  OUTDATED_COMMAND,
  OUTDATED_REGISTRY_TODO,
  REPO,
  commandRunner,
  makeMasker,
  runHealth,
  type Exec,
  type ExecResult,
  type LockPackages,
  type NodeModulesState,
} from '../scripts/health/site-health.ts';

const ROOT = path.join(import.meta.dirname, '..');

// Fakes only: none of these is a real token, phone or address.
const TOKEN = 'ghp_FAKEfakeFAKEfake0123456789abcdefABCD';
const PHONE = '+972 55-555-0199';
const EMAIL = 'someone@example.com';
const API = `https://api.github.com/repos/${REPO}`;
const DEPENDABOT = `${API}/dependabot/alerts?state=open&per_page=100`;
const SECRETS = `${API}/secret-scanning/alerts?state=open&per_page=100`;
const UNDICI = 'GHSA-aaaa-bbbb-cccc';
const MINIMATCH = 'GHSA-dddd-eeee-ffff';
const VITE = 'GHSA-gggg-hhhh-iiii';

const PACKAGE_JSON: PackageJson = {
  dependencies: { astro: '^7.4.7', react: '^19.3.1' },
  devDependencies: {
    wrangler: '^4.153.0',
    eslint: '^10.15.0',
    'typescript-eslint': '^8.73.0',
    'pinned-tool': '1.2.3',
    'tilde-tool': '~2.0.0',
  },
};

const TREE: LsNode = {
  version: '0.0.1',
  dependencies: {
    astro: { version: '7.4.7', dependencies: { vite: { version: '8.3.5' } } },
    react: { version: '19.3.1' },
    wrangler: {
      version: '4.153.0',
      dependencies: { miniflare: { version: '5.0.0', dependencies: { undici: { version: '7.29.1' } } } },
    },
    eslint: { version: '10.15.0', dependencies: { minimatch: { version: '10.2.6' } } },
    'typescript-eslint': { version: '8.73.0', dependencies: { minimatch: { version: '10.2.6' } } },
    'pinned-tool': { version: '1.2.3' },
    'tilde-tool': { version: '2.0.1' },
  },
};

const COMPLETE: NodeModulesState = { status: 'complete', problems: [], checked: 7 };

// --- fakes ---

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const ok = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: '' });

const OUTDATED = OUTDATED_COMMAND.join(' ');
/** npm's --loglevel=http lines, one per packument fetch; by default every direct dependency got a 200. */
const fetchLog = (fetches: [string, number][]) =>
  fetches
    .map(([name, status]) => `npm http fetch GET ${status} https://registry.npmjs.org/${name.replace('/', '%2f')} 5ms`)
    .join('\n');
const DIRECT = [...Object.keys(PACKAGE_JSON.dependencies ?? {}), ...Object.keys(PACKAGE_JSON.devDependencies ?? {})];
const outdated = (packages: Record<string, unknown>, stderr = fetchLog(DIRECT.map((name) => [name, 200]))) => ({
  code: Object.keys(packages).length ? 1 : 0,
  stdout: JSON.stringify(packages),
  stderr,
});

const cleanAudit = {
  vulnerabilities: {},
  metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0 } },
};

function alert(
  ghsa: string,
  name: string,
  severity: string,
  range: string,
  patched: string | null,
  scope = 'development',
) {
  return {
    number: 1,
    dependency: { package: { name }, scope, relationship: 'transitive', manifest_path: 'package-lock.json' },
    security_advisory: { ghsa_id: ghsa, summary: `problem in ${name}`, severity },
    security_vulnerability: {
      severity,
      package: { name },
      vulnerable_version_range: range,
      first_patched_version: patched === null ? null : { identifier: patched },
    },
  };
}

interface Recorded {
  url: string;
  method: string;
  auth: string | null;
  redirect: string | undefined;
}

interface ExecCall {
  line: string;
  env: Record<string, string>;
}

const PARENT_ENV = {
  PATH: '/usr/bin',
  GITHUB_TOKEN: TOKEN,
  GH_TOKEN: TOKEN,
  CV_PHONE: PHONE,
  CLOUDFLARE_API_TOKEN: 'cf-token',
  NPM_TOKEN: 'npm-token',
};

function world() {
  const routes = new Map<string, () => Response>([
    [DEPENDABOT, () => json([])],
    [SECRETS, () => json([])],
  ]);
  const commands = new Map<string, ExecResult>([
    ['git rev-parse --abbrev-ref HEAD', ok('task/2-30-deps\n')],
    ['git status --porcelain', ok('')],
    ['npm audit --json', ok(JSON.stringify(cleanAudit))],
    [OUTDATED, outdated({})],
    ['npm ls --all --json', ok(JSON.stringify(TREE))],
  ]);
  const requests: Recorded[] = [];
  const execCalls: ExecCall[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({
      url,
      method: init?.method ?? 'GET',
      auth: new Headers(init?.headers).get('Authorization'),
      redirect: init?.redirect,
    });
    return routes.get(url)?.() ?? json({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  const exec: Exec = async (command, args, options) => {
    const line = [command, ...args].join(' ');
    execCalls.push({ line, env: options.env });
    return commands.get(line) ?? { code: 1, stdout: '', stderr: 'unknown command' };
  };
  const mask = makeMasker({ tokens: [TOKEN], phones: [PHONE] });
  async function report(overrides: Partial<DepsOptions> = {}) {
    const result = await runDepsReport({
      fetch: fakeFetch,
      exec,
      env: PARENT_ENV,
      token: TOKEN,
      packageJson: PACKAGE_JSON,
      nodeModules: COMPLETE,
      lockPackages: null,
      ...overrides,
    });
    const text = formatDepsReport(result, mask);
    const line = (name: string) => {
      const found = [...result.preconditions, ...result.sources].find((candidate) => candidate.name === name);
      assert.ok(found, `no line named "${name}"`);
      return found;
    };
    return { result, text, line };
  }
  return { routes, commands, requests, execCalls, report, exec };
}

const auditWith = (vulnerabilities: Record<string, unknown>, counts: Record<string, number>) =>
  ok(
    JSON.stringify({ vulnerabilities, metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, ...counts } } }),
    1,
  );

const undiciAudit = {
  undici: {
    name: 'undici',
    severity: 'high',
    isDirect: false,
    via: [
      {
        name: 'undici',
        title: 'request smuggling',
        url: `https://github.com/advisories/${UNDICI}`,
        severity: 'high',
        range: '>=7.0.0 <7.30.1',
      },
    ],
    effects: ['miniflare'],
    range: '7.0.0 - 7.30.0',
    fixAvailable: { name: 'wrangler', version: '4.160.0', isSemVerMajor: false },
  },
  miniflare: {
    name: 'miniflare',
    severity: 'high',
    isDirect: false,
    via: ['undici'],
    effects: ['wrangler'],
    fixAvailable: { name: 'wrangler', version: '4.160.0', isSemVerMajor: false },
  },
};

// --- the whole report ---

test('no alerts: every line OK, no findings, nothing blocks a plan', async () => {
  const { result, text } = await world().report();
  assert.deepEqual(
    [...result.preconditions, ...result.sources].filter((line) => line.status !== 'OK'),
    [],
  );
  assert.deepEqual(result.findings, []);
  assert.match(text, /No open Dependabot alerts or npm audit findings\./);
  assert.match(text, /\| OK \| Dependabot alerts \| 0 open \|/);
  assert.match(text, /\| OK \| Secret scanning alerts \| 0 open \|/);
  assert.match(text, /\| OK \| npm audit \| 0 vulnerabilities \|/);
  assert.match(text, /## Behind a major \(npm outdated\)\n\nNone\./);
  assert.match(text, /Nothing blocks a plan\./);
});

test('an alert with a fix: merged with npm audit by GHSA, chain, vulnerable copy, parent fix with its command', async () => {
  const w = world();
  w.routes.set(DEPENDABOT, () => json([alert(UNDICI, 'undici', 'high', '>= 7.0.0, < 7.30.1', '7.30.1')]));
  w.commands.set('npm audit --json', auditWith(undiciAudit, { high: 2 }));
  const { result, text } = await w.report();
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.ok(finding);
  assert.deepEqual(finding.sources, ['Dependabot', 'npm audit']);
  assert.equal(finding.fixedIn, '7.30.1');
  assert.deepEqual(finding.installed, [{ version: '7.29.1', vulnerable: true }]);
  assert.deepEqual(finding.chains, ['wrangler › miniflare › undici@7.29.1']);
  assert.equal(finding.scope, 'dev-only');
  assert.deepEqual(finding.flags, []);
  assert.equal(finding.fixVia, 'wrangler@4.160.0');
  assert.equal(finding.installAs, 'npm install wrangler@4.160.0');
  assert.deepEqual(result.through, ['miniflare (through undici)']);
  assert.match(text, /Also flagged by npm audit through those: miniflare \(through undici\)\./);
  assert.match(text, /\| 1 \| undici \| high \| GHSA-aaaa-bbbb-cccc: problem in undici \| Dependabot \+ npm audit \|/);
});

test('an alert with no fix yet: flagged no-fix, "no fix yet", no install command', async () => {
  const w = world();
  w.routes.set(DEPENDABOT, () => json([alert(UNDICI, 'undici', 'medium', '< 8.0.0', null)]));
  const { result, text } = await w.report();
  const [finding] = result.findings;
  assert.ok(finding);
  assert.deepEqual(finding.flags, ['no-fix']);
  assert.equal(finding.fixedIn, null);
  assert.equal(finding.installAs, null);
  assert.match(text, /\| no fix yet \|/);
});

// Task 2.32: the 2.31 case. An advisory only npm audit had seen (Dependabot had no alert yet), in eslint's
// cross-spawn, fixed inside eslint's own range. The report said "no fix yet" and the plan proposed an override.
const SPAWN = 'GHSA-jjjj-kkkk-llll';
const SPAWN_ADVISORY = `https://api.github.com/advisories/${SPAWN}`;
const spawnTree = (): LsNode => ({
  ...TREE,
  dependencies: {
    ...TREE.dependencies,
    eslint: { version: '10.15.0', dependencies: { 'cross-spawn': { version: '7.0.6' } } },
  },
});
const spawnAudit = (range: string, fixAvailable: unknown = true) =>
  auditWith(
    {
      'cross-spawn': {
        name: 'cross-spawn',
        severity: 'critical',
        isDirect: false,
        via: [
          {
            name: 'cross-spawn',
            title: 'command injection on Windows',
            url: `https://github.com/advisories/${SPAWN}`,
            severity: 'critical',
            range,
          },
        ],
        effects: [],
        range: '7.0.0 - 7.0.6',
        fixAvailable,
      },
    },
    { critical: 1 },
  );
const spawnLock = (extra: LockPackages = {}): LockPackages => ({
  '': { dependencies: { astro: '^7.4.7' }, devDependencies: { eslint: '^10.15.0' } },
  'node_modules/eslint': { version: '10.15.0', dependencies: { 'cross-spawn': '^7.0.6' } },
  'node_modules/cross-spawn': { version: '7.0.6' },
  ...extra,
});
function spawnWorld(range: string, fixAvailable?: unknown) {
  const w = world();
  w.commands.set('npm audit --json', spawnAudit(range, fixAvailable));
  w.commands.set('npm ls --all --json', ok(JSON.stringify(spawnTree())));
  return w;
}

test('only in npm audit: "Fixed in" comes from its range, with no advisory lookup (fixAvailable true)', async () => {
  const w = spawnWorld('>=7.0.0 <7.1.0');
  const { result, text, line } = await w.report();
  const [finding] = result.findings;
  assert.ok(finding);
  assert.deepEqual(finding.sources, ['npm audit']);
  assert.equal(finding.fixedIn, '7.1.0');
  assert.ok(!finding.flags.includes('no-fix'));
  assert.match(text, /\| >=7\.0\.0 <7\.1\.0 \| 7\.1\.0 \|/);
  assert.doesNotMatch(text, /no fix yet/);
  assert.ok(!w.requests.some((request) => request.url.includes('/advisories/')));
  assert.ok(![...result.sources].some((source) => source.name === 'GitHub advisories'));
  assert.equal(line('npm audit').status, 'OK');
});

test('only in npm audit, no version in its range: the advisory API gives it (a string or an object)', async () => {
  for (const patched of ['7.1.0', { identifier: '7.1.0' }]) {
    const w = spawnWorld('<=7.0.6', false);
    w.routes.set(SPAWN_ADVISORY, () =>
      json({
        ghsa_id: SPAWN,
        vulnerabilities: [
          {
            package: { ecosystem: 'npm', name: 'cross-spawn' },
            vulnerable_version_range: '>= 7.0.0, < 7.1.0',
            first_patched_version: patched,
          },
        ],
      }),
    );
    const { result, text, line } = await w.report();
    assert.equal(result.findings[0]?.fixedIn, '7.1.0');
    assert.deepEqual(result.findings[0]?.flags, []);
    assert.match(text, /\| 7\.1\.0 \|/);
    assert.deepEqual(
      [line('GitHub advisories').status, line('GitHub advisories').detail],
      ['OK', "1 looked up (no version in npm audit's range)"],
    );
    const lookups = w.requests.filter((request) => request.url.includes('/advisories/'));
    assert.deepEqual(
      lookups.map((request) => [request.method, request.url, request.redirect, request.auth]),
      [['GET', SPAWN_ADVISORY, 'manual', `Bearer ${TOKEN}`]],
    );
  }
});

test('"no fix yet" only when npm audit and the advisory API both have no version; a failed lookup is "unknown"', async () => {
  const none = spawnWorld('<=7.0.6', false);
  none.routes.set(SPAWN_ADVISORY, () =>
    json({
      vulnerabilities: [{ package: { ecosystem: 'npm', name: 'cross-spawn' }, first_patched_version: null }],
    }),
  );
  const noFix = await none.report();
  assert.deepEqual(noFix.result.findings[0]?.flags, ['no-fix']);
  assert.match(noFix.text, /\| no fix yet \|/);

  // The lookup fails (404): nobody said there's no fix, so it's "unknown", and the source line is a WARN.
  const failed = spawnWorld('<=7.0.6', false);
  const unknown = await failed.report();
  assert.equal(unknown.result.findings[0]?.fixedIn, null);
  assert.deepEqual(unknown.result.findings[0]?.flags, []);
  assert.match(unknown.text, /\| unknown \|/);
  assert.doesNotMatch(unknown.text, /no fix yet/);
  assert.equal(unknown.line('GitHub advisories').status, 'WARN');
  assert.match(unknown.line('GitHub advisories').detail, /1 failed: GET \/advisories\/GHSA-jjjj-kkkk-llll: HTTP 404/);

  // No token: no request at all, and still not "no fix yet".
  const tokenless = spawnWorld('<=7.0.6', false);
  const noToken = await tokenless.report({ token: null, tokenProblem: 'gh is not available' });
  assert.equal(tokenless.requests.length, 0);
  assert.doesNotMatch(noToken.text, /no fix yet/);
});

test("lockfile-only: the fix is inside every parent's range, so npm update <pkg> is the command", async () => {
  const w = spawnWorld('>=7.0.0 <7.1.0');
  const { result, text } = await w.report({ lockPackages: spawnLock() });
  const [finding] = result.findings;
  assert.ok(finding);
  assert.deepEqual(finding.flags, ['lockfile-only']);
  assert.deepEqual(finding.parents, [{ parent: 'eslint', range: '^7.0.6' }]);
  assert.equal(finding.installAs, 'npm update cross-spawn');
  assert.match(text, /\| lockfile-only \| `npm update cross-spawn` \|/);
  assert.match(text, /Lockfile-only \(#1\): cross-spawn 7\.1\.0 is inside every parent's range \(eslint \^7\.0\.6\)/);
});

test("not lockfile-only: outside one parent's range, a direct dependency, or an override already there", async () => {
  // A second parent pins ~7.0.3: 7.1.0 is outside it, so the lockfile alone can't fix it.
  const tight = spawnWorld('>=7.0.0 <7.1.0');
  const pinned = await tight.report({
    lockPackages: spawnLock({
      'node_modules/old-tool': { version: '1.0.0', dependencies: { 'cross-spawn': '~7.0.3' } },
    }),
  });
  assert.deepEqual(pinned.result.findings[0]?.flags, []);
  assert.deepEqual(pinned.result.findings[0]?.parents, [
    { parent: 'eslint', range: '^7.0.6' },
    { parent: 'old-tool', range: '~7.0.3' },
  ]);
  assert.notEqual(pinned.result.findings[0]?.installAs, 'npm update cross-spawn');
  assert.doesNotMatch(pinned.text, /Lockfile-only/);

  // A direct dependency gets its install command, never npm update.
  const direct = world();
  direct.routes.set(DEPENDABOT, () => json([alert('GHSA-pppp-pppp-pppp', 'pinned-tool', 'low', '< 1.2.4', '1.2.4')]));
  const lock: LockPackages = {
    '': { devDependencies: { 'pinned-tool': '1.2.3' } },
    'node_modules/pinned-tool': { version: '1.2.3' },
  };
  const [directFinding] = (await direct.report({ lockPackages: lock })).result.findings;
  assert.deepEqual(directFinding?.flags, ['direct']);
  assert.equal(directFinding?.installAs, 'npm install --save-exact pinned-tool@1.2.4');

  // An override for it already exists: that's the user's earlier decision, so no flag.
  const overridden = spawnWorld('>=7.0.0 <7.1.0');
  const withOverride = await overridden.report({
    lockPackages: spawnLock(),
    packageJson: { ...PACKAGE_JSON, overrides: { eslint: { 'cross-spawn': '^7.1.0' } } },
  });
  assert.deepEqual(withOverride.result.findings[0]?.flags, []);
});

test('scope hints: a package only under devDependencies is dev-only; under a dependency it is prod-dep', async () => {
  const w = world();
  w.routes.set(DEPENDABOT, () =>
    json([
      alert(MINIMATCH, 'minimatch', 'medium', '>= 10.0.0, < 10.2.7', '10.2.7'),
      alert(VITE, 'vite', 'low', '< 8.3.6', '8.3.6', 'runtime'),
    ]),
  );
  const { result } = await w.report();
  const byName = Object.fromEntries(result.findings.map((finding) => [finding.package, finding]));
  assert.equal(byName.minimatch?.scope, 'dev-only');
  assert.deepEqual(byName.minimatch?.chains, ['eslint › minimatch@10.2.6', 'typescript-eslint › minimatch@10.2.6']);
  assert.equal(byName.vite?.scope, 'prod-dep');
  assert.deepEqual(byName.vite?.chains, ['astro › vite@8.3.5']);
  // Not installed: Dependabot's scope decides; without it, unknown.
  assert.equal(scopeHint([], PACKAGE_JSON, 'development'), 'dev-only');
  assert.equal(scopeHint([], PACKAGE_JSON, 'runtime'), 'prod-dep');
  assert.equal(scopeHint([], PACKAGE_JSON), 'unknown');
});

test('a major bump: the fix is a major ahead of the vulnerable copy, or npm audit says isSemVerMajor', async () => {
  const w = world();
  w.routes.set(DEPENDABOT, () =>
    json([
      alert(MINIMATCH, 'minimatch', 'medium', '< 11.0.1', '11.0.1'),
      alert(VITE, 'astro', 'high', '< 8.0.1', '8.0.1', 'runtime'),
    ]),
  );
  const { result, text } = await w.report();
  const byName = Object.fromEntries(result.findings.map((finding) => [finding.package, finding]));
  assert.deepEqual(byName.minimatch?.flags, ['major']);
  assert.deepEqual(byName.astro?.flags, ['direct', 'major']);
  assert.equal(byName.astro?.installAs, 'npm install astro@8.0.1');
  assert.match(text, /\| direct, major \| `npm install astro@8\.0\.1` \|/);

  const audited = world();
  audited.commands.set(
    'npm audit --json',
    auditWith(
      {
        undici: {
          ...undiciAudit.undici,
          fixAvailable: { name: 'wrangler', version: '5.0.0', isSemVerMajor: true },
        },
      },
      { high: 1 },
    ),
  );
  const [major] = (await audited.report()).result.findings;
  assert.deepEqual(major?.flags, ['major']);
  assert.equal(major?.installAs, 'npm install wrangler@5.0.0');
});

test('a 403 on the Dependabot endpoint is a WARN; the audit, outdated, secret count and tree still run', async () => {
  const w = world();
  w.routes.set(DEPENDABOT, () => json({ message: 'Resource not accessible by personal access token' }, 403));
  w.commands.set('npm audit --json', auditWith(undiciAudit, { high: 2 }));
  const { line, result, text } = await w.report();
  assert.equal(line('Dependabot alerts').status, 'WARN');
  assert.match(line('Dependabot alerts').detail, /HTTP 403.*missing permission/);
  for (const name of ['Secret scanning alerts', 'npm audit', 'npm outdated', 'Dependency tree (npm ls)']) {
    assert.equal(line(name).status, 'OK', name);
  }
  assert.deepEqual(
    result.findings.map((finding) => [finding.package, finding.sources]),
    [['undici', ['npm audit']]],
  );
  assert.match(text, /- WARN Dependabot alerts: Check the token's scopes/);
});

test('secret scanning: a FAIL with the count only, never what the alert holds; a 403 there is a WARN', async () => {
  const w = world();
  w.routes.set(SECRETS, () =>
    json([
      { secret_type: 'github_personal_access_token', secret: TOKEN, url: `mailto:${EMAIL}` },
      { secret_type: 'other', secret: PHONE },
    ]),
  );
  const { line, text } = await w.report();
  assert.deepEqual([line('Secret scanning alerts').status, line('Secret scanning alerts').detail], ['FAIL', '2 open']);
  assert.match(text, /rotate each leaked secret first/);
  assert.ok(!text.includes('github_personal_access_token'));
  for (const secret of [TOKEN, PHONE, EMAIL]) assert.ok(!text.includes(secret));

  const forbidden = world();
  forbidden.routes.set(SECRETS, () => json({ message: 'Forbidden' }, 403));
  const result = await forbidden.report();
  assert.equal(result.line('Secret scanning alerts').status, 'WARN');
  assert.equal(result.line('Dependabot alerts').status, 'OK');
});

test('preconditions: main, a dirty tree and missing node_modules are FAILs with what to do', async () => {
  const w = world();
  w.commands.set('git rev-parse --abbrev-ref HEAD', ok('main\n'));
  w.commands.set('git status --porcelain', ok(' M package.json\n?? x.ts\n'));
  const { line, text } = await w.report({ nodeModules: { status: 'missing', problems: [], checked: 7 } });
  assert.deepEqual([line('Branch').status, line('Branch').detail], ['FAIL', 'on main, not a task/* branch']);
  assert.deepEqual(
    [line('Working tree').status, line('Working tree').detail],
    ['FAIL', '2 changed or untracked files'],
  );
  assert.equal(line('node_modules').status, 'FAIL');
  assert.match(text, /- FAIL node_modules: Run npm ci \(never npm i\)/);
  assert.match(text, /- FAIL Branch: Switch to a task branch first/);

  const fix = world();
  fix.commands.set('git rev-parse --abbrev-ref HEAD', ok('fix/something\n'));
  assert.equal((await fix.report()).line('Branch').status, 'FAIL');
});

// Task 2.32: the same shared rule as npm run health's node_modules line, a FAIL here.
test('preconditions: an incomplete node_modules is a FAIL too, and the outdated advice says npm ci first', async () => {
  const w = world();
  w.commands.set(OUTDATED, outdated(SKIPPED.stdout, SKIPPED.stderr));
  const incomplete: NodeModulesState = {
    status: 'incomplete',
    problems: ['eslint 10.14.0, lockfile 10.15.0'],
    checked: 7,
  };
  const { line } = await w.report({ nodeModules: incomplete });
  assert.deepEqual(line('node_modules'), {
    name: 'node_modules',
    status: 'FAIL',
    detail: 'node_modules missing or incomplete: run npm ci (eslint 10.14.0, lockfile 10.15.0)',
    todo: NODE_MODULES_TODO,
  });
  assert.equal(line('npm outdated').todo, NODE_MODULES_TODO);
  const complete = (await world().report()).line('node_modules');
  assert.deepEqual(
    [complete.status, complete.detail],
    ['OK', 'all 7 direct dependencies installed, matching the lockfile'],
  );
});

test('npm missing: audit, outdated and the tree are WARNs; Dependabot findings still show, "not installed"', async () => {
  const w = world();
  for (const command of ['npm audit --json', OUTDATED, 'npm ls --all --json']) {
    w.commands.set(command, { code: null, stdout: '', stderr: '', error: 'spawn npm ENOENT' });
  }
  w.routes.set(DEPENDABOT, () => json([alert(UNDICI, 'undici', 'high', '< 7.30.1', '7.30.1')]));
  const { line, result, text } = await w.report();
  for (const name of ['npm audit', 'npm outdated', 'Dependency tree (npm ls)']) {
    assert.equal(line(name).status, 'WARN', name);
    assert.match(line(name).detail, /spawn npm ENOENT/);
  }
  assert.equal(result.findings.length, 1);
  assert.match(text, /\| not installed \|/);
  assert.match(text, /\| \(none found\) \|/);
});

test('npm outdated: majors behind get their own table; the rest is one count line', async () => {
  const w = world();
  w.commands.set(
    OUTDATED,
    outdated({
      typescript: { current: '6.0.3', wanted: '6.0.3', latest: '7.0.2' },
      astro: { current: '7.4.7', wanted: '7.4.13', latest: '7.4.13' },
      'js-yaml': { current: '4.3.2', wanted: '4.3.2', latest: '5.5.0' },
    }),
  );
  const { line, result, text } = await w.report();
  assert.equal(line('npm outdated').status, 'OK');
  assert.equal(line('npm outdated').detail, '3 outdated, 2 behind a major');
  assert.deepEqual(
    result.outdated.filter(behindMajor).map((entry) => entry.name),
    ['js-yaml', 'typescript'],
  );
  assert.match(text, /\| typescript \| 6\.0\.3 \| 6\.0\.3 \| 7\.0\.2 \| other \|/);
  assert.match(text, /1 more outdated within their major/);
});

// Task 2.30: the cause of the 16-vs-6 flip. npm outdated leaves out a package whose packument fetch fails, with no
// error, so a shorter list looked like a clean one.
const SKIPPED = {
  stdout: { astro: { current: '7.4.7', wanted: '7.4.13', latest: '7.4.13' } },
  stderr: fetchLog(DIRECT.map((name) => [name, name === 'eslint' || name === 'wrangler' ? 403 : 200])),
};

test('npm outdated: packages npm skipped (failed fetch) make the line a WARN that names them', async () => {
  const w = world();
  w.commands.set(OUTDATED, outdated(SKIPPED.stdout, SKIPPED.stderr));
  const { line, result } = await w.report();
  assert.equal(line('npm outdated').status, 'WARN');
  assert.equal(
    line('npm outdated').detail,
    "1 outdated, 0 behind a major; npm couldn't check 2: eslint (HTTP 403), wrangler (HTTP 403)",
  );
  assert.equal(line('npm outdated').todo, OUTDATED_REGISTRY_TODO);
  assert.deepEqual(
    result.outdated.map((entry) => entry.name),
    ['astro'],
  );
});

test('npm outdated: 304 counts as checked; no http log lines at all is one "can\'t be verified" WARN', async () => {
  const revalidated = world();
  revalidated.commands.set(OUTDATED, outdated({}, fetchLog(DIRECT.map((name) => [name, 304]))));
  const fine = (await revalidated.report()).line('npm outdated');
  assert.deepEqual([fine.status, fine.detail], ['OK', '0 outdated, 0 behind a major']);

  const noLog = world();
  noLog.commands.set(OUTDATED, outdated({}, ''));
  const unverified = (await noLog.report()).line('npm outdated');
  assert.equal(unverified.status, 'WARN');
  assert.equal(
    unverified.detail,
    "0 outdated, 0 behind a major; couldn't read npm's http log lines; the outdated check can't be verified",
  );
});

test('npm outdated: health and deps:report read the same output the same way (one shared reader)', async () => {
  const w = world();
  w.commands.set(OUTDATED, outdated(SKIPPED.stdout, SKIPPED.stderr));
  const deps = (await w.report()).line('npm outdated');
  const health = (
    await runHealth({
      fetch: (async () => json({}, 404)) as typeof fetch,
      exec: w.exec,
      env: PARENT_ENV,
      token: null,
      now: new Date('2026-12-01T08:00:00Z'),
      nodeVersion: 'v22.23.5',
      engines: '>=22.23.4 <23',
      nvmrc: '22\n',
      siteUrl: 'https://site.example/',
      dailyCron: { hour: 3, minute: 17 },
      packageJson: PACKAGE_JSON,
      nodeModules: COMPLETE,
    })
  ).find((result) => result.name === 'npm outdated');
  assert.equal(health?.status, deps.status);
  const problem = "npm couldn't check 2: eslint (HTTP 403), wrangler (HTTP 403)";
  assert.ok(deps.detail.startsWith('1 outdated') && deps.detail.endsWith(problem), deps.detail);
  assert.ok(health?.detail.startsWith('1 outdated') && health.detail.endsWith(problem), health?.detail);
  // Both lists run the same, read-only command, and neither still has the old one.
  assert.ok(ALLOWED_COMMANDS.some((entry) => entry.join(' ') === OUTDATED));
  assert.ok(DEPS_ALLOWED_COMMANDS.some((entry) => entry.join(' ') === OUTDATED));
  for (const list of [ALLOWED_COMMANDS, DEPS_ALLOWED_COMMANDS]) {
    assert.ok(!list.some((entry) => entry.join(' ') === 'npm outdated --json'));
  }
  await assert.rejects(
    commandRunner(w.exec, PARENT_ENV, 1000, DEPS_ALLOWED_COMMANDS)('npm', 'outdated', '--json'),
    CommandNotAllowedError,
  );
});

// --- version style ---

test('installCommand keeps the version style: exact pin → --save-exact, caret → plain, anything else → ask', () => {
  assert.equal(installCommand('pinned-tool', '1.2.4', '1.2.3'), 'npm install --save-exact pinned-tool@1.2.4');
  assert.equal(installCommand('astro', '7.4.13', '^7.4.7'), 'npm install astro@7.4.13');
  assert.equal(installCommand('@astrojs/react', '7.1.9', '^7.1.0'), 'npm install @astrojs/react@7.1.9');
  assert.equal(installCommand('tilde-tool', '2.0.2', '~2.0.0'), null);
  assert.equal(installCommand('x', '1.0.0', '>=1.0.0 <2'), null);
  assert.equal(installCommand('x', '1.0.0', 'latest'), null);
  assert.equal(installCommand('x', '1.0.0', undefined), null);
  assert.equal(installCommand('x; rm -rf /', '1.0.0', '^1.0.0'), null);
  assert.equal(installCommand('x', '1.0.0 && echo', '^1.0.0'), null);
});

test('in the report: a pinned direct dependency gets --save-exact; a tilde one says "ask"', async () => {
  const w = world();
  w.routes.set(DEPENDABOT, () =>
    json([
      alert('GHSA-pppp-pppp-pppp', 'pinned-tool', 'low', '< 1.2.4', '1.2.4'),
      alert('GHSA-tttt-tttt-tttt', 'tilde-tool', 'low', '< 2.0.2', '2.0.2'),
    ]),
  );
  const { result, text } = await w.report();
  const byName = Object.fromEntries(result.findings.map((finding) => [finding.package, finding]));
  assert.equal(byName['pinned-tool']?.installAs, 'npm install --save-exact pinned-tool@1.2.4');
  assert.equal(byName['tilde-tool']?.installAs, null);
  assert.match(text, /\| tilde-tool \|.*\| direct \| ask \|/);
});

test('the real package.json uses only caret or exact specs, so installCommand covers every direct dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as PackageJson;
  for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.ok(installCommand(name, '99.0.0', spec), `${name}: "${spec}" needs a decision`);
  }
});

// --- helpers ---

test('inRange reads GitHub and npm audit ranges', () => {
  assert.equal(inRange('7.29.1', '>= 7.0.0, < 7.30.1'), true);
  assert.equal(inRange('7.30.1', '>= 7.0.0, < 7.30.1'), false);
  assert.equal(inRange('7.30.0', '7.0.0 - 7.30.0'), true);
  assert.equal(inRange('1.5.0', '<1.2.3 || >=1.4.0 <1.6.0'), true);
  assert.equal(inRange('1.3.0', '<1.2.3 || >=1.4.0 <1.6.0'), false);
  assert.equal(inRange('1.0.0', '= 1.0.0'), true);
  assert.equal(inRange('1.0.0', 'latest'), null);
});

test('inRange also reads package-lock.json specs: caret, tilde, x-ranges, partial comparators', () => {
  assert.equal(inRange('7.1.2', '^7.0.6'), true);
  assert.equal(inRange('7.0.5', '^7.0.6'), false);
  assert.equal(inRange('8.0.0', '^7.0.6'), false);
  assert.equal(inRange('0.2.9', '^0.2.3'), true);
  assert.equal(inRange('0.3.0', '^0.2.3'), false);
  assert.equal(inRange('0.0.4', '^0.0.3'), false);
  assert.equal(inRange('7.0.9', '~7.0.3'), true);
  assert.equal(inRange('7.1.0', '~7.0.3'), false);
  assert.equal(inRange('1.9.0', '1.x'), true);
  assert.equal(inRange('2.0.0', '1'), false);
  assert.equal(inRange('1.2.0', '>=1.2'), true);
  assert.equal(inRange('1.3.0', '<=1.2'), false);
  assert.equal(inRange('5.0.0', '*'), true);
  assert.equal(inRange('5.0.0', ''), true);
  assert.equal(inRange('2.5.0', '^1.0.0 || ^2.0.0'), true);
});

test('fixedFromRange: the exclusive upper bound of the alternative holding the vulnerable copy; else null', () => {
  assert.equal(fixedFromRange('>=7.0.0 <7.1.0', ['7.0.6']), '7.1.0');
  assert.equal(fixedFromRange('>= 7.0.0, < 7.1.0', ['7.0.6']), '7.1.0');
  assert.equal(fixedFromRange('<1.2.3 || >=1.4.0 <1.6.0', ['1.5.0']), '1.6.0');
  assert.equal(fixedFromRange('<1.2.3 || >=1.4.0 <1.6.0', ['1.0.0']), '1.2.3');
  assert.equal(fixedFromRange('<1.2.3 || >=1.4.0 <1.6.0', ['1.0.0', '1.5.0']), '1.6.0');
  assert.equal(fixedFromRange('<7.1', []), '7.1.0');
  assert.equal(fixedFromRange('<=7.0.6', ['7.0.6']), null);
  assert.equal(fixedFromRange('7.0.0 - 7.0.6', ['7.0.6']), null);
  assert.equal(fixedFromRange('>=7.0.0', ['7.0.6']), null);
  assert.equal(fixedFromRange(null, ['7.0.6']), null);
});

test('parentRanges: every package asking for it, resolved the way Node does, only for vulnerable copies', () => {
  const lock: LockPackages = {
    '': { devDependencies: { a: '^1.0.0', x: '^2.0.0' } },
    'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
    'node_modules/a/node_modules/x': { version: '1.0.0' },
    'node_modules/b': { version: '1.0.0', dependencies: { x: '^2.0.0' } },
    'node_modules/b/node_modules/c': { version: '1.0.0', peerDependencies: { x: '^2.1.0' } },
    'node_modules/x': { version: '2.0.0' },
  };
  const vulnerable2 = (version: string) => version.startsWith('2.');
  assert.deepEqual(parentRanges(lock, 'x', vulnerable2), [
    { parent: '(root)', range: '^2.0.0' },
    { parent: 'b', range: '^2.0.0' },
    { parent: 'c', range: '^2.1.0' },
  ]);
  assert.deepEqual(
    parentRanges(lock, 'x', (version) => version.startsWith('1.')),
    [{ parent: 'a', range: '^1.0.0' }],
  );
  assert.deepEqual(
    parentRanges(lock, 'nothing', () => true),
    [],
  );
});

test('findCopies: every chain to every copy, cycles skipped', () => {
  const cyclic: LsNode = {
    dependencies: {
      a: { version: '1.0.0', dependencies: { b: { version: '2.0.0', dependencies: { a: { version: '1.0.0' } } } } },
      c: { version: '1.0.0', dependencies: { b: { version: '3.0.0' } } },
    },
  };
  assert.deepEqual(findCopies(cyclic, 'b'), [
    { version: '2.0.0', chain: ['a', 'b'] },
    { version: '3.0.0', chain: ['c', 'b'] },
  ]);
  assert.deepEqual(findCopies(cyclic, 'a'), [{ version: '1.0.0', chain: ['a'] }]);
});

// --- lockfile diff ---

const lock = (packages: Record<string, string>) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'personal-website' },
      ...Object.fromEntries(Object.entries(packages).map(([key, version]) => [key, { version }])),
    },
  });

test('lockDiff: a new package and a new duplicate copy say STOP; an in-place bump does not', () => {
  const before = lock({ 'node_modules/vite': '8.3.4', 'node_modules/astro': '7.4.0', 'node_modules/old': '1.0.0' });
  const after = lock({
    'node_modules/vite': '8.3.4',
    'node_modules/astro': '7.4.7',
    'node_modules/astro/node_modules/vite': '8.4.0',
    'node_modules/@isaacs/nonrecursive-glob-match': '1.1.0',
  });
  const diff = lockDiff(before, after);
  assert.deepEqual(diff, {
    added: ['@isaacs/nonrecursive-glob-match 1.1.0'],
    removed: ['old'],
    newDuplicates: ['vite 8.3.4, 8.4.0'],
  });
  assert.match(formatLockDiff(diff), /STOP: new packages or copies\. Ask the user/);

  const bumped = lockDiff(
    before,
    lock({ 'node_modules/vite': '8.3.5', 'node_modules/astro': '7.4.7', 'node_modules/old': '1.0.0' }),
  );
  assert.deepEqual(bumped, { added: [], removed: [], newDuplicates: [] });
  assert.match(formatLockDiff(bumped), /No new packages or copies\./);
});

test('runLockDiff reads HEAD through git show (allow-listed), with a secret-free env', async () => {
  const w = world();
  const head = lock({ 'node_modules/a': '1.0.0' });
  w.commands.set('git show HEAD:package-lock.json', ok(head));
  const diff = await runLockDiff(w.exec, PARENT_ENV, lock({ 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0' }));
  assert.deepEqual(diff.added, ['b 1.0.0']);
  const [call] = w.execCalls;
  assert.equal(call?.line, 'git show HEAD:package-lock.json');
  assert.equal(call?.env.GIT_TERMINAL_PROMPT, '0');
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'CV_PHONE', 'CLOUDFLARE_API_TOKEN', 'NPM_TOKEN']) {
    assert.ok(!(name in (call?.env ?? {})), name);
  }
});

// --- read-only and secrets ---

test('read-only: only allow-listed commands run, children get no secrets, and npm install is refused', async () => {
  const w = world();
  await w.report();
  const allowed = new Set(DEPS_ALLOWED_COMMANDS.map((command) => command.join(' ')));
  assert.ok(w.execCalls.length > 0);
  for (const call of w.execCalls) {
    assert.ok(allowed.has(call.line), call.line);
    for (const name of Object.keys(PARENT_ENV).filter((key) => key !== 'PATH')) assert.ok(!(name in call.env), name);
  }
  for (const command of DEPS_ALLOWED_COMMANDS.map((entry) => entry.join(' '))) {
    assert.doesNotMatch(command, /\b(install|ci|update|fix|add|commit|push|dismiss)\b/);
  }
  const run = commandRunner(w.exec, PARENT_ENV, 1000, DEPS_ALLOWED_COMMANDS);
  await assert.rejects(run('npm', 'install', 'astro@8.0.0'), CommandNotAllowedError);
  await assert.rejects(run('npm', 'audit', 'fix'), CommandNotAllowedError);
  // site-health's own list is unchanged: it can't run npm ls.
  await assert.rejects(commandRunner(w.exec, PARENT_ENV)('npm', 'ls', '--all', '--json'), CommandNotAllowedError);
});

test('the token only goes to api.github.com, with GET and no redirect following', async () => {
  const w = world();
  await w.report();
  assert.ok(w.requests.length >= 2);
  for (const request of w.requests) {
    assert.equal(request.method, 'GET');
    assert.ok(request.url.startsWith('https://api.github.com/'), request.url);
    assert.equal(request.redirect, 'manual');
    assert.equal(request.auth, `Bearer ${TOKEN}`);
  }
});

test('no token, phone or email is printed, even when they appear in an advisory', async () => {
  const w = world();
  const leaky = alert(UNDICI, 'undici', 'high', '< 7.30.1', '7.30.1');
  leaky.security_advisory.summary = `reported by ${EMAIL}, call ${PHONE}, key ${TOKEN}`;
  w.routes.set(DEPENDABOT, () => json([leaky]));
  const { text } = await w.report();
  for (const secret of [TOKEN, PHONE, EMAIL]) assert.ok(!text.includes(secret));
  // Masked before the summary is cut to 80 characters, so no fragment of the token is left either.
  assert.ok(!text.includes('ghp_'));
  // (The phone masker matches the last 9 digits, so a country code may stay; the number itself never does.)
  assert.match(text, /\[email\], call (?:\+972 )?\[phone\], key \[token\]/);
});

test('without a token the GitHub lines are WARNs naming the reason; the npm lines still run', async () => {
  const w = world();
  const { line } = await w.report({ token: null, tokenProblem: 'gh is not available' });
  assert.equal(line('Dependabot alerts').status, 'WARN');
  assert.match(line('Dependabot alerts').detail, /no GitHub token: gh is not available/);
  assert.equal(line('npm audit').status, 'OK');
  assert.equal(w.requests.length, 0);
});

// --- the skill ---

test('the /deps-fix skill is user-invoked only and pre-approves only the read-only report', () => {
  const skill = fs.readFileSync(path.join(ROOT, '.claude', 'skills', 'deps-fix', 'SKILL.md'), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill)?.[1] ?? '';
  assert.match(frontmatter, /^name: deps-fix$/m);
  assert.match(frontmatter, /^disable-model-invocation: true$/m);
  const tools = /^allowed-tools: (.*)$/m.exec(frontmatter)?.[1] ?? '';
  assert.deepEqual(
    tools.split(/,\s*/).sort(),
    [
      'Bash(npm run deps:report)',
      'Bash(npm run deps:report -- --lock-diff)',
      'PowerShell(npm run deps:report)',
      'PowerShell(npm run deps:report -- --lock-diff)',
    ].sort(),
  );
  for (const rule of ['npm ci', '--save-exact', 'AskUserQuestion', 'npm run test:e2e:linux', 'npm run health']) {
    assert.ok(skill.includes(rule), rule);
  }
  // Task 2.32: the lockfile-only refresh comes before an override, and npm update has exactly one scoped exception.
  assert.ok(skill.indexOf('**Lockfile-only refresh**') < skill.indexOf('**Override**'));
  assert.match(
    skill,
    /Never run `npm audit fix` or `npm update`.*\*\*One scoped exception:\*\*\s+`npm update <pkg>` for a single package/s,
  );
  assert.match(skill, /git diff --stat package\.json/);
});
