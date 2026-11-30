import { expect, test } from '@playwright/test';

test('export menu shows checklist and records/clears local export history', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  await page
    .getByRole('dialog', { name: 'ようこそ' })
    .getByRole('button', { name: 'あとで', exact: true })
    .click();

  await page.getByRole('button', { name: '書き出し', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '書き出し / 読み込み' });
  await expect(dialog).toBeVisible();

  // Expand pre-export checklist and verify all 6 items render
  const checklist = dialog.getByRole('region', { name: '書き出し前チェック' });
  await expect(checklist).toBeVisible();
  await checklist.locator('summary').click();
  await expect(checklist.locator('.export-checklist__item')).toHaveCount(6);

  // History starts empty
  const history = dialog.getByRole('region', { name: '最近の書き出し履歴' });
  await expect(history).toContainText('まだ書き出し履歴はありません');

  // Export MIDI and verify history entry appears
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'MIDIエクスポート', exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.mid$/);

  await expect(history.locator('.export-history__item')).toHaveCount(1);
  await expect(history).toContainText('[MIDI]');

  // Clear history
  await history.getByRole('button', { name: '履歴を消す', exact: true }).click();
  await expect(history).toContainText('まだ書き出し履歴はありません');

  expect(pageErrors).toEqual([]);
});
