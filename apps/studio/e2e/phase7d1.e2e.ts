import { expect, test } from '@playwright/test';
import { build } from 'vite';

test('A2 Chromium WAV changes pitch and amplitude reproducibly', async ({ page }) => {
  const result = await build({ configFile: false, logLevel: 'error', define: { __CTS_APP_VERSION__: '"test"' },
    build: { write: false, rollupOptions: { input: 'e2e/fixtures/phase7d1Audio.ts', output: { entryFileNames: 'measure.js' } } } });
  if (!('output' in result)) throw Error('missing audio harness');
  for (const file of result.output) await page.route('**/' + file.fileName, r => r.fulfill({
    contentType: 'application/javascript', body: file.type === 'chunk' ? file.code : Buffer.from(file.source),
  }));
  await page.route('**/meter.html', r => r.fulfill({ contentType: 'text/html', body: '<script type="module" src="/measure.js"></script>' }));
  await page.goto('/meter.html');
  type Stats = { rms: number; crossings: number };
  const { plain, changed, identical } = await page.evaluate(() => (window as unknown as {
    measure: () => Promise<{ plain: Stats; changed: Stats; identical: boolean }>;
  }).measure());
  expect(identical).toBe(true);
  expect(changed.rms).toBeGreaterThan(10);
  expect(changed.rms / plain.rms).toBeCloseTo(0.5, 1);
  expect(changed.crossings / plain.crossings).toBeCloseTo(2, 1);
});

test('U1/U2 keyboard editing at 1024×640', async ({ page }) => {
  page.setDefaultTimeout(10000);
  await page.setViewportSize({ width: 1024, height: 640 });
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('あとで').press('Enter');
  await button('Melody トラックを選択').press('Enter');
  await page.getByRole('tab', { name: 'インスペクター', exact: true }).press('Enter');
  await page.locator('.expression-map > summary').press('Enter');
  await button('基本の奏法で作る').press('Enter');
  await button('奏法を削除').press('Enter');
  await page.getByRole('dialog').getByText('キャンセル').press('Escape');
  await expect(button('奏法を削除')).toBeFocused();
  const grid = page.locator('.pr__grid');
  await grid.press('Enter');
  await grid.press('ArrowRight');
  await grid.press('Enter');
  const notes = page.locator('.pr__note');
  await expect(notes).toHaveCount(2);
  await notes.first().press('Control+a');
  await page.locator('.pr-expression summary').press('Enter');
  const form = page.locator('.pr-expression');
  await form.getByLabel('奏法', { exact: true }).press('End');
  const value = form.getByRole('spinbutton', { name: '明るさ（%）' });
  await value.fill('0');
  await value.press('ArrowUp');
  await expect(value).toHaveValue('1');
  await form.getByText('適用', { exact: true }).press('Enter');
  await expect(page.locator('.pr__note[aria-label*="奏法 強調"]')).toHaveCount(2);
  await button('元に戻す').press('Enter');
  await expect(page.locator('.pr__note[aria-label*="奏法 強調"]')).toHaveCount(0);
  await button('やり直す').press('Enter');
  await expect(page.locator('.pr__note[aria-label*="奏法 強調"]')).toHaveCount(2);
});
