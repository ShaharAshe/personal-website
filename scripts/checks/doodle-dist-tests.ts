// npm run test:doodle-dist (Task 2.35): reruns the built-site tests against dist-doodle/, which always has a doodle, so a
// test that breaks on a doodle day fails on any day. The tests in the pass are the ones that pick their build through
// tests/helpers/dist.ts. The CLI is test-doodle-dist.ts; this module is the logic, unit-tested in
// tests/doodle-dist-tests.test.ts.

import fs from 'node:fs';
import path from 'node:path';

/** A test file's import of the build picker (tests/helpers/dist.ts): an import statement, at the start of a line. */
const USES_TEST_DIST = /^import\b[^;]*\bfrom ['"]\.\/helpers\/dist\.ts['"]/m;

/** The test files (relative to `root`, sorted) that read their build through tests/helpers/dist.ts. */
export function doodleDistTestFiles(root: string): string[] {
  const dir = path.join(root, 'tests');
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.test.ts'))
    .filter((file) => USES_TEST_DIST.test(fs.readFileSync(path.join(dir, file), 'utf8')))
    .sort()
    .map((file) => path.join('tests', file));
}

export type DoodleDistDecision = { action: 'run' } | { action: 'skip' | 'fail'; message: string };

/**
 * Whether the pass runs. Without dist-doodle/ it fails in CI (deploy.yml builds it before npm run check) and is skipped
 * locally, like tests/doodles-dist.test.ts.
 */
export function doodleDistDecision(built: boolean, ci: boolean): DoodleDistDecision {
  if (built) return { action: 'run' };
  const message = 'no dist-doodle/index.html: run npm run doodle:build first';
  return ci ? { action: 'fail', message } : { action: 'skip', message: `test:doodle-dist skipped: ${message}` };
}
