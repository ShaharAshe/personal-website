// Experience (Task 2.6) in a real browser: the nav link scrolls to it, the full-resume link is reachable by
// keyboard with a focus ring, and the layout at 375px and 1280px in both themes. What the built HTML contains
// is checked by tests/experience.test.ts (npm test).

import { type Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { DOODLE_PORT } from '../../scripts/doodles/doodle-server.ts';
import { THEMES } from '../../src/lib/theme.ts';
import { expectFocusRing, expectTheme } from './helpers.ts';

const experience = (page: Page) => page.locator('#experience');
const fullResume = (page: Page) => experience(page).getByRole('link', { name: /^View full resume/ });

test('the nav "Experience" link brings the section into view', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Experience' }).click();
  await expect(page).toHaveURL(/#experience$/);
  await expect(experience(page).getByRole('heading', { level: 2, name: 'Experience' })).toBeInViewport();
});

// On a doodle day (Task F.4) the doodle's link is the Hero's last stop, after the email icon. Both builds: dist/ has a
// doodle only on a doodle day, dist-doodle/ always has one (Task 2.35), so this holds on any date.
for (const build of [
  { name: 'dist', baseURL: undefined },
  { name: 'dist-doodle', baseURL: `http://127.0.0.1:${DOODLE_PORT}` },
]) {
  test.describe(build.name, () => {
    if (build.baseURL) test.use({ baseURL: build.baseURL });

    test('keyboard: after the Hero email icon and the doodle if any, Tab reaches the full-resume link with a focus ring', async ({
      page,
    }) => {
      await page.goto('/');
      const email = page.locator('[data-hero]').getByRole('link', { name: 'Email', exact: true });
      // Focus by keyboard (Shift+Tab, Tab), so :focus-visible applies.
      await email.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(email).toBeFocused();

      const doodle = page.locator('[data-doodle-link]');
      if (build.name === 'dist-doodle') await expect(doodle).toHaveCount(1);
      if ((await doodle.count()) > 0) {
        await page.keyboard.press('Tab');
        await expect(doodle).toBeFocused();
      }

      await page.keyboard.press('Tab');
      await expect(fullResume(page)).toHaveAttribute('href', '/resume');
      await expectFocusRing(fullResume(page));
    });
  });
}

for (const width of [375, 1280]) {
  for (const theme of THEMES) {
    test.describe(`Experience at ${width}px, ${theme}`, () => {
      test.use({ viewport: { width, height: 800 }, colorScheme: theme });

      test('no horizontal scroll; the section and the link fit the viewport width', async ({ page }) => {
        await page.goto('/');
        await expectTheme(page, theme);

        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

        for (const locator of [experience(page), fullResume(page)]) {
          const box = await locator.boundingBox();
          expect(box).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        }
      });
    });
  }
}
