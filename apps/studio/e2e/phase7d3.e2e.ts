import { createEmptyProject, createTrack, type Project } from '@cts/project-model';
import { expect, test, type Page } from '@playwright/test';
import { samplerFixture } from './samplerFixture';
type ControlledAudioClockWindow = Window &
  typeof globalThis & {
    __ctsSetAudioClockSeconds?: (seconds: number) => void;
  };

async function installControlledAudioClock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let controlledSeconds = 0;
    let prototype: object | null = window.AudioContext.prototype;
    let descriptor: PropertyDescriptor | undefined;
    while (prototype !== null && descriptor === undefined) {
      descriptor = Object.getOwnPropertyDescriptor(prototype, 'currentTime');
      if (descriptor === undefined) prototype = Object.getPrototypeOf(prototype);
    }
    if (prototype === null || descriptor?.get === undefined) {
      throw new Error('AudioContext.currentTime getter is unavailable');
    }
    Object.defineProperty(prototype, 'currentTime', {
      ...descriptor,
      get: () => controlledSeconds,
    });
    (window as ControlledAudioClockWindow).__ctsSetAudioClockSeconds = (seconds) => {
      if (!Number.isFinite(seconds) || seconds < controlledSeconds) {
        throw new Error('Controlled audio time must move forward finitely');
      }
      controlledSeconds = seconds;
    };
  });
}

async function setControlledAudioClock(page: Page, seconds: number): Promise<void> {
  await page.evaluate((nextSeconds) => {
    const setClock = (window as ControlledAudioClockWindow).__ctsSetAudioClockSeconds;
    if (!setClock) throw new Error('Controlled audio clock is unavailable');
    setClock(nextSeconds);
  }, seconds);
}

test.use({ viewport: { width: 1024, height: 640 } });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const grid = (page: Page) => page.getByRole('tab', { name: 'ループ演奏', exact: true }).press('Enter');
const menu = (page: Page) => page.getByRole('dialog', { name: '書き出し / 読み込み' });
async function open(page: Page, p?: Project) {
  await installControlledAudioClock(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await button(page, 'あとで').press('Enter');
  if (p) {
    await button(page, '書き出し').press('Enter');
    await menu(page)
      .locator('input[accept*=".json"]')
      .setInputFiles({
        name: 'grid.ctsproj.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(p)),
      });
    await expect(menu(page)).toBeHidden();
  }
  await grid(page);
}
function fixture() {
  const p = createEmptyProject({ lengthBars: 3, bpm: 120, title: '演奏の保存確認' });
  p.liveLoopGrid.scenes = [{ id: 's', name: '導入', launchQuantize: 'bar' }];
  p.liveLoopGrid.cells = [
    {
      id: 'm',
      sceneId: 's',
      trackId: p.tracks[2]!.id,
      loop: true,
      lengthBeats: 4,
      notes: [{ id: 'n', pitch: 64, startBeat: 0, durationBeats: 1, velocity: 96 }],
    },
  ];
  return p;
}
async function clock(page: Page, seconds: number, beat: number) {
  await setControlledAudioClock(page, seconds);
  await expect(page.locator('.loop-tools span')).toHaveText(beat.toFixed(2) + '拍');
}

for (const densityMode of ['simple', 'standard']) {
  test('U1 empty grid, settings and deletion in ' + densityMode, async ({ page }) => {
    await page.addInitScript(
      (mode) => localStorage.setItem('cts.uiPrefs', JSON.stringify({ densityMode: mode })),
      densityMode,
    );
    await open(page, createEmptyProject());
    const b = (name: string) => button(page, name);
    await expect(page.locator('html')).toHaveAttribute('data-density', densityMode);
    await expect(page.locator('.loops')).toContainText('並べましょう');
    await b('シーンを追加').click();
    await b('シーンを追加').press('Enter');
    await page.locator('#loop-0-0').press('F2');
    await b('右へ移動').press('Enter');
    await expect(page.locator('#loop-0-0')).toContainText('シーン 2');
    for (const r of [3, 4]) {
      const pad = page.locator('#loop-' + r + '-0');
      await pad.press('Enter');
      await b('セルに追加').click();
      await expect(pad).toBeFocused();
      for (const q of ['beat', '']) {
        await pad.press('F2');
        await page.getByRole('dialog').getByLabel('再生タイミング').selectOption(q);
        await b('設定を保存').press('Enter');
        await expect(pad).toContainText(q ? '次の拍' : '次の小節');
      }
    }
    await b('Melody、シーン 2 の設定').click();
    await b('セルを削除').press('Enter');
    await expect(page.locator('#loop-3-0')).toBeFocused();
    await page.locator('#loop-0-1').press('F2');
    await b('シーンを削除').press('Enter');
    await expect(page.locator('#loop-0-0')).toBeFocused();
    if (densityMode === 'standard') {
      await b('＋ 追加').click();
      const dialog = page.getByRole('dialog', { name: 'トラックを追加' });
      await dialog.getByRole('radio', { name: /オーディオトラック/ }).check();
      await dialog.getByLabel('名前', { exact: true }).fill('Tone');
      await dialog
        .locator('input[type="file"]')
        .setInputFiles({ name: 'tone.wav', mimeType: 'audio/wav', buffer: samplerFixture() });
      await expect(dialog).toBeHidden();
      await grid(page);
      await page.getByRole('button', { name: /^Tone、.*音を追加/ }).click();
      await page.getByLabel('コピー元').selectOption({ label: 'tone.wav' });
      await b('セルに追加').click();
      await expect(page.getByRole('button', { name: /^Tone、.*から再生/ })).toBeVisible();
    }
  });
}

test('U1 U4 roving focus stays visible through scene 64', async ({ page }) => {
  const p = fixture();
  for (let i = 1; i < 64; i++)
    p.liveLoopGrid.scenes.push({ id: 's' + i, name: '列' + i, launchQuantize: 'beat' });
  await open(page, p);
  await expect(button(page, 'シーンを追加')).toBeDisabled();
  await expect(page.locator('.loop-scroll button[tabindex="0"]')).toHaveCount(1);
  await page.locator('#loop-0-0').press('End');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
  const last = page.locator('#loop-4-63');
  await expect(last).toBeFocused();
  expect(
    await last.evaluate((e) => {
      const scroll = e.closest('.loop-scroll')!;
      const r = e.getBoundingClientRect();
      return (
        scroll.scrollWidth > scroll.clientWidth &&
        r.right <= scroll.getBoundingClientRect().right &&
        r.top >= scroll.querySelector('thead th')!.getBoundingClientRect().bottom &&
        r.bottom <= 640 &&
        e.matches(':focus-visible') &&
        parseFloat(getComputedStyle(e).transitionDuration) <= 0.00001
      );
    }),
  ).toBe(true);
  await last.press('Home');
  await expect(page.locator('#loop-4-0')).toBeFocused();
  await page.keyboard.press('F2');
  await expect(page.getByRole('dialog').getByLabel('コピー元')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#loop-4-0')).toBeFocused();
});

test('U2 scene across meter and tempo changes, override and replacement', async ({ page }) => {
  const p = fixture();
  p.timeSignatureMap.push({ id: 'odd', beat: 4, numerator: 7, denominator: 8 });
  p.lengthBeats = 11;
  for (const track of p.tracks) for (const clip of track.clips) clip.lengthBeats = 11;
  p.tempoMap.push({ id: 'slow', beat: 4, bpm: 60 });
  p.liveLoopGrid.scenes.push({ id: 'b', name: '続き', launchQuantize: 'beat' });
  p.liveLoopGrid.cells.push(
    {
      id: 'k',
      sceneId: 's',
      trackId: p.tracks[3]!.id,
      launchQuantize: 'beat',
      loop: true,
      lengthBeats: 2,
      drumEvents: [{ id: 'd', lane: 'kick', beat: 0, velocity: 80 }],
    },
    { id: 'new', sceneId: 'b', trackId: p.tracks[2]!.id, loop: true, lengthBeats: 2, notes: [] },
  );
  await open(page, p);
  await page.locator('#loop-0-0').click();
  const drums = page.locator('#loop-4-0'),
    melody = page.locator('#loop-3-0');
  await expect(drums).toContainText('再生待ち 1拍');
  await expect(melody).toContainText('再生待ち 4拍');
  await clock(page, 0.45, 0.9);
  await clock(page, 0.6, 1.2);
  await expect(drums).toContainText('再生中');
  await clock(page, 1.95, 3.9);
  await clock(page, 2.1, 4.1);
  await expect(melody).toContainText('再生中');
  await page.locator('#loop-3-1').press('Space');
  await expect(page.locator('#loop-3-1')).toContainText('再生待ち 4.5拍');
  await clock(page, 2.45, 4.45);
  await clock(page, 2.6, 4.6);
  await expect(page.locator('#loop-3-1')).toContainText('再生中');
  await expect(melody).not.toContainText('再生中');
  await expect(drums).toContainText('再生中');
  await button(page, '全停止').click();
  await expect(page.locator('.loops')).toContainText('停止中');
});

test('U3 A3 capture, commit, undo, redo, real save and reopen PCM', async ({ page }) => {
  await open(page, fixture());
  const enter = (name: string) => button(page, name).press('Enter');
  await enter('演奏を記録');
  await page.locator('#loop-0-0').press('Enter');
  await expect(page.locator('#loop-3-0')).toContainText('再生待ち 4拍');
  await clock(page, 1.95, 3.9);
  await clock(page, 3, 6);
  await expect(page.locator('#loop-3-0')).toContainText('再生中');
  await enter('記録を終了');
  await expect(page.locator('.loop-preview')).toContainText('Melody 4〜6拍');
  await expect(button(page, '曲に配置')).toBeDisabled();
  await enter('全停止');
  await enter('曲に配置');
  const clip = page.getByRole('button', { name: /^Melody、クリップ/ });
  await expect(clip).toBeFocused();
  await enter('元に戻す');
  await enter('やり直す');
  await expect(clip).toBeFocused();
  await expect(page.locator('#project-save-status')).toContainText('保存済み');
  async function wav() {
    await enter('書き出し');
    const pending = page.waitForEvent('download');
    await menu(page).getByRole('button', { name: 'WAVエクスポート', exact: true }).click();
    const chunks: Buffer[] = [];
    for await (const chunk of await (await pending).createReadStream()) chunks.push(Buffer.from(chunk));
    await menu(page).getByRole('button', { name: '閉じる', exact: true }).click();
    return Buffer.concat(chunks);
  }
  const audio = await wav();
  expect(audio.toString('ascii', 0, 4)).toBe('RIFF');
  const rate = audio.readUInt32LE(28),
    data = audio.indexOf('data') + 8;
  function peak(at: number) {
    let max = 0;
    for (let i = 0; i < rate / 10; i += 2)
      max = Math.max(max, Math.abs(audio.readInt16LE(data + Math.round(rate * at) + i)));
    return max;
  }
  expect(peak(0.2)).toBeLessThan(5);
  expect(peak(2.2)).toBeGreaterThan(100);
  expect(peak(4)).toBeLessThan(5);
  await page.reload();
  await enter('☰ プロジェクト');
  await page.getByRole('tab', { name: '新規プロジェクト' }).click();
  await page.locator('.template-card--blank').click();
  await expect(page.getByRole('dialog', { name: 'プロジェクト', exact: true })).toBeHidden();
  await enter('☰ プロジェクト');
  await page.getByRole('tab', { name: '保存済み', exact: true }).click();
  await page.locator('.saved-item__main').filter({ hasText: '演奏の保存確認' }).click();
  await grid(page);
  await expect(page.locator('#loop-3-0')).toContainText('次の小節');
  await expect(page.locator('.loops')).toContainText('停止中');
  await expect(page.locator('.loop-preview')).toHaveCount(0);
  expect((await wav()).subarray(data).equals(audio.subarray(data))).toBe(true);
});

test('U4 keyboard recovery from missing source and occupied destination retains the pass', async ({
  page,
}) => {
  const p = fixture();
  const audio = createTrack('録音素材', 'audio');
  p.tracks.splice(4, 0, audio);
  p.audioRouting.outputs.push({ sourceTrackId: audio.id, destination: { type: 'master' } });
  p.tracks[2]!.clips[0]!.notes = [
    { id: 'occupied', pitch: 60, startBeat: 4, durationBeats: 1, velocity: 90 },
  ];
  await open(page, p);
  const empty = page.locator('#loop-5-0');
  await empty.press('Enter');
  await expect(page.getByRole('dialog')).toContainText('音声素材を読み込んでください');
  await page.keyboard.press('Escape');
  await expect(empty).toBeFocused();
  await button(page, '演奏を記録').press('Enter');
  await page.locator('#loop-0-0').press('Enter');
  await expect(page.locator('#loop-3-0')).toContainText('再生待ち');
  await clock(page, 1.95, 3.9);
  await clock(page, 3, 6);
  await button(page, '全停止').press('Enter');
  await button(page, '曲に配置').press('Enter');
  await expect(page.locator('.loops [role=status]')).toContainText('小節目を空けて');
  await expect(button(page, '曲に配置')).toBeFocused();
  await expect(page.locator('.loop-preview')).toContainText('4〜6拍');
  await button(page, '記録を破棄').press('Enter');
  await expect(page.locator('.loop-preview')).toHaveCount(0);
});

test('U4 dense scene explains the playback limit and releases controls', async ({ page }) => {
  const p = fixture();
  Object.assign(p.liveLoopGrid.cells[0]!, {
    notes: Array.from({ length: 257 }, (_, i) => ({
      id: 'hit' + i,
      pitch: 60,
      startBeat: 0,
      durationBeats: 1,
      velocity: 90,
    })),
  });
  await open(page, p);
  await page.locator('#loop-0-0').press('Enter');
  await expect(page.locator('#loop-3-0')).toContainText('再生待ち');
  await setControlledAudioClock(page, 1.95);
  await expect(page.locator('.loops [role=status]')).toContainText('音が多すぎます');
  await expect(button(page, '全停止')).toBeDisabled();
  await page.locator('#loop-3-0').press('F2');
  await button(page, 'セルを削除').press('Enter');
  await expect(page.locator('#loop-3-0')).toBeFocused();
});
