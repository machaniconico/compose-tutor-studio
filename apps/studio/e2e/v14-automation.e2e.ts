import { expect, test } from '@playwright/test';
import { createEmptyProject } from '@cts/project-model';
import { build } from 'vite';

test('keyboard opens the second insert, Master pan and the focused tempo editor', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 960 });
  await page.goto('/');
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) await welcome.getByText('あとで', { exact: true }).click();
  const project = createEmptyProject();
  project.tracks[0]!.effects = ['first', 'second'].map(id => ({ id, type: 'filter', enabled: true, params: {} }));
  await page.getByRole('button', { name: '書き出し', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '書き出し / 読み込み' });
  await dialog.locator('input[type=file][accept*=".json"]').setInputFiles({
    name: 'rack.ctsproj.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(project)),
  });
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: /フィルター 2 明るさ レーンを開く/ }).press('Enter');
  const picker = page.getByLabel('センド・エフェクト', { exact: true });
  await expect(picker.locator('option:checked')).toHaveText('フィルター 2 / 明るさ');
  await page.getByRole('button', { name: '再生位置に点を追加' }).press('Enter');
  await expect(page.locator('[data-automation-point-id]')).toHaveCount(1);
  await picker.selectOption({ label: 'フィルター 1 / 明るさ' });
  await expect(page.locator('[data-automation-point-id]')).toHaveCount(0);
  await page.getByRole('button', { name: 'マスター出力の左右バランス レーンを開く' }).press('Enter');
  await page.getByRole('button', { name: 'テンポ（曲の速さ）' }).press('Enter');
  await expect(page.getByLabel('Read設定')).toHaveCount(0);
  const suspend = page.getByRole('group', { name: '再生中だけ変化を止める' });
  await expect(suspend.getByRole('button')).toHaveCount(5);
  await suspend.getByRole('button', { name: 'エフェクト' }).press('Enter');
  await expect(suspend).toContainText('一時停止中');
  await page.getByRole('button', { name: 'テンポマップを開く' }).press('Enter');
  await expect(page.locator('#editor-tab-tempoMap')).toBeFocused();
  const panel = page.locator('#editor-tabpanel-tempoMap');
  await panel.locator('[data-tempo-map-kind="tempo"][data-tempo-map-anchor="true"]').click();
  await panel.getByLabel('テンポ（BPM）', { exact: true }).fill('98');
  await panel.getByRole('button', { name: '変更を反映', exact: true }).click();
  await expect(page.getByLabel('BPM', { exact: true })).toHaveValue('98');
});

for (const rate of [44100, 48000]) test('live lookahead and range WAV PCM at ' + rate, async ({ page }) => {
  // Bundle a browser-only harness without exporting test hooks from production.
  const result = await build({
    configFile: false, logLevel: 'error', define: { __CTS_APP_VERSION__: '"test"' },
    build: { write: false, rollupOptions: { input: 'e2e/fixtures/v14Audio.ts', output: { entryFileNames: 'measure.js' } } },
  });
  if (!('output' in result)) throw new Error('Missing fixture bundle');
  for (const file of result.output) await page.route('**/' + file.fileName, route => route.fulfill({
    contentType: 'application/javascript', body: file.type === 'chunk' ? file.code : Buffer.from(file.source),
  }));
  await page.route('**/meter.html', route => route.fulfill({ contentType: 'text/html', body: '<button>Start</button><script type="module" src="/measure.js"></script>' }));
  await page.goto('/meter.html');
  await page.getByText('Start').click();
  const r = await page.evaluate(rate => (window as unknown as {
    measure: (rate: number) => Promise<{
      failed: boolean; rolledBack: boolean; rejectedStart: boolean; phase: number; count: number; energy: number[]; commandError: number; max: number; rangeError: number;
    }>;
  }).measure(rate), rate);
  await test.info().attach('PCM parity', { body: JSON.stringify(r), contentType: 'application/json' });
  expect(r).toMatchObject({ failed: true, rolledBack: true, rejectedStart: true, phase: 0 });
  expect(r.count).toBeGreaterThan(5);
  expect(r.commandError).toBeLessThan(1e-6);
  expect(r.energy[0]).toBeGreaterThan(r.energy[1]!);
  expect(r.energy[3]).toBeGreaterThan(r.energy[2]!);
  expect(r.max).toBeLessThanOrEqual(1e-5);
  expect(r.rangeError).toBeLessThanOrEqual(1e-5);
});
