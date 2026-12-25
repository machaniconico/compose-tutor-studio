import { expect, test } from '@playwright/test';

const deferredDialogs = [
  {
    chunk: 'AddTrackDialog',
    trigger: '＋ 追加',
    title: 'トラックを追加',
    loading: 'トラック追加画面を読み込んでいます',
    error: 'トラック追加画面を読み込めませんでした',
  },
  {
    chunk: 'TransposeSongDialog',
    trigger: '曲全体を移調',
    title: '曲全体を移調',
    loading: '移調画面を読み込んでいます',
    error: '移調画面を読み込めませんでした',
  },
];

for (const { chunk, trigger, title, loading, error } of deferredDialogs) {
  test(`${chunk} stays modal and dismissible while loading and after failure`, async ({ page }) => {
    let releaseChunk: (() => void) | undefined;
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    await page.route(`**/assets/${chunk}-*.js`, async (route) => {
      await chunkGate;
      await route.abort('failed');
    });

    try {
      await page.goto('/');
      await page.getByRole('dialog', { name: 'ようこそ' })
        .getByRole('button', { name: 'あとで', exact: true }).click();

      const open = page.getByRole('button', { name: trigger, exact: true });
      const background = page.getByRole('button', { name: '再生', exact: true, includeHidden: true });
      const dialog = page.getByRole('dialog', { name: title, exact: true });
      const close = dialog.getByRole('button', { name: '閉じる' });

      await open.click();
      await expect(dialog.getByRole('status')).toContainText(loading);
      await expect(dialog).toHaveAttribute('aria-modal', 'true');
      await expect(close).toBeFocused();
      expect(await background.evaluate((button) => button.closest('[inert]') !== null)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(open).toBeFocused();

      await open.click();
      await expect(dialog.getByRole('status')).toContainText(loading);
      releaseChunk?.();
      await expect(dialog.getByRole('alert')).toContainText(error);
      await expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(await background.evaluate((button) => button.closest('[inert]') !== null)).toBe(true);
      await close.click();
      await expect(dialog).toBeHidden();
      await expect(open).toBeFocused();
      expect(await background.evaluate((button) => button.closest('[inert]') !== null)).toBe(false);
    } finally {
      releaseChunk?.();
    }
  });
}

test('keeps a usable dialog when a deferred feature chunk cannot load', async ({ page }) => {
  const chunkPattern = '**/assets/ProjectMenuContent-*.js';
  let releaseChunk: (() => void) | undefined;
  let requestWasBlocked = false;
  const chunkGate = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });

  await page.route(chunkPattern, async (route) => {
    requestWasBlocked = true;
    await chunkGate;
    await route.abort('failed');
  });

  await page.goto('/');
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'あとで', exact: true }).click();
  }

  await page.getByRole('button', { name: '☰ プロジェクト', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'プロジェクト', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('status')).toContainText(
    'プロジェクトメニューを読み込んでいます',
  );
  expect(requestWasBlocked).toBe(true);

  releaseChunk?.();
  await expect(dialog.getByRole('alert')).toContainText(
    'プロジェクトメニューを読み込めませんでした',
  );
  const reload = dialog.getByRole('button', { name: 'アプリを再読み込み' });
  await expect(reload).toBeVisible();
  await expect(dialog.getByRole('button', { name: '閉じる' })).toBeFocused();

  await page.unroute(chunkPattern);
  await reload.click();
  await page.waitForLoadState('domcontentloaded');
  await page.getByRole('button', { name: '☰ プロジェクト', exact: true }).click();
  await expect(
    page
      .getByRole('dialog', { name: 'プロジェクト', exact: true })
      .getByLabel('プロジェクト名を変更'),
  ).toBeVisible();
});

test('keeps the export dialog non-dismissible and locked during deferred operations', async ({
  page,
}) => {
  await page.goto('/');
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'あとで', exact: true }).click();
  }

  await page.evaluate(() => {
    type WavGate = {
      starts: number;
      release: (() => void) | null;
    };
    const gate: WavGate = { starts: 0, release: null };
    const originalStartRendering = OfflineAudioContext.prototype.startRendering;
    const pageWindow = window as unknown as { __ctsWavGate: WavGate };
    pageWindow.__ctsWavGate = gate;

    OfflineAudioContext.prototype.startRendering = function startRenderingWithGate() {
      gate.starts += 1;
      const context = this;
      return new Promise<AudioBuffer>((resolve, reject) => {
        gate.release = () => {
          gate.release = null;
          void originalStartRendering.call(context).then(resolve, reject);
        };
      });
    };
  });

  const openExport = page.getByRole('button', { name: '書き出し', exact: true });
  await openExport.click();
  let exportDialog = page.getByRole('dialog', {
    name: '書き出し / 読み込み',
    exact: true,
  });
  await exportDialog.getByRole('button', { name: 'WAVエクスポート' }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __ctsWavGate: { starts: number } }).__ctsWavGate
            .starts,
      ),
    )
    .toBe(1);
  await expect(exportDialog.getByRole('button', { name: '書き出し中…' })).toBeDisabled();

  const pendingClose = exportDialog.getByRole('button', { name: '閉じる' });
  await expect(pendingClose).toBeDisabled();
  await expect(exportDialog).toHaveAttribute('aria-busy', 'true');
  await page.keyboard.press('Escape');
  await page.locator('.dialog-backdrop').evaluate((backdrop: HTMLElement) => {
    backdrop.click();
  });
  await pendingClose.evaluate((button: HTMLButtonElement) => button.click());
  await expect(exportDialog).toBeVisible();

  const pendingWav = exportDialog.getByRole('button', { name: '書き出し中…' });
  await expect(pendingWav).toBeDisabled();
  await expect(exportDialog.getByRole('button', { name: 'MIDIエクスポート' })).toBeDisabled();

  // A programmatic click bypasses Playwright's enabled-state guard, but the
  // native disabled control must still suppress the second React handler.
  await pendingWav.evaluate((button: HTMLButtonElement) => button.click());
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __ctsWavGate: { starts: number } }).__ctsWavGate
            .starts,
      ),
    )
    .toBe(1);

  await page.evaluate(() => {
    (window as unknown as { __ctsWavGate: { release: (() => void) | null } })
      .__ctsWavGate.release?.();
  });
  await expect(exportDialog.getByRole('button', { name: 'WAVエクスポート' })).toBeEnabled();
  await expect(pendingClose).toBeEnabled();
  await expect(exportDialog).not.toHaveAttribute('aria-busy', 'true');

  await pendingClose.click();
  await expect(exportDialog).toBeHidden();
  await openExport.click();
  exportDialog = page.getByRole('dialog', {
    name: '書き出し / 読み込み',
    exact: true,
  });

  await exportDialog.getByRole('button', { name: '選択トラックをWAV' }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __ctsWavGate: { starts: number } }).__ctsWavGate
            .starts,
      ),
    )
    .toBe(2);
  await expect(
    exportDialog.getByRole('button', { name: '選択トラックを書き出し中…' }),
  ).toBeDisabled();
  await expect(exportDialog.getByRole('button', { name: 'WAVエクスポート' })).toBeDisabled();

  const pendingTrackClose = exportDialog.getByRole('button', { name: '閉じる' });
  await expect(pendingTrackClose).toBeDisabled();
  await expect(exportDialog).toHaveAttribute('aria-busy', 'true');
  await page.keyboard.press('Escape');
  await page.locator('.dialog-backdrop').evaluate((backdrop: HTMLElement) => {
    backdrop.click();
  });
  await pendingTrackClose.evaluate((button: HTMLButtonElement) => button.click());
  await expect(exportDialog).toBeVisible();

  const pendingTrackWav = exportDialog.getByRole('button', {
    name: '選択トラックを書き出し中…',
  });
  await expect(pendingTrackWav).toBeDisabled();
  const lockedMixWav = exportDialog.getByRole('button', { name: 'WAVエクスポート' });
  await expect(lockedMixWav).toBeDisabled();

  await lockedMixWav.evaluate((button: HTMLButtonElement) => button.click());
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __ctsWavGate: { starts: number } }).__ctsWavGate
            .starts,
      ),
    )
    .toBe(2);

  await page.evaluate(() => {
    (window as unknown as { __ctsWavGate: { release: (() => void) | null } })
      .__ctsWavGate.release?.();
  });
  await expect(
    exportDialog.getByRole('button', { name: '選択トラックをWAV' }),
  ).toBeEnabled();
  await expect(pendingTrackClose).toBeEnabled();
  await expect(exportDialog).not.toHaveAttribute('aria-busy', 'true');
});
