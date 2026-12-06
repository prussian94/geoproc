// UI gate: a non-developer signs in and runs all three analyses from the browser. Screens are generated from the
// packages' UI hints (x-geoproc.ui); no per-process UI code exists.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Playwright runs from ui/ (package is ESM, so no __dirname).
const creds = JSON.parse(readFileSync(join(process.cwd(), '..', '.cache', 'test-user.json'), 'utf8')) as {
  username: string;
  password: string;
  uiUrl: string;
};
const SHOTS = join(process.cwd(), 'e2e', 'screenshots');

async function signIn(page: Page) {
  await page.goto(creds.uiUrl);
  await page.getByTestId('sign-in').click();
  // Cognito classic hosted UI renders two forms; only one is visible per viewport.
  await page.locator('input[name="username"]:visible').fill(creds.username);
  await page.locator('input[name="password"]:visible').fill(creds.password);
  await page.locator('input[name="signInSubmitButton"]:visible').click();
  await expect(page.getByTestId('catalog')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.analysis-card')).toHaveCount(3, { timeout: 30_000 });
}

const CASES: { id: string; expectLayer: RegExp; preview: boolean }[] = [
  { id: 'viewshed', expectLayer: /result-preview/, preview: true },
  { id: 'vessel-density', expectLayer: /result-density-fill/, preview: true },
  { id: 'ndvi-anomaly', expectLayer: /result-preview/, preview: false },
];

test('non-developer runs all three analyses from the browser', async ({ page }) => {
  test.setTimeout(45 * 60_000);
  await page.setViewportSize({ width: 1600, height: 960 });
  await signIn(page);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(SHOTS, '0-catalog.png') });

  for (const c of CASES) {
    await page.goto(`${creds.uiUrl}#/`);
    await page.getByTestId(`process-${c.id}`).click();
    const form = page.locator(`[data-testid="process-form"][data-process-id="${c.id}"]`);
    await expect(form).toBeVisible();
    if (c.preview) await expect(page.getByTestId('dataset-preview')).toContainText(/Elevation|Rows/, { timeout: 60_000 });
    await page.waitForTimeout(2500); // tiles + preview overlay
    await page.screenshot({ path: join(SHOTS, `${c.id}-setup.png`) });

    await form.getByTestId('execute').click();
    await expect(page.getByTestId('job')).toHaveAttribute('data-status', 'successful', { timeout: 20 * 60_000 });
    await expect(page.getByTestId('summary')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('map')).toHaveAttribute('data-layers', c.expectLayer, { timeout: 60_000 });
    await page.waitForTimeout(3000);
    await page.screenshot({ path: join(SHOTS, `${c.id}.png`) });
    await expect(page.getByTestId('error')).toHaveCount(0);
  }
});
