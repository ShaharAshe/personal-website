// The daily build's watchdog (Task 4.2b, done in 2.27; scripts/ci/daily-build-watch.ts): decide() for each case, the
// reminder's @mention, the API calls through a fake fetch (dry run writes nothing, the token is never logged, Issues off
// fails), and the workflow file (least-privilege permissions, only GitHub's own actions, not the "build" check name).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  DEFAULT_THRESHOLD_DAYS,
  ISSUE_MARKER,
  IssuesDisabledError,
  OWNER_MENTION,
  dayCount,
  daysSince,
  decide,
  inactivityDeadline,
  parseDryRun,
  parseThresholdDays,
  runWatch,
  stepSummary,
  type Situation,
} from '../scripts/ci/daily-build-watch.ts';

const ROOT = path.join(import.meta.dirname, '..');
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2027-01-10T05:41:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

const situation = (overrides: Partial<Situation> = {}): Situation => ({
  lastCommitAt: ago(1),
  now: NOW,
  thresholdDays: 45,
  deployState: 'active',
  openIssue: null,
  ...overrides,
});

// --- decide() ---

test('the default threshold is 45 days, 15 days before GitHub would disable the schedule', () => {
  assert.equal(DEFAULT_THRESHOLD_DAYS, 45);
});

test('44 days without a commit: nothing to do', () => {
  assert.equal(decide(situation({ lastCommitAt: ago(44) })).action, 'none');
});

test('45 days without a commit: opens a reminder', () => {
  const decision = decide(situation({ lastCommitAt: ago(45) }));
  assert.equal(decision.action, 'open');
  if (decision.action !== 'open') return;
  assert.ok(decision.title.startsWith(ISSUE_MARKER));
  assert.match(decision.title, /45 days without a commit/);
  assert.match(decision.body, /Merge any real PR/);
});

test('stale with a reminder already open: nothing to do (one reminder at a time)', () => {
  const decision = decide(situation({ lastCommitAt: ago(50), openIssue: { number: 7, title: `${ISSUE_MARKER} x` } }));
  assert.deepEqual(decision, { action: 'none', reason: 'reminder #7 is already open' });
});

test('fresh again with a reminder open: closes it', () => {
  const decision = decide(situation({ lastCommitAt: ago(2), openIssue: { number: 7, title: `${ISSUE_MARKER} x` } }));
  assert.equal(decision.action, 'close');
  if (decision.action === 'close') assert.equal(decision.issue, 7);
});

test('deploy.yml disabled for inactivity: opens a reminder even with a commit today', () => {
  const decision = decide(situation({ lastCommitAt: ago(0), deployState: 'disabled_inactivity' }));
  assert.equal(decision.action, 'open');
  if (decision.action !== 'open') return;
  assert.match(decision.title, /not active \(disabled_inactivity\)/);
  assert.match(decision.body, /gh workflow enable deploy\.yml/);
});

test('deploy.yml disabled with a reminder open: not closed', () => {
  const decision = decide(
    situation({ deployState: 'disabled_manually', openIssue: { number: 3, title: `${ISSUE_MARKER} y` } }),
  );
  assert.equal(decision.action, 'none');
});

test('dayCount: "1 day", otherwise "N days"', () => {
  assert.deepEqual([0, 1, 2, 45].map(dayCount), ['0 days', '1 day', '2 days', '45 days']);
});

test('daysSince rounds down, and the day-60 date crosses month and year boundaries in UTC', () => {
  assert.equal(daysSince(new Date('2026-11-26T23:00:00Z'), new Date('2026-11-27T22:59:59Z')), 0);
  assert.equal(daysSince(new Date('2026-11-26T12:00:00Z'), new Date('2027-01-10T12:00:00Z')), 45);
  assert.equal(inactivityDeadline(new Date('2026-11-26T12:00:00Z')), '2027-01-25');
  assert.equal(inactivityDeadline(new Date('2026-12-31T23:30:00Z')), '2027-03-01');
});

test(`an opened reminder @mentions the owner (${OWNER_MENTION}) so GitHub notifies them; the close comment doesn't`, () => {
  assert.equal(OWNER_MENTION, '@ShaharAshe');
  const mention = /(^|[^\w@])@ShaharAshe(?![\w-])/;
  for (const state of ['active', 'disabled_inactivity']) {
    const decision = decide(situation({ lastCommitAt: ago(46), deployState: state }));
    assert.equal(decision.action, 'open');
    if (decision.action === 'open') {
      assert.match(decision.body, mention);
      assert.ok(decision.body.startsWith(`${OWNER_MENTION} `), 'the mention opens the body');
      assert.doesNotMatch(decision.title, /@/, 'a mention in the title would not notify; keep it in the body');
    }
  }
  const close = decide(situation({ openIssue: { number: 1, title: ISSUE_MARKER } }));
  assert.equal(close.action, 'close');
  if (close.action === 'close') assert.doesNotMatch(close.comment, /@/);
});

test('parseDryRun and parseThresholdDays', () => {
  for (const yes of ['true', 'TRUE', '1', ' true ']) assert.equal(parseDryRun(yes), true);
  for (const no of ['false', '', undefined, '0', 'yes']) assert.equal(parseDryRun(no), false);
  assert.equal(parseThresholdDays(''), 45);
  assert.equal(parseThresholdDays(undefined), 45);
  assert.equal(parseThresholdDays('0'), 0);
  assert.equal(parseThresholdDays('30'), 30);
  for (const bad of ['-1', '4.5', 'abc']) assert.throws(() => parseThresholdDays(bad), /whole number/);
});

// --- runWatch() with a fake fetch ---

const TOKEN = 'test-token-must-never-be-logged';
const REPO = 'owner/repo';

interface Call {
  method: string;
  url: string;
  body: unknown;
  auth: string | null;
}

function fakeGitHub({
  hasIssues = true,
  lastCommit = ago(1).toISOString(),
  state = 'active',
  issues = [] as { number: number; title: string; pull_request?: unknown }[],
  failOn = '',
} = {}) {
  const calls: Call[] = [];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get('Authorization'),
    });
    const endpoint = url.replace('https://api.github.com/', '');
    if (failOn && endpoint.startsWith(failOn)) return json({ message: 'boom' }, 500);
    if (method === 'GET' && endpoint === `repos/${REPO}`)
      return json({ has_issues: hasIssues, default_branch: 'main' });
    if (method === 'GET' && endpoint === `repos/${REPO}/commits/main`)
      return json({ commit: { committer: { date: lastCommit } } });
    if (method === 'GET' && endpoint === `repos/${REPO}/actions/workflows/deploy.yml`) return json({ state });
    if (method === 'GET' && endpoint.startsWith(`repos/${REPO}/issues?`)) return json(issues);
    if (method === 'POST' && endpoint === `repos/${REPO}/issues`)
      return json({ number: 42, html_url: 'https://github.com/owner/repo/issues/42' }, 201);
    if (method === 'POST' && /^repos\/owner\/repo\/issues\/\d+\/comments$/.test(endpoint)) return json({}, 201);
    if (method === 'PATCH' && /^repos\/owner\/repo\/issues\/\d+$/.test(endpoint)) return json({});
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { calls, fetch: fakeFetch };
}

async function watch(
  fake: ReturnType<typeof fakeGitHub>,
  overrides: { dryRun?: boolean; thresholdDays?: number } = {},
) {
  const logs: string[] = [];
  const result = await runWatch({
    repo: REPO,
    token: TOKEN,
    thresholdDays: overrides.thresholdDays ?? 45,
    dryRun: overrides.dryRun ?? false,
    now: NOW,
    fetch: fake.fetch,
    log: (line) => logs.push(line),
  });
  return { result, logs };
}

const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');

test('stale: opens one issue with the @mention, sending the token only in the Authorization header', async () => {
  const fake = fakeGitHub({ lastCommit: ago(46).toISOString() });
  const { result, logs } = await watch(fake);
  assert.equal(result.decision.action, 'open');
  const posted = writes(fake.calls);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.url, `https://api.github.com/repos/${REPO}/issues`);
  const body = posted[0]?.body as { title: string; body: string };
  assert.ok(body.body.startsWith(`${OWNER_MENTION} `));
  for (const call of fake.calls) assert.equal(call.auth, `Bearer ${TOKEN}`);
  assert.equal(
    [...logs, stepSummary(result)].some((line) => line.includes(TOKEN)),
    false,
  );
});

test('the open-issue lookup lists only issues opened by github-actions[bot] and ignores PRs and other titles', async () => {
  const fake = fakeGitHub({
    lastCommit: ago(46).toISOString(),
    issues: [
      { number: 5, title: `${ISSUE_MARKER} old`, pull_request: {} },
      { number: 6, title: 'Something else' },
    ],
  });
  const { result } = await watch(fake);
  assert.equal(result.decision.action, 'open', 'neither a PR nor an unrelated issue counts as the reminder');
  const lookup = fake.calls.find((call) => call.url.includes('/issues?'));
  assert.match(lookup?.url ?? '', /state=open/);
  assert.match(lookup?.url ?? '', /creator=github-actions%5Bbot%5D/);
});

test('fresh with a reminder open: comments, then closes it', async () => {
  const fake = fakeGitHub({ issues: [{ number: 9, title: `${ISSUE_MARKER} main has gone 50 days` }] });
  await watch(fake);
  const [comment, close] = writes(fake.calls);
  assert.equal(comment?.method, 'POST');
  assert.match(comment?.url ?? '', /issues\/9\/comments$/);
  assert.equal(close?.method, 'PATCH');
  assert.deepEqual(close?.body, { state: 'closed', state_reason: 'completed' });
});

test('dry run: the same reads and decision, but no POST or PATCH', async () => {
  for (const fake of [
    fakeGitHub({ lastCommit: ago(46).toISOString() }),
    fakeGitHub({ state: 'disabled_inactivity' }),
    fakeGitHub({ issues: [{ number: 9, title: `${ISSUE_MARKER} x` }] }),
  ]) {
    const { result, logs } = await watch(fake, { dryRun: true });
    assert.notEqual(result.decision.action, 'none');
    assert.deepEqual(writes(fake.calls), []);
    assert.ok(logs.some((line) => line.startsWith('[dry run] would ')));
    assert.match(stepSummary(result), /Dry run, would/);
  }
});

test('Issues turned off on the repo: fails with a clear error and writes nothing', async () => {
  const fake = fakeGitHub({ hasIssues: false, lastCommit: ago(46).toISOString() });
  await assert.rejects(watch(fake), (error: unknown) => {
    assert.ok(error instanceof IssuesDisabledError);
    assert.match(error.message, /Issues are disabled on owner\/repo/);
    return true;
  });
  assert.deepEqual(writes(fake.calls), []);
});

test('an API error fails the run with the endpoint and status, never the token', async () => {
  const fake = fakeGitHub({ failOn: `repos/${REPO}/actions/workflows` });
  await assert.rejects(watch(fake), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /GET repos\/owner\/repo\/actions\/workflows\/deploy\.yml failed with HTTP 500/);
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
  assert.deepEqual(writes(fake.calls), []);
});

// --- the workflow file ---

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { if?: string; permissions?: Record<string, string>; steps: Step[]; 'timeout-minutes'?: number };
type Workflow = { on: Record<string, unknown>; permissions: unknown; jobs: Record<string, Job> };

const load = (file: string) =>
  yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8')) as Workflow;
const watchdog = load('daily-build-watch.yml');
const deploy = load('deploy.yml');

test('daily-build-watch.yml: daily schedule, manual runs, and PRs only when the watchdog itself changes', () => {
  assert.ok(Array.isArray(watchdog.on.schedule) && watchdog.on.schedule.length === 1);
  assert.ok('workflow_dispatch' in watchdog.on);
  assert.deepEqual(watchdog.on.pull_request, {
    paths: ['.github/workflows/daily-build-watch.yml', 'scripts/ci/**'],
  });
  assert.equal(Object.keys(watchdog.on).length, 3, 'no push trigger');
});

test('daily-build-watch.yml: least privilege (nothing at the top, three scopes on the one job)', () => {
  assert.deepEqual(watchdog.permissions, {});
  assert.deepEqual(Object.keys(watchdog.jobs), ['watch']);
  assert.notEqual(Object.keys(watchdog.jobs)[0], 'build', '"build" is the required status check name');
  assert.deepEqual(watchdog.jobs.watch?.permissions, { contents: 'read', actions: 'read', issues: 'write' });
});

test('daily-build-watch.yml: only actions/checkout and actions/setup-node, at the versions deploy.yml uses', () => {
  const usesOf = (job: Job | undefined) => (job?.steps ?? []).flatMap((step) => (step.uses ? [step.uses] : []));
  const watchUses = usesOf(watchdog.jobs.watch);
  assert.deepEqual(
    watchUses.map((uses) => uses.split('@')[0]),
    ['actions/checkout', 'actions/setup-node'],
  );
  const deployUses = new Set(usesOf(deploy.jobs.build));
  for (const uses of watchUses) assert.ok(deployUses.has(uses), `${uses} differs from deploy.yml`);
});

test('daily-build-watch.yml: runs the CLI, dry run on PRs, fork PRs skipped', () => {
  const job = watchdog.jobs.watch;
  assert.match(job?.if ?? '', /head\.repo\.full_name == github\.repository/);
  const run = job?.steps.find((step) => step.run?.includes('scripts/ci/watch-daily-build.ts'));
  assert.ok(run, 'no step runs scripts/ci/watch-daily-build.ts');
  assert.match(run.env?.DRY_RUN ?? '', /github\.event_name == 'pull_request'/);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'ci', 'watch-daily-build.ts')));
});
