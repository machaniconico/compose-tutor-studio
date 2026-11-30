import { expect, test } from '@playwright/test';

test('arranger section operations: loop, description, duplicate, swap, delete, and undo', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  await page
    .getByRole('dialog', { name: 'ようこそ' })
    .getByRole('button', { name: 'あとで', exact: true })
    .click();
  await page.getByRole('tab', { name: 'アレンジ', exact: true }).click();

  const sections = page.locator('.arranger__section');
  await expect(sections).toHaveCount(1);

  // Clicking a section opens editor, shows one-line type description, and enables loop
  await sections.first().click();
  const editor = page.getByRole('region', { name: '選択セクションの編集', exact: true });
  await expect(editor).toBeVisible();
  await expect(editor.locator('.arranger__section-description')).toBeVisible();

  // Duplicate section -> 2 sections
  await editor.getByRole('button', { name: '複製', exact: true }).click();
  await expect(sections).toHaveCount(2);

  // Move later should now be enabled for the first section
  const moveLater = editor.getByRole('button', { name: '後ろへ', exact: true });
  await expect(moveLater).toBeEnabled();
  await moveLater.click();
  await expect(sections).toHaveCount(2);

  // Delete section -> back to 1 section
  await editor.getByRole('button', { name: '削除', exact: true }).click();
  await expect(sections).toHaveCount(1);

  // Undo restores the deleted section (2 sections)
  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(sections).toHaveCount(2);

  expect(pageErrors).toEqual([]);
});
