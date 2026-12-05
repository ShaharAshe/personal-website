// npm run test:doodle-dist (Task 2.35, run by npm run check): the built-site tests again, against dist-doodle/. See
// doodle-dist-tests.ts.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DOODLE_DIR } from '../doodles/doodle-server.ts';
import { doodleDistDecision, doodleDistTestFiles } from './doodle-dist-tests.ts';

const root = path.join(import.meta.dirname, '..', '..');
const decision = doodleDistDecision(fs.existsSync(path.join(root, DOODLE_DIR, 'index.html')), !!process.env.CI);

if (decision.action === 'fail') {
  console.error(decision.message);
  process.exit(1);
}
if (decision.action === 'skip') {
  console.log(decision.message);
  process.exit(0);
}

const files = doodleDistTestFiles(root);
if (files.length === 0) {
  console.error('test:doodle-dist: no test file imports tests/helpers/dist.ts');
  process.exit(1);
}
console.log(`test:doodle-dist: ${files.length} test files against ${DOODLE_DIR}/`);
const result = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test', ...files], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, TEST_DIST: DOODLE_DIR },
});
process.exit(result.status ?? 1);
