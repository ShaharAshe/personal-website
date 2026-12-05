// Tests for npm run test:doodle-dist (Task 2.35, scripts/checks/doodle-dist-tests.ts): which test files rerun against
// dist-doodle/, and when the pass runs, skips or fails.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doodleDistDecision, doodleDistTestFiles } from '../scripts/checks/doodle-dist-tests.ts';

const ROOT = path.join(import.meta.dirname, '..');

test('doodleDistTestFiles lists only the test files that import tests/helpers/dist.ts, sorted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doodle-dist-tests-'));
  fs.mkdirSync(path.join(root, 'tests'));
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, 'tests', file), text);
  write('b.test.ts', "import { DIST } from './helpers/dist.ts';");
  write('a.test.ts', 'import { DIST, distSkip } from "./helpers/dist.ts";');
  write('c.test.ts', "import { other } from './helpers/page-js.ts';");
  write('helper.ts', "import { DIST } from './helpers/dist.ts';");
  assert.deepEqual(doodleDistTestFiles(root), [path.join('tests', 'a.test.ts'), path.join('tests', 'b.test.ts')]);
});

test('the real pass covers the homepage tests and leaves out the ones that read both builds themselves', () => {
  const files = doodleDistTestFiles(ROOT).map((file) => path.basename(file));
  for (const file of ['hero.test.ts', 'homepage.test.ts', 'csp.test.ts', 'base-layout.test.ts']) {
    assert.ok(files.includes(file), file);
  }
  for (const file of ['doodles-dist.test.ts', 'doodle-dist-tests.test.ts']) {
    assert.ok(!files.includes(file), file);
  }
});

test('doodleDistDecision: runs with dist-doodle/, fails without it in CI, skips without it locally', () => {
  assert.deepEqual(doodleDistDecision(true, true), { action: 'run' });
  assert.deepEqual(doodleDistDecision(true, false), { action: 'run' });
  const ci = doodleDistDecision(false, true);
  assert.equal(ci.action, 'fail');
  const local = doodleDistDecision(false, false);
  assert.equal(local.action, 'skip');
  for (const decision of [ci, local]) {
    assert.match('message' in decision ? decision.message : '', /npm run doodle:build first/);
  }
});
