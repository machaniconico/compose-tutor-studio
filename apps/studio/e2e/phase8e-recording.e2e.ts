import { expect, test } from '@playwright/test';
import { createAndArmPunchTarget, dismissWelcome, exportProject, saveProject } from './recordingFixture';

// Use Chromium's generated microphone through the real permission, stream,
// Worklet and audio-clock paths. No device or external audio is required.
test.use({
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

test.beforeEach(async ({ page }) => {
  // Run the shared playback/capture clock at the same rate as the synthetic
  // microphone. Chromium otherwise chooses the host's default device rate.
  await page.addInitScript(() => {
    const Native = window.AudioContext;
    window.AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) {
        super({ sampleRate: 48_000, latencyHint: 'playback', ...options });
      }
    };
  });
  await page.goto('/');
  await dismissWelcome(page);
});

test('Quick Punch keeps playback running, flattens and restores the same clips', async ({ page }, info) => {
  await createAndArmPunchTarget(page, 10);
  await saveProject(page);
  const play = page.getByRole('button', { name: '再生', exact: true });
  await play.click();
  const playback = page.locator('#transport-playback-status');
  await expect(playback).toHaveText('再生中です。');
  await page.getByRole('button', { name: /録音を開く。録音先: Punch Vocal/ }).click();
  const dialog = page.getByRole('dialog', { name: 'マイクをオーディオトラックへ録音' });
  const monitor = dialog.getByLabel('入力モニター');
  await expect(monitor).toHaveValue('off');
  await monitor.selectOption('auto');
  await dialog.getByText('マイクを準備', { exact: true }).press('Enter');
  await dialog.getByText('ここから録る').press('Space');
  await expect(dialog.getByRole('timer')).toContainText('0:01');
  await monitor.selectOption('always');
  await monitor.selectOption('off');
  await dialog.getByText('ここまで録る').click();
  await expect(dialog).toContainText('録音完了。再生を止めると反映');
  await expect(playback).toHaveText('再生中です。');
  await dialog.getByText('再生を止めて反映').click();
  await expect(dialog).toBeHidden();
  await saveProject(page);
  const flatten = page.getByRole('button', { name: '仕上がりをクリップにする' });
  await flatten.press('Enter');
  await expect(page.getByText(/つなぎ目の聞こえ方/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(flatten).toBeFocused();
  await flatten.press('Space');
  await page.keyboard.press('Tab');
  const confirm = page.getByRole('button', { name: 'クリップに変換する' });
  await expect(confirm).toBeFocused();
  await confirm.press('Enter');
  const clips = page.locator('.arranger__clip.is-audio:not(.is-take-folder)');
  await expect(clips).toHaveCount(3);
  await expect(clips.last()).toBeFocused();
  const before = await exportProject(page, info.outputPath('flat.json'));
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  await expect(page.locator('.arranger__clip.is-take-folder')).toHaveCount(1);
  await page.getByRole('button', { name: 'やり直す', exact: true }).click();
  await saveProject(page);
  await page.reload();
  await dismissWelcome(page);
  const restored = await exportProject(page, info.outputPath('restored.json'));
  expect(restored.tracks).toEqual(before.tracks);
  expect(restored.audioAssets).toEqual(before.audioAssets);
  await play.click();
  await expect(playback).toHaveText('再生中です。');
});

test('long mono recording crosses one minute and reloads as adjacent clips', async ({ page }, info) => {
  // Keep a single opening chord. Chromium can repeat a render timestamp
  // during live synth graph changes, which correctly aborts capture.
  const chords = page.getByRole('button', { name: /コードを編集。第/ });
  for (let count = await chords.count(); count > 1; count--) {
    await chords.last().press('Enter');
    await page.getByRole('button', { name: 'このコードを削除', exact: true }).press('Enter');
  }
  await expect(chords).toHaveCount(1);
  const bpm = page.getByLabel('BPM', { exact: true });
  await bpm.fill('20');
  await bpm.press('Enter');
  await page.getByRole('button', { name: /録音を開く/ }).click();
  const dialog = page.getByRole('dialog', { name: 'マイクをオーディオトラックへ録音' });
  await page.setViewportSize({ width: 320, height: 720 });
  const long = dialog.getByText('長めに録る', { exact: false }).first();
  await expect(long).toBeVisible();
  await long.click();
  await expect(dialog.getByRole('checkbox')).toBeChecked();
  await expect(dialog.getByLabel('入力モニター')).toHaveCSS('min-height', '44px');
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByText('マイクを準備', { exact: true }).click();
  await dialog.getByLabel('入力モニター').selectOption('auto');
  await dialog.getByText('録音を始める').click();
  await expect(dialog.getByRole('timer')).toContainText('1:01', { timeout: 85000 });
  await dialog.getByText('録音を終了して保存').click();
  await expect(dialog).toBeHidden({ timeout: 20000 });
  await page.setViewportSize({ width: 1280, height: 800 });
  await saveProject(page);
  await page.reload();
  await dismissWelcome(page);
  const restored = await exportProject(page, info.outputPath('long.json'));
  const clips = restored.tracks.find(t => t.type === 'audio')!.clips;
  expect(clips).toHaveLength(2);
  expect(clips[0]!.startBeat + clips[0]!.lengthBeats).toBeCloseTo(clips[1]!.startBeat, 10);
  expect(restored.audioAssets.every(a => a.availability === 'ready' && a.channelCount === 1)).toBe(true);
  await page.getByRole('button', { name: '再生', exact: true }).click();
  await expect(page.locator('#transport-playback-status')).toHaveText('再生中です。');
});
