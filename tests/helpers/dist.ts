// Which build the built-site tests read (Task 2.35). By default dist/, the build that deploys. With TEST_DIST=dist-doodle
// (npm run test:doodle-dist, part of npm run check) the same tests read the doodle preview build instead, which always
// has a doodle. dist/ has one only on a doodle day, so this is how a test that breaks on a doodle day fails on any day,
// not first in the daily build. Every test file that imports this module runs in both passes
// (scripts/checks/doodle-dist-tests.ts finds them); tests/doodles-dist.test.ts compares the two builds itself and
// doesn't.

import fs from 'node:fs';
import path from 'node:path';
import { DOODLE_DIR } from '../../scripts/doodles/doodle-server.ts';

export const TEST_DIST_ENV = 'TEST_DIST';

export type TestDistName = 'dist' | typeof DOODLE_DIR;

/** The build folder a TEST_DIST value names: dist/ when unset, else only the doodle preview build. */
export function testDistName(value: string | undefined): TestDistName {
  if (!value || value === 'dist') return 'dist';
  if (value === DOODLE_DIR) return DOODLE_DIR;
  throw new Error(`${TEST_DIST_ENV} must be unset, "dist" or "${DOODLE_DIR}", not "${value}"`);
}

/** The skip reason when the build is missing; false when it's there. */
export function missingBuildSkip(name: TestDistName, exists: boolean): string | false {
  if (exists) return false;
  return name === 'dist'
    ? 'no dist/index.html: run npm run build first'
    : `no ${DOODLE_DIR}/index.html: run npm run doodle:build first`;
}

export const DIST_NAME = testDistName(process.env[TEST_DIST_ENV]);
/** The absolute path of the build under test. */
export const DIST = path.join(import.meta.dirname, '..', '..', DIST_NAME);
/** For node:test's { skip }: the build's homepage is missing. */
export const distSkip = missingBuildSkip(DIST_NAME, fs.existsSync(path.join(DIST, 'index.html')));
