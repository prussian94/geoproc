// Phase 5 gate: a non-developer signs in and runs all three case-study processes from the browser.
// Forms come from the generated process descriptions; no per-process UI code exists.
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
}

const CASES: { id: string; expectLayer: RegExp }[] = [
  { id: 'viewshed', expectLayer: /result-preview/ },
  { id: 'vessel-density', expectLayer: /result-density-fill/ },
  { id: 'ndvi-anomaly', expectLayer: /result-preview/ },
];

test('non-developer runs all three case studies from the browser', async ({ page }) => {
  await signIn(page);
  await page.screenshot({ path: join(SHOTS, '0-catalog.png') });

  for (const c of CASES) {
    await page.getByTestId(`process-${c.id}`).click();
    const form = page.locator(`[data-testid="process-form"][data-process-id="${c.id}"]`);
    await expect(form).toBeVisible();
    // Generated form must contain one field per described input, prefilled with defaults.
    const desc = await (await page.request.get(`${await apiUrl(page)}/processes/${c.id}`)).json();
    await expect(form.locator('input')).toHaveCount(Object.keys(desc.inputs).length);

    await form.getByTestId('execute').click();
    await expect(page.getByTestId('job')).toHaveAttribute('data-status', 'successful', { timeout: 15 * 60_000 });
    await expect(page.getByTestId('summary')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('map')).toHaveAttribute('data-layers', c.expectLayer, { timeout: 60_000 });
    await page.waitForTimeout(2500); // let tiles and the overlay paint for the figure
    await page.screenshot({ path: join(SHOTS, `${c.id}.png`) });
    await expect(page.getByTestId('error')).toHaveCount(0);
  }
});

async function apiUrl(page: Page): Promise<string> {
  const cfg = await (await page.request.get(new URL('/config.json', creds.uiUrl).toString())).json();
  return cfg.apiUrl as string;
}
