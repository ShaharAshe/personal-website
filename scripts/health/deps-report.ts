// The read-only dependency report behind /deps-fix (Task 2.29): npm run deps:report. It gathers what the skill needs
// to plan a fix the way Task 2.26 did, and changes nothing:
//   - preconditions: a task/* branch, a clean working tree, node_modules installed;
//   - open Dependabot alerts, and open secret-scanning alerts (a count only);
//   - npm audit, npm outdated, and the chains that pull each vulnerable package in (one npm ls --all --json);
//   - per finding: installed copies, the vulnerable range, the fixed version, a dev-only / prod-dep hint, flags
//     (direct, major, no-fix) and, for a direct dependency, the install command that keeps package.json's version
//     style (installCommand()).
// lockDiff() compares two lockfiles (npm run deps:report -- --lock-diff: HEAD against the working file), so the skill
// can stop when an update adds a package or a second copy of one.
//
// It reuses site-health.ts for everything security-related: the GET-only api.github.com client, the token, the command
// allow-list runner with a secret-free env, and the masker. runDepsReport() takes an injected fetch and exec, so tests
// use fakes (tests/deps-report.test.ts). CLI: scripts/health/check-deps.ts.

import {
  type CheckResult,
  type Env,
  type Exec,
  type RunCommand,
  CommandFailedError,
  SEVERITIES,
  commandRunner,
  describeError,
  gitHub,
  REPO,
  satisfiesRange,
  severityText,
} from './site-health.ts';

/** The only commands the dependency report may run, exactly as listed. All of them only read. */
export const DEPS_ALLOWED_COMMANDS: readonly (readonly string[])[] = [
  ['git', 'rev-parse', '--abbrev-ref', 'HEAD'],
  ['git', 'status', '--porcelain'],
  ['git', 'show', 'HEAD:package-lock.json'],
  ['npm', 'audit', '--json'],
  ['npm', 'outdated', '--json'],
  ['npm', 'ls', '--all', '--json'],
  ['gh', 'auth', 'token'],
];

/** npm audit and npm ls can take a while on a cold cache. */
export const DEPS_TIMEOUT_MS = 60_000;
export const TASK_BRANCH = /^task\/\S+$/;
/** Chains shown per finding. */
export const MAX_CHAINS = 3;
const MAX_DEPTH = 40;

const API_REPO = `repos/${REPO}`;

export interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
}

// --- versions and ranges ---

function major(version: string | null | undefined): number | null {
  const match = /^v?(\d+)/.exec((version ?? '').trim());
  return match ? Number(match[1]) : null;
}

/**
 * Whether a version is in a vulnerable range, in GitHub's form (`>= 7.0.0, < 7.30.1`) or npm audit's
 * (`<7.30.1`, `7.0.0 - 7.30.0`, `… || …`). null when the range can't be read.
 */
export function inRange(version: string, range: string): boolean | null {
  try {
    return range.split('||').some((alternative) => {
      const text = alternative.trim();
      if (text === '' || text === '*') return true;
      const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
      const normalized = hyphen
        ? `>=${hyphen[1]} <=${hyphen[2]}`
        : text
            .split(/\s*,\s*/)
            .map((part) => part.replace(/^(>=|<=|>|<|=)\s+/, '$1'))
            .join(' ');
      return satisfiesRange(version, normalized);
    });
  } catch {
    return null;
  }
}

const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

/**
 * The npm install command for a direct dependency that keeps the version style package.json already uses: an exact
 * pin stays exact (--save-exact), a caret stays a caret (npm's default; there's no .npmrc save-exact). Anything else
 * (a tilde, a range, a tag, a URL) returns null: the skill asks first, never switching pinned and ranged on its own.
 */
export function installCommand(name: string, version: string, currentSpec: string | undefined): string | null {
  if (!currentSpec || !PACKAGE_NAME.test(name) || !VERSION.test(version)) return null;
  const spec = currentSpec.trim();
  if (VERSION.test(spec)) return `npm install --save-exact ${name}@${version}`;
  if (/^\^\d/.test(spec)) return `npm install ${name}@${version}`;
  return null;
}

// --- the dependency tree ---

export interface LsNode {
  version?: string;
  dependencies?: Record<string, LsNode>;
}

export interface InstalledCopy {
  version: string;
  /** Package names from the root dependency down to the package itself. */
  chain: string[];
}

/** Every chain in `npm ls --all --json` output that ends at the named package (cycles skipped, depth-limited). */
export function findCopies(tree: LsNode, name: string, limit = 50): InstalledCopy[] {
  const found: InstalledCopy[] = [];
  const walk = (deps: Record<string, LsNode> | undefined, chain: string[]) => {
    for (const [dep, node] of Object.entries(deps ?? {})) {
      if (found.length >= limit) return;
      if (chain.includes(dep)) continue;
      const next = [...chain, dep];
      if (dep === name && node.version) found.push({ version: node.version, chain: next });
      if (next.length < MAX_DEPTH) walk(node.dependencies, next);
    }
  };
  walk(tree.dependencies, []);
  return found;
}

export type ScopeHint = 'dev-only' | 'prod-dep' | 'unknown';

/**
 * dev-only when every chain starts at a devDependency; prod-dep when any starts at a dependency (on this static site
 * that is still build time unless the code ships to the browser, which the skill checks). Without chains it falls back
 * to Dependabot's scope.
 */
export function scopeHint(copies: InstalledCopy[], pkg: PackageJson, dependabotScope?: string): ScopeHint {
  const roots = copies.map((copy) => copy.chain[0] ?? '');
  if (roots.some((root) => root in (pkg.dependencies ?? {}))) return 'prod-dep';
  if (roots.length > 0 && roots.every((root) => root in (pkg.devDependencies ?? {}))) return 'dev-only';
  if (dependabotScope === 'development') return 'dev-only';
  if (dependabotScope === 'runtime') return 'prod-dep';
  return 'unknown';
}

// --- the sources ---

interface DependabotAlert {
  number?: number;
  dependency?: { package?: { name?: string }; scope?: string; relationship?: string; manifest_path?: string };
  security_advisory?: { ghsa_id?: string; summary?: string; severity?: string };
  security_vulnerability?: {
    severity?: string;
    package?: { name?: string };
    vulnerable_version_range?: string;
    first_patched_version?: { identifier?: string } | null;
  };
}

interface AuditVia {
  name?: string;
  title?: string;
  url?: string;
  severity?: string;
  range?: string;
}

interface AuditEntry {
  name?: string;
  severity?: string;
  isDirect?: boolean;
  via?: (string | AuditVia)[];
  effects?: string[];
  range?: string;
  fixAvailable?: boolean | { name?: string; version?: string; isSemVerMajor?: boolean };
}

interface AuditReport {
  vulnerabilities?: Record<string, AuditEntry>;
  metadata?: { vulnerabilities?: Record<string, number> };
  error?: { summary?: string };
}

export interface OutdatedEntry {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  type: 'dependency' | 'devDependency' | 'other';
}

export type Flag = 'direct' | 'major' | 'no-fix';

export interface Finding {
  /** GHSA id, or the advisory title when there is none. */
  advisory: string;
  summary: string;
  package: string;
  severity: string;
  sources: ('Dependabot' | 'npm audit')[];
  vulnerableRange: string | null;
  /** The first patched version (Dependabot), or null. */
  fixedIn: string | null;
  /** npm audit's fix, e.g. "wrangler@4.153.0" (a parent bump), or null. */
  fixVia: string | null;
  installed: { version: string; vulnerable: boolean | null }[];
  chains: string[];
  scope: ScopeHint;
  flags: Flag[];
  /** For a direct dependency (or a direct parent from npm audit's fix): the command that keeps the version style. */
  installAs: string | null;
}

export interface DepsReport {
  preconditions: CheckResult[];
  sources: CheckResult[];
  findings: Finding[];
  /** npm audit entries flagged only through another vulnerable package (e.g. miniflare through undici). */
  through: string[];
  outdated: OutdatedEntry[];
}

export interface DepsOptions {
  fetch: typeof fetch;
  exec: Exec;
  env: Env;
  token: string | null;
  tokenProblem?: string;
  packageJson: PackageJson;
  nodeModulesExists: boolean;
  timeoutMs?: number;
}

function parseJson<T>(command: string[], stdout: string): T {
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new CommandFailedError(command, { code: 1, stdout: '', stderr: '', error: 'output is not JSON' });
  }
}

async function readCommandJson<T>(run: RunCommand, command: string[]): Promise<T> {
  const result = await run(...command);
  // npm audit, outdated and ls exit 1 when they find something; only a missing tool or a timeout is an error.
  if (result.error !== undefined) throw new CommandFailedError(command, result);
  return parseJson<T>(command, result.stdout.trim() || '{}');
}

const GHSA = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i;
const RANK: Record<string, number> = Object.fromEntries(SEVERITIES.map((level, i) => [level, i]));

function rank(severity: string): number {
  return RANK[severity] ?? SEVERITIES.length;
}

async function settle<T>(name: string, read: () => Promise<{ data: T; detail: string }>) {
  try {
    const { data, detail } = await read();
    return { data, line: { name, status: 'OK', detail } as CheckResult };
  } catch (error) {
    return { data: null, line: { name, ...describeError(error) } as CheckResult };
  }
}

async function preconditions(run: RunCommand, nodeModulesExists: boolean): Promise<CheckResult[]> {
  const lines: CheckResult[] = [];
  try {
    const result = await run('git', 'rev-parse', '--abbrev-ref', 'HEAD');
    const branch = result.stdout.trim();
    if (result.error !== undefined || result.code !== 0) {
      throw new CommandFailedError(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], result);
    }
    lines.push(
      TASK_BRANCH.test(branch)
        ? { name: 'Branch', status: 'OK', detail: `on ${branch}` }
        : {
            name: 'Branch',
            status: 'FAIL',
            detail: `on ${branch || '(unknown)'}, not a task/* branch`,
            todo: 'Switch to a task branch first: git switch -c task/<milestone>-<n>-<slug>.',
          },
    );
  } catch (error) {
    lines.push({ name: 'Branch', ...describeError(error) });
  }
  try {
    const result = await run('git', 'status', '--porcelain');
    if (result.error !== undefined || result.code !== 0) {
      throw new CommandFailedError(['git', 'status', '--porcelain'], result);
    }
    const changed = result.stdout.split(/\r?\n/).filter(Boolean).length;
    lines.push(
      changed === 0
        ? { name: 'Working tree', status: 'OK', detail: 'clean' }
        : {
            name: 'Working tree',
            status: 'FAIL',
            detail: `${changed} changed or untracked ${changed === 1 ? 'file' : 'files'}`,
            todo: 'Commit or discard them first, so the update is the only change on the branch (git status).',
          },
    );
  } catch (error) {
    lines.push({ name: 'Working tree', ...describeError(error) });
  }
  lines.push(
    nodeModulesExists
      ? { name: 'node_modules', status: 'OK', detail: 'installed' }
      : { name: 'node_modules', status: 'FAIL', detail: 'missing', todo: 'Run npm ci (never npm i), then run again.' },
  );
  return lines;
}

function outdatedEntries(
  raw: Record<string, { current?: string; wanted?: string; latest?: string }>,
  pkg: PackageJson,
) {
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

/** True when the latest version is a major ahead of what's installed. */
export function behindMajor(entry: OutdatedEntry): boolean {
  const have = major(entry.current !== '?' ? entry.current : entry.wanted);
  const latest = major(entry.latest);
  return have !== null && latest !== null && have < latest;
}

interface Draft {
  advisory: string;
  summary: string;
  package: string;
  severity: string;
  sources: Set<'Dependabot' | 'npm audit'>;
  range: string | null;
  fixedIn: string | null;
  noPatch: boolean;
  fixVia: { name?: string; version?: string; isSemVerMajor?: boolean } | null;
  auditNoFix: boolean;
  scope?: string;
}

/** Merges Dependabot alerts and npm audit advisories (by GHSA and package) into findings. */
export function buildFindings(
  alerts: DependabotAlert[] | null,
  audit: AuditReport | null,
  tree: LsNode | null,
  pkg: PackageJson,
): { findings: Finding[]; through: string[] } {
  const drafts = new Map<string, Draft>();
  const draft = (advisory: string, name: string, init: () => Draft) => {
    const key = `${advisory}|${name}`;
    let entry = drafts.get(key);
    if (!entry) {
      entry = init();
      drafts.set(key, entry);
    }
    return entry;
  };

  for (const alert of alerts ?? []) {
    const name = alert.security_vulnerability?.package?.name ?? alert.dependency?.package?.name ?? '?';
    const advisory = alert.security_advisory?.ghsa_id ?? `alert #${alert.number ?? '?'}`;
    const entry = draft(advisory, name, () => ({
      advisory,
      summary: alert.security_advisory?.summary ?? '',
      package: name,
      severity: alert.security_advisory?.severity ?? alert.security_vulnerability?.severity ?? 'unknown',
      sources: new Set(),
      range: null,
      fixedIn: null,
      noPatch: false,
      fixVia: null,
      auditNoFix: false,
    }));
    entry.sources.add('Dependabot');
    entry.range = alert.security_vulnerability?.vulnerable_version_range ?? entry.range;
    const patched = alert.security_vulnerability?.first_patched_version?.identifier ?? null;
    entry.fixedIn = patched ?? entry.fixedIn;
    entry.noPatch = patched === null;
    entry.scope = alert.dependency?.scope;
  }

  const through: string[] = [];
  for (const [key, entry] of Object.entries(audit?.vulnerabilities ?? {})) {
    const name = entry.name ?? key;
    const advisories = (entry.via ?? []).filter((via): via is AuditVia => typeof via === 'object' && via !== null);
    if (advisories.length === 0) {
      const parents = (entry.via ?? []).filter((via): via is string => typeof via === 'string');
      through.push(`${name} (through ${parents.join(', ') || '?'})`);
      continue;
    }
    for (const via of advisories) {
      const advisory = GHSA.exec(via.url ?? '')?.[0] ?? via.title ?? 'advisory';
      const item = draft(advisory, name, () => ({
        advisory,
        summary: via.title ?? '',
        package: name,
        severity: via.severity ?? entry.severity ?? 'unknown',
        sources: new Set(),
        range: null,
        fixedIn: null,
        noPatch: false,
        fixVia: null,
        auditNoFix: false,
      }));
      item.sources.add('npm audit');
      item.range ??= via.range ?? entry.range ?? null;
      item.summary ||= via.title ?? '';
      if (typeof entry.fixAvailable === 'object') item.fixVia = entry.fixAvailable;
      item.auditNoFix = entry.fixAvailable === false;
    }
  }

  const findings = [...drafts.values()].map((entry): Finding => {
    const copies = tree ? findCopies(tree, entry.package) : [];
    const versions = [...new Set(copies.map((copy) => copy.version))];
    const installed = versions.map((version) => ({
      version,
      vulnerable: entry.range ? inRange(version, entry.range) : null,
    }));
    const vulnerableCopies = copies.filter((copy) => !entry.range || inRange(copy.version, entry.range) !== false);
    const chains = [...new Set((vulnerableCopies.length ? vulnerableCopies : copies).map(chainText))];
    const direct = entry.package in (pkg.dependencies ?? {}) || entry.package in (pkg.devDependencies ?? {});
    const specOf = (name: string) => pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
    const installedMajor = Math.max(
      ...installed.filter((copy) => copy.vulnerable !== false).map((copy) => major(copy.version) ?? -1),
      -1,
    );
    const fixMajor = major(entry.fixedIn);
    const isMajor =
      (fixMajor !== null && installedMajor >= 0 && fixMajor > installedMajor) || entry.fixVia?.isSemVerMajor === true;
    const noFix = entry.fixedIn === null && (entry.noPatch || (entry.auditNoFix && entry.fixVia === null));
    const flags: Flag[] = [
      ...(direct ? (['direct'] as const) : []),
      ...(isMajor ? (['major'] as const) : []),
      ...(noFix ? (['no-fix'] as const) : []),
    ];
    let installAs: string | null = null;
    if (direct && entry.fixedIn) installAs = installCommand(entry.package, entry.fixedIn, specOf(entry.package));
    else if (entry.fixVia?.name && entry.fixVia.version && entry.fixVia.name !== entry.package) {
      installAs = installCommand(entry.fixVia.name, entry.fixVia.version, specOf(entry.fixVia.name));
    }
    return {
      advisory: entry.advisory,
      summary: entry.summary,
      package: entry.package,
      severity: entry.severity,
      sources: [...entry.sources].sort(),
      vulnerableRange: entry.range,
      fixedIn: entry.fixedIn,
      fixVia: entry.fixVia?.name && entry.fixVia.version ? `${entry.fixVia.name}@${entry.fixVia.version}` : null,
      installed,
      chains,
      scope: scopeHint(copies, pkg, entry.scope),
      flags,
      installAs,
    };
  });

  findings.sort((a, b) => rank(a.severity) - rank(b.severity) || a.package.localeCompare(b.package));
  return { findings, through: through.sort() };
}

function chainText(copy: InstalledCopy): string {
  return `${copy.chain.join(' › ')}@${copy.version}`;
}

function severityCounts(items: { severity: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.severity] = (counts[item.severity] ?? 0) + 1;
  return counts;
}

export async function runDepsReport(options: DepsOptions): Promise<DepsReport> {
  const timeoutMs = options.timeoutMs ?? DEPS_TIMEOUT_MS;
  const run = commandRunner(options.exec, options.env, timeoutMs, DEPS_ALLOWED_COMMANDS);
  const github = gitHub(options.fetch, options.token, options.tokenProblem ?? 'not logged in', timeoutMs);

  const [pre, dependabot, secrets, audit, outdated, tree] = await Promise.all([
    preconditions(run, options.nodeModulesExists),
    settle('Dependabot alerts', async () => {
      const data = await github.json<DependabotAlert[]>(`${API_REPO}/dependabot/alerts?state=open&per_page=100`);
      const counts = severityCounts(
        data.map((alert) => ({
          severity: alert.security_advisory?.severity ?? alert.security_vulnerability?.severity ?? 'unknown',
        })),
      );
      return { data, detail: data.length ? `${data.length} open (${severityText(counts)})` : '0 open' };
    }),
    settle('Secret scanning alerts', async () => {
      // Only the count is ever used: nothing about a secret alert is printed.
      const data = (await github.json<unknown[]>(`${API_REPO}/secret-scanning/alerts?state=open&per_page=100`)).length;
      return { data, detail: `${data} open` };
    }),
    settle('npm audit', async () => {
      const data = await readCommandJson<AuditReport>(run, ['npm', 'audit', '--json']);
      const counts = data.metadata?.vulnerabilities;
      if (!counts) {
        throw new CommandFailedError(['npm', 'audit', '--json'], {
          code: 1,
          stdout: '',
          stderr: '',
          error: (data.error?.summary ?? '').split(/\r?\n/)[0] || 'no vulnerability counts in the output',
        });
      }
      const total = SEVERITIES.reduce((sum, level) => sum + (counts[level] ?? 0), 0);
      return { data, detail: total ? `${total} (${severityText(counts)})` : '0 vulnerabilities' };
    }),
    settle('npm outdated', async () => {
      const raw = await readCommandJson<Record<string, { current?: string; wanted?: string; latest?: string }>>(run, [
        'npm',
        'outdated',
        '--json',
      ]);
      const data = outdatedEntries(raw, options.packageJson);
      const majors = data.filter(behindMajor).length;
      return { data, detail: `${data.length} outdated, ${majors} behind a major` };
    }),
    settle('Dependency tree (npm ls)', async () => {
      const data = await readCommandJson<LsNode>(run, ['npm', 'ls', '--all', '--json']);
      // Top level = package.json's entries plus any hoisted optional or extraneous package npm ls lists there.
      return { data, detail: `${Object.keys(data.dependencies ?? {}).length} top-level packages read` };
    }),
  ]);

  const sources = [dependabot.line, secrets.line, audit.line, outdated.line, tree.line];
  if (typeof secrets.data === 'number' && secrets.data > 0) {
    secrets.line.status = 'FAIL';
    secrets.line.todo =
      'Open Security → Secret scanning on GitHub and rotate each leaked secret first. /deps-fix does not handle these.';
  }
  const { findings, through } = buildFindings(dependabot.data, audit.data, tree.data, options.packageJson);
  return { preconditions: pre, sources, findings, through, outdated: outdated.data ?? [] };
}

// --- formatting ---

const cell = (text: string) => text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

function statusTable(title: string, lines: CheckResult[]): string[] {
  return [
    `## ${title}`,
    '',
    '| Status | Check | Detail |',
    '|---|---|---|',
    ...lines.map((line) => `| ${line.status} | ${cell(line.name)} | ${cell(line.detail)} |`),
    '',
  ];
}

/** The Markdown report: preconditions, sources, findings, majors behind, and what to do. Masked. */
export function formatDepsReport(report: DepsReport, mask: (text: string) => string = (text) => text): string {
  const lines = [...statusTable('Preconditions', report.preconditions), ...statusTable('Sources', report.sources)];

  lines.push('## Findings', '');
  if (report.findings.length === 0) {
    lines.push('No open Dependabot alerts or npm audit findings.', '');
  } else {
    lines.push(
      '| # | Package | Severity | Advisory | Source | Installed | Vulnerable | Fixed in | Chain | Scope hint | Flags | Install as |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|',
    );
    report.findings.forEach((finding, i) => {
      const installed =
        finding.installed
          .map(
            (copy) =>
              `${copy.version}${copy.vulnerable === true ? ' (vulnerable)' : copy.vulnerable === null ? ' (?)' : ''}`,
          )
          .join(', ') || 'not installed';
      const more = finding.chains.length > MAX_CHAINS ? `; +${finding.chains.length - MAX_CHAINS} more` : '';
      const fixed = finding.fixedIn ?? (finding.fixVia ? `via ${finding.fixVia}` : 'no fix yet');
      // Masked before it's cut, so a secret can't survive as a fragment too short to recognize.
      const advisory = finding.summary
        ? `${finding.advisory}: ${mask(finding.summary).slice(0, 80)}`
        : finding.advisory;
      lines.push(
        `| ${[
          String(i + 1),
          finding.package,
          finding.severity,
          advisory,
          finding.sources.join(' + '),
          installed,
          finding.vulnerableRange ?? '?',
          fixed,
          (finding.chains.slice(0, MAX_CHAINS).join('; ') || '(none found)') + more,
          finding.scope,
          finding.flags.join(', ') || '-',
          finding.installAs ? `\`${finding.installAs}\`` : finding.flags.includes('direct') ? 'ask' : '-',
        ]
          .map(cell)
          .join(' | ')} |`,
      );
    });
    lines.push('');
  }
  if (report.through.length > 0)
    lines.push(`Also flagged by npm audit through those: ${report.through.join(', ')}.`, '');

  const majors = report.outdated.filter(behindMajor);
  lines.push('## Behind a major (npm outdated)', '');
  if (majors.length === 0) {
    lines.push('None.', '');
  } else {
    lines.push('| Package | Current | Wanted | Latest | Type |', '|---|---|---|---|---|');
    for (const entry of majors) {
      lines.push(`| ${[entry.name, entry.current, entry.wanted, entry.latest, entry.type].map(cell).join(' | ')} |`);
    }
    lines.push('');
  }
  const minor = report.outdated.length - majors.length;
  if (minor > 0) lines.push(`${minor} more outdated within their major (npm outdated lists them).`, '');

  const problems = [...report.preconditions, ...report.sources].filter((line) => line.status !== 'OK');
  lines.push('## What to do', '');
  if (problems.length === 0) {
    lines.push('Nothing blocks a plan.');
  } else {
    for (const line of [...problems].sort((a, b) => (a.status === b.status ? 0 : a.status === 'FAIL' ? -1 : 1))) {
      lines.push(`- ${line.status} ${line.name}: ${line.todo ?? 'see the detail.'}`);
    }
  }
  return mask(lines.join('\n'));
}

// --- lockfile diff ---

interface Lockfile {
  packages?: Record<string, { version?: string }>;
}

export interface LockDiff {
  added: string[];
  removed: string[];
  /** Packages with more installed copies than before ("vite 8.3.5, 8.4.0"). */
  newDuplicates: string[];
}

function copiesByName(lock: Lockfile): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const [location, info] of Object.entries(lock.packages ?? {})) {
    const index = location.lastIndexOf('node_modules/');
    if (index === -1) continue;
    const name = location.slice(index + 'node_modules/'.length);
    byName.set(name, [...(byName.get(name) ?? []), info.version ?? '?']);
  }
  return byName;
}

/** What an update changed in the lockfile's package set (lockfile v2/v3 `packages`). */
export function lockDiff(beforeText: string, afterText: string): LockDiff {
  const before = copiesByName(JSON.parse(beforeText) as Lockfile);
  const after = copiesByName(JSON.parse(afterText) as Lockfile);
  const added = [...after.keys()]
    .filter((name) => !before.has(name))
    .map((name) => `${name} ${[...new Set(after.get(name))].join(', ')}`);
  const removed = [...before.keys()].filter((name) => !after.has(name));
  const newDuplicates = [...after.entries()]
    .filter(([name, versions]) => versions.length > 1 && versions.length > (before.get(name)?.length ?? 0))
    .filter(([name]) => before.has(name))
    .map(([name, versions]) => `${name} ${versions.join(', ')}`);
  return { added: added.sort(), removed: removed.sort(), newDuplicates: newDuplicates.sort() };
}

/** The lockfile diff as text; says to stop and ask when anything was added or duplicated. Masked. */
export function formatLockDiff(diff: LockDiff, mask: (text: string) => string = (text) => text): string {
  const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`) : ['- none']);
  const stop = diff.added.length > 0 || diff.newDuplicates.length > 0;
  return mask(
    [
      '## Lockfile against HEAD',
      '',
      'New packages:',
      ...list(diff.added),
      '',
      'New duplicate copies:',
      ...list(diff.newDuplicates),
      '',
      'Removed packages:',
      ...list(diff.removed),
      '',
      stop
        ? 'STOP: new packages or copies. Ask the user before going on (name, version, why it came in, size).'
        : 'No new packages or copies.',
    ].join('\n'),
  );
}

/** HEAD's package-lock.json against the working file's text. */
export async function runLockDiff(exec: Exec, env: Env, workingLock: string): Promise<LockDiff> {
  const run = commandRunner(exec, env, DEPS_TIMEOUT_MS, DEPS_ALLOWED_COMMANDS);
  const result = await run('git', 'show', 'HEAD:package-lock.json');
  if (result.error !== undefined || result.code !== 0) {
    throw new CommandFailedError(['git', 'show', 'HEAD:package-lock.json'], result);
  }
  return lockDiff(result.stdout, workingLock);
}
