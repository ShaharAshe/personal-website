// The daily build's watchdog (Task 4.2b, done in Task 2.27; design-doc §13.3). GitHub turns off scheduled workflows in
// a public repo after 60 days with no repository activity, which would silently stop the daily build (no project
// refresh, no doodles). This doesn't try to keep the schedule alive by itself (GitHub doesn't document that calling
// the enable endpoint resets the timer). It opens a reminder issue instead, which @mentions the owner so GitHub
// notifies them even though github-actions[bot] opens it:
//   - stale:  the default branch's last commit is THRESHOLD_DAYS (45) or more days old, so a real PR should be merged;
//   - broken: deploy.yml's state isn't "active" (e.g. disabled_inactivity), so it has to be re-enabled by hand.
// Once neither holds, the open reminder is closed with a comment. At most one reminder is open at a time.
//
// decide() is pure; runWatch() does the GitHub API calls through an injected fetch (tests use a fake). In a dry run
// every write is skipped and logged. The token is only ever sent in the Authorization header, never logged.
// CLI: scripts/ci/watch-daily-build.ts, run by .github/workflows/daily-build-watch.yml.

export const OWNER_MENTION = '@ShaharAshe';
export const ISSUE_MARKER = '[daily build]';
export const DEPLOY_WORKFLOW = 'deploy.yml';
export const DEFAULT_THRESHOLD_DAYS = 45;
/** GitHub's rule: scheduled workflows in a public repo are disabled after 60 days without repository activity. */
export const INACTIVITY_LIMIT_DAYS = 60;
export const API_URL = 'https://api.github.com';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface OpenIssue {
  number: number;
  title: string;
}

export interface Situation {
  /** When the default branch's latest commit was committed. */
  lastCommitAt: Date;
  now: Date;
  thresholdDays: number;
  /** deploy.yml's state from the REST API: "active", "disabled_inactivity", "disabled_manually", … */
  deployState: string;
  /** The open reminder issue, if there is one. */
  openIssue: OpenIssue | null;
}

export type Decision =
  | { action: 'open'; title: string; body: string }
  | { action: 'close'; issue: number; comment: string }
  | { action: 'none'; reason: string };

/** "1 day", "0 days", "45 days". */
export function dayCount(days: number): string {
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** Whole days from `from` to `now` (rounded down). */
export function daysSince(from: Date, now: Date): number {
  return Math.floor((now.getTime() - from.getTime()) / DAY_MS);
}

/** The estimated day GitHub would disable the schedule (YYYY-MM-DD, UTC): 60 days after the last commit. */
export function inactivityDeadline(lastCommitAt: Date): string {
  return new Date(lastCommitAt.getTime() + INACTIVITY_LIMIT_DAYS * DAY_MS).toISOString().slice(0, 10);
}

export function decide({ lastCommitAt, now, thresholdDays, deployState, openIssue }: Situation): Decision {
  const days = daysSince(lastCommitAt, now);
  const deadline = inactivityDeadline(lastCommitAt);
  const stale = days >= thresholdDays;
  const broken = deployState !== 'active';

  if (stale || broken) {
    if (openIssue) return { action: 'none', reason: `reminder #${openIssue.number} is already open` };
    const title = broken
      ? `${ISSUE_MARKER} The daily build workflow is not active (${deployState})`
      : `${ISSUE_MARKER} main has gone ${dayCount(days)} without a commit`;
    const body = [
      `${OWNER_MENTION} the daily build (${DEPLOY_WORKFLOW}) needs attention.`,
      '',
      `- Last commit on the default branch: ${lastCommitAt.toISOString().slice(0, 10)} (${dayCount(days)} ago).`,
      `- ${DEPLOY_WORKFLOW} state: \`${deployState}\`.`,
      `- GitHub disables scheduled workflows in a public repo after ${INACTIVITY_LIMIT_DAYS} days without activity: ` +
        `estimated date ${deadline}.`,
      '',
      'To fix:',
      broken
        ? `- Re-enable it: Actions → Build and deploy → Enable workflow, or \`gh workflow enable ${DEPLOY_WORKFLOW}\`. ` +
          'Then merge a real PR so the 60-day window starts again.'
        : '- Merge any real PR into main (a branch and a PR, as usual). That resets the 60-day window.',
      '',
      'This issue closes itself on the next watchdog run once the build is active and the last commit is recent. ' +
        'See docs/plan.md, Task 4.2b.',
    ].join('\n');
    return { action: 'open', title, body };
  }

  if (openIssue) {
    return {
      action: 'close',
      issue: openIssue.number,
      comment:
        `Resolved: the last commit is ${dayCount(days)} old (under ${thresholdDays}) and ${DEPLOY_WORKFLOW} is active. ` +
        'Closed by the daily build watchdog.',
    };
  }
  return { action: 'none', reason: `all good: last commit ${dayCount(days)} ago, ${DEPLOY_WORKFLOW} is active` };
}

export class IssuesDisabledError extends Error {
  constructor(repo: string) {
    super(
      `Issues are disabled on ${repo}, so the daily build watchdog can't open its reminder. ` +
        'Enable them (Settings → General → Features → Issues), or change the watchdog.',
    );
    this.name = 'IssuesDisabledError';
  }
}

export class GitHubRequestError extends Error {
  constructor(method: string, endpoint: string, status: number) {
    super(`GitHub API ${method} ${endpoint} failed with HTTP ${status}`);
    this.name = 'GitHubRequestError';
  }
}

/** "true" or "1" (any case) → true; anything else, including empty, → false. */
export function parseDryRun(value: string | undefined): boolean {
  return /^(true|1)$/i.test((value ?? '').trim());
}

/** A non-negative whole number of days; empty → DEFAULT_THRESHOLD_DAYS. Throws on anything else. */
export function parseThresholdDays(value: string | undefined): number {
  const text = (value ?? '').trim();
  if (text === '') return DEFAULT_THRESHOLD_DAYS;
  if (!/^\d+$/.test(text)) throw new Error(`THRESHOLD_DAYS must be a whole number of days, got "${text}"`);
  return Number(text);
}

export interface WatchOptions {
  /** owner/name */
  repo: string;
  token: string;
  thresholdDays: number;
  dryRun: boolean;
  now: Date;
  fetch: typeof fetch;
  log: (line: string) => void;
  apiUrl?: string;
}

export interface WatchResult {
  decision: Decision;
  days: number;
  deadline: string;
  deployState: string;
  dryRun: boolean;
}

export async function runWatch(options: WatchOptions): Promise<WatchResult> {
  const { repo, token, thresholdDays, dryRun, now, log } = options;
  const apiUrl = options.apiUrl ?? API_URL;

  async function api<T>(method: string, endpoint: string, body?: unknown): Promise<T> {
    const response = await options.fetch(`${apiUrl}/${endpoint}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'daily-build-watch',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new GitHubRequestError(method, endpoint, response.status);
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
  }

  const info = await api<{ has_issues: boolean; default_branch: string }>('GET', `repos/${repo}`);
  if (!info.has_issues) throw new IssuesDisabledError(repo);

  const commit = await api<{ commit: { committer: { date: string } } }>(
    'GET',
    `repos/${repo}/commits/${encodeURIComponent(info.default_branch)}`,
  );
  const lastCommitAt = new Date(commit.commit.committer.date);

  const workflow = await api<{ state: string }>('GET', `repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}`);

  const issues = await api<{ number: number; title: string; pull_request?: unknown }[]>(
    'GET',
    `repos/${repo}/issues?state=open&creator=${encodeURIComponent('github-actions[bot]')}&per_page=100`,
  );
  const reminder = issues.find((issue) => !issue.pull_request && issue.title.startsWith(ISSUE_MARKER));
  const openIssue = reminder ? { number: reminder.number, title: reminder.title } : null;

  const days = daysSince(lastCommitAt, now);
  const deadline = inactivityDeadline(lastCommitAt);
  log(
    `Default branch ${info.default_branch}: last commit ${lastCommitAt.toISOString()} (${dayCount(days)} ago; ` +
      `day ${INACTIVITY_LIMIT_DAYS} would be ${deadline}). ${DEPLOY_WORKFLOW}: ${workflow.state}. ` +
      `Open reminder: ${openIssue ? `#${openIssue.number}` : 'none'}. Threshold: ${thresholdDays} days.`,
  );

  const decision = decide({ lastCommitAt, now, thresholdDays, deployState: workflow.state, openIssue });
  const prefix = dryRun ? '[dry run] would ' : '';

  if (decision.action === 'open') {
    log(`${prefix}open an issue: ${decision.title}`);
    if (!dryRun) {
      const created = await api<{ number: number; html_url: string }>('POST', `repos/${repo}/issues`, {
        title: decision.title,
        body: decision.body,
      });
      log(`Opened #${created.number}: ${created.html_url}`);
    }
  } else if (decision.action === 'close') {
    log(`${prefix}close reminder #${decision.issue}`);
    if (!dryRun) {
      await api('POST', `repos/${repo}/issues/${decision.issue}/comments`, { body: decision.comment });
      await api('PATCH', `repos/${repo}/issues/${decision.issue}`, { state: 'closed', state_reason: 'completed' });
      log(`Closed #${decision.issue}`);
    }
  } else {
    log(`Nothing to do: ${decision.reason}`);
  }

  return { decision, days, deadline, deployState: workflow.state, dryRun };
}

/** A short Markdown summary for $GITHUB_STEP_SUMMARY. */
export function stepSummary({ decision, days, deadline, deployState, dryRun }: WatchResult): string {
  const outcome =
    decision.action === 'open'
      ? `open an issue: ${decision.title}`
      : decision.action === 'close'
        ? `close reminder #${decision.issue}`
        : `nothing to do (${decision.reason})`;
  return [
    '## Daily build watchdog',
    '',
    `- Last commit: ${dayCount(days)} ago (day ${INACTIVITY_LIMIT_DAYS}: ${deadline})`,
    `- ${DEPLOY_WORKFLOW}: \`${deployState}\``,
    `- ${dryRun ? 'Dry run, would' : 'Action:'} ${outcome}`,
    '',
  ].join('\n');
}
