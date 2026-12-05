// Tests for the test helpers of Task 2.35: withoutDoodle() (tests/helpers/doodle.ts) removes the doodle and nothing
// else, and tests/helpers/dist.ts picks the build. It reads dist-doodle/ itself, whichever pass runs it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DOODLE_DIR } from '../scripts/doodles/doodle-server.ts';
import { missingBuildSkip, testDistName } from './helpers/dist.ts';
import { withoutDoodle } from './helpers/doodle.ts';

const ROOT = path.join(import.meta.dirname, '..');

/** A build folder with two scripts: the doodle's loader and another component's. */
function fakeDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doodle-strip-'));
  fs.mkdirSync(path.join(dir, '_astro'));
  fs.writeFileSync(path.join(dir, '_astro', 'Doodle.astro_x.js'), 'document.querySelector("[data-doodle]");');
  fs.writeFileSync(path.join(dir, '_astro', 'Other.astro_y.js'), 'document.querySelector("[data-other]");');
  return dir;
}

const KEPT = [
  '<style>main{color:var(--text)}</style>',
  '<section data-hero><ul aria-label="Profiles"><li><a href="https://example.com">x</a></li></ul>',
  '<script type="module" src="/_astro/Other.astro_y.js"></script>',
];
const DOODLE = [
  '<div data-doodle="pi-day" class="relative"><a data-doodle-link><svg><circle r="2"/></svg></a>',
  '<div data-doodle-bubble hidden><div class="doodle-bubble"><p id="doodle-bubble-text">Hi</p></div></div></div>',
  '<style>[data-doodle] { margin-left: auto; } .doodle-bubble::before { background: var(--surface); }</style>',
  '<script type="module" src="/_astro/Doodle.astro_x.js"></script>',
];

test('withoutDoodle returns a page without a doodle unchanged', () => {
  const page = KEPT.join('\n') + '</section>';
  assert.equal(withoutDoodle(page, fakeDist()), page);
});

test("withoutDoodle removes the doodle's div (nested divs included), its style and its script, and nothing else", () => {
  const page = [KEPT[0], KEPT[1], ...DOODLE, KEPT[2], '</section><p>after</p>'].join('\n');
  const out = withoutDoodle(page, fakeDist());
  assert.equal(out, [KEPT[0], KEPT[1], '', '', '', KEPT[2], '</section><p>after</p>'].join('\n'));
});

test('withoutDoodle fails on a doodle div that never closes, rather than guessing', () => {
  assert.throws(() => withoutDoodle('<div data-doodle="x"><div></div>', fakeDist()), /never closed/);
});

const doodleHome = path.join(ROOT, DOODLE_DIR, 'index.html');

test(
  'on the real dist-doodle/ homepage nothing of the doodle is left, and the rest of the page is',
  { skip: fs.existsSync(doodleHome) ? false : `no ${DOODLE_DIR}/: run npm run doodle:build first` },
  () => {
    const html = fs.readFileSync(doodleHome, 'utf8');
    assert.match(html, /data-doodle="/);
    const out = withoutDoodle(html, path.join(ROOT, DOODLE_DIR));
    assert.doesNotMatch(out, /data-doodle|doodle-bubble/);
    const scripts = (page: string) => [...page.matchAll(/<script\b/g)].length;
    assert.equal(scripts(out), scripts(html) - 1, 'only the doodle loader goes');
    for (const marker of ['<h1', 'data-hero', 'aria-label="Profiles"', 'id="contact"', '</main>', '<footer']) {
      assert.ok(out.includes(marker), marker);
    }
  },
);

test('testDistName: dist/ by default, dist-doodle/ on request, anything else is an error', () => {
  assert.equal(testDistName(undefined), 'dist');
  assert.equal(testDistName(''), 'dist');
  assert.equal(testDistName('dist'), 'dist');
  assert.equal(testDistName(DOODLE_DIR), DOODLE_DIR);
  assert.throws(() => testDistName('../elsewhere'), /TEST_DIST must be/);
});

test('missingBuildSkip names the command that builds the missing folder', () => {
  assert.equal(missingBuildSkip('dist', true), false);
  assert.match(missingBuildSkip('dist', false) || '', /npm run build first/);
  assert.match(missingBuildSkip(DOODLE_DIR, false) || '', /npm run doodle:build first/);
});
