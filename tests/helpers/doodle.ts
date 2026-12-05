// The day's doodle (Task F.4) taken out of a built page, for the tests whose rules are about the rest of the page
// (Task 2.35): the Hero ships no script of its own, no token names in <main>, and so on. The doodle has its own rules
// and tests (tests/doodles-dist.test.ts, tests/e2e/doodle.spec.ts).
//
// Only the doodle's own parts go, found by what Doodle.astro writes, never by the date:
// - its <div data-doodle="…"> and everything inside it;
// - its inline <style> (the one with a [data-doodle selector);
// - its module <script src="/_astro/….js"> (the file's code queries [data-doodle]).
// A page without a doodle comes back unchanged. tests/doodle-strip.test.ts checks that nothing of the doodle is left.

import fs from 'node:fs';
import path from 'node:path';

/** Removes the element that starts at `start` (a <div>) up to its matching </div>, nested divs included. */
function removeDiv(html: string, start: number): string {
  const tags = /<\/?div\b[^>]*>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(0, start) + html.slice(match.index + match[0].length);
  }
  throw new Error('the doodle <div> is never closed');
}

/** The page without the doodle's markup, inline style and script. `dist` is the build the page's scripts are in. */
export function withoutDoodle(html: string, dist: string): string {
  let out = html;
  for (let at = out.search(/<div\b[^>]*\sdata-doodle="/); at >= 0; at = out.search(/<div\b[^>]*\sdata-doodle="/)) {
    out = removeDiv(out, at);
  }
  out = out.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/g, (style, css: string) =>
    css.includes('[data-doodle') ? '' : style,
  );
  return out.replace(/<script\b[^>]*\ssrc="(\/_astro\/[^"]+\.js)"[^>]*>\s*<\/script>/g, (script, src: string) => {
    const file = path.join(dist, src);
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('[data-doodle]') ? '' : script;
  });
}
