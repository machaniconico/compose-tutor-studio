import { expect, test, type Page } from '@playwright/test';

const SAMPLE_RATE = 48_000;

async function dismissWelcome(page: Page): Promise<void> {
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'あとで', exact: true }).click();
  }
}

function createMonoFixture(): Buffer {
  const frames = SAMPLE_RATE / 2;
  const dataBytes = frames * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(SAMPLE_RATE, 24);
  bytes.writeUInt32LE(SAMPLE_RATE * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    const sample = 0.35 * Math.sin((2 * Math.PI * 440 * frame) / SAMPLE_RATE);
    bytes.writeInt16LE(Math.round(sample * 0x7fff), 44 + frame * 2);
  }
  return bytes;
}

async function indexedAudioAssetCount(page: Page): Promise<number> {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('compose-tutor-studio-audio-assets-v1', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('assets', 'readonly');
      const count = transaction.objectStore('assets').count();
      count.onerror = () => reject(count.error);
      count.onsuccess = () => resolve(count.result);
      transaction.oncomplete = () => database.close();
    };
  }));
}

async function installSyntheticRecordingInput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type RecordingTestWindow = Window & typeof globalThis & {
      __ctsRecordingConstraints?: MediaStreamConstraints;
    };
    let stream: MediaStream | null = null;
    const mediaDevices = navigator.mediaDevices;
    const input = (deviceId: string, label: string): MediaDeviceInfo => ({
      kind: 'audioinput',
      deviceId,
      label,
      groupId: '',
      toJSON: () => ({ kind: 'audioinput', deviceId, label, groupId: '' }),
    });
    Object.defineProperty(mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: async () => [
        input('built-in-microphone', 'Built-in Microphone'),
        input('usb-vocal-microphone', 'USB Vocal Microphone'),
      ],
    });
    Object.defineProperty(mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async (constraints: MediaStreamConstraints) => {
        (window as RecordingTestWindow).__ctsRecordingConstraints = constraints;
        if (stream) return stream;
        const context = new AudioContext({ sampleRate: 48_000 });
        const destination = context.createMediaStreamDestination();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.frequency.value = 220;
        gain.gain.value = 0.25;
        oscillator.connect(gain);
        gain.connect(destination);
        oscillator.start();
        await context.resume();
        stream = destination.stream;
        return stream;
      },
    });
  });
}

test('imports, edits, deduplicates and reloads a browser-persisted Audio Track', async ({ page }) => {
  const pageErrors: string[] = [];
  const fixture = createMonoFixture();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto('/');
  await dismissWelcome(page);

  await page.getByRole('button', { name: '＋ 追加', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'トラックを追加' });
  await dialog.getByRole('radio', { name: /オーディオトラック/ }).check();
  await dialog.getByLabel('名前', { exact: true }).fill('Reference Audio');
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'reference tone.wav',
    mimeType: 'audio/wav',
    buffer: fixture,
  });

  const trackButton = page.getByRole('button', {
    name: 'Reference Audio トラックを選択',
    exact: true,
  });
  await expect(trackButton).toBeVisible({ timeout: 20_000 });
  await expect(trackButton).toBeFocused();
  await expect(page.getByRole('tab', { name: 'アレンジ', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const editor = page.getByRole('region', { name: '選択オーディオクリップの編集' });
  await expect(editor).toContainText('reference tone.wav');
  await expect(editor).toContainText('音声素材を確認済み');

  const move = editor.getByLabel('配置開始（小節・0から）', { exact: true });
  await move.fill('1');
  await move.press('Enter');
  await expect(move).toHaveValue('1');

  const rightTrim = editor.getByLabel('右端トリム（小節）', { exact: true });
  await rightTrim.fill('1.2');
  await rightTrim.press('Enter');
  await expect(rightTrim).toHaveValue('1.2');

  const gain = editor.getByLabel('クリップゲイン（dB）', { exact: true });
  await gain.fill('-6');
  await gain.press('Enter');
  await expect(gain).toHaveValue('-6');

  const fadeIn = editor.getByLabel('フェードイン（ms）', { exact: true });
  await fadeIn.fill('25');
  await fadeIn.press('Enter');
  await expect(fadeIn).toHaveValue('25');

  const loop = editor.getByRole('checkbox', {
    name: '素材範囲をクリップ末尾まで繰り返す',
    exact: true,
  });
  await loop.check();
  await expect(loop).toBeChecked();
  await expect(editor.getByRole('button', { name: 'この位置で分割', exact: true })).toBeDisabled();
  await expect(editor.getByRole('button', { name: '連動コピーは利用不可', exact: true })).toBeDisabled();

  await editor.getByRole('button', { name: '独立コピーを右へ', exact: true }).click();
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(2);
  await expect.poll(() => indexedAudioAssetCount(page)).toBe(1);

  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(1);
  await page.getByRole('button', { name: 'やり直す', exact: true }).click();
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(2);

  // Import the exact same encoded WAV again. This exercises IndexedDB's
  // existing-object transaction path; clip copy alone would not call store().
  await page.getByRole('button', { name: '＋ 追加', exact: true }).click();
  const secondDialog = page.getByRole('dialog', { name: 'トラックを追加' });
  await secondDialog.getByRole('radio', { name: /オーディオトラック/ }).check();
  await secondDialog.getByLabel('名前', { exact: true }).fill('Reference Duplicate');
  await secondDialog.locator('input[type="file"]').setInputFiles({
    name: 'reference tone.wav',
    mimeType: 'audio/wav',
    buffer: fixture,
  });
  await expect(page.getByRole('button', {
    name: 'Reference Duplicate トラックを選択',
    exact: true,
  })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(3);
  await expect.poll(() => indexedAudioAssetCount(page)).toBe(1);

  await page.keyboard.press('Control+S');
  await expect(page.locator('#project-save-status')).toContainText('保存済み');
  await page.reload();
  await dismissWelcome(page);

  await expect(trackButton).toBeVisible();
  await expect(page.getByRole('button', {
    name: 'Reference Duplicate トラックを選択',
    exact: true,
  })).toBeVisible();
  await trackButton.click();
  await page.getByRole('tab', { name: 'アレンジ', exact: true }).click();
  const reloadedEditor = page.getByRole('region', { name: '選択オーディオクリップの編集' });
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(3);
  await expect(reloadedEditor).toContainText('reference tone.wav');
  await expect(reloadedEditor).toContainText('音声素材を確認済み');
  await expect(
    page.locator('.track-inspector__audio-assets').getByText('音声素材を確認済み', { exact: true }),
  ).toBeVisible();
  await expect(reloadedEditor.getByLabel('配置開始（小節・0から）', { exact: true })).toHaveValue('1');
  await expect(reloadedEditor.getByLabel('右端トリム（小節）', { exact: true })).toHaveValue('1.2');
  await expect(reloadedEditor.getByLabel('クリップゲイン（dB）', { exact: true })).toHaveValue('-6');
  await expect(reloadedEditor.getByLabel('フェードイン（ms）', { exact: true })).toHaveValue('25');
  await expect(reloadedEditor.getByRole('checkbox', {
    name: '素材範囲をクリップ末尾まで繰り返す',
    exact: true,
  })).toBeChecked();
  await expect.poll(() => indexedAudioAssetCount(page)).toBe(1);
  expect(pageErrors).toEqual([]);
});

test('selects an exact input and records into one armed Audio Track with one-step Undo', async ({
  page,
}) => {
  test.setTimeout(45_000);
  await installSyntheticRecordingInput(page);
  await page.goto('/');
  await dismissWelcome(page);

  await page.getByRole('button', { name: '＋ 追加', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: 'トラックを追加' });
  await addDialog.getByRole('radio', { name: /オーディオトラック/ }).check();
  await addDialog.getByLabel('名前', { exact: true }).fill('Record Target');
  await addDialog.locator('input[type="file"]').setInputFiles({
    name: 'record-target.wav',
    mimeType: 'audio/wav',
    buffer: createMonoFixture(),
  });

  const trackButton = page.getByRole('button', {
    name: 'Record Target トラックを選択',
    exact: true,
  });
  await expect(trackButton).toBeVisible({ timeout: 20_000 });
  const trackCountBefore = await page.locator('.track-row').count();
  const arm = page.locator('.track-list').getByRole('button', {
    name: 'Record Target 録音待機',
    exact: true,
  });
  await arm.click();
  await expect(arm).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: /録音を開く。録音先: Record Target/ }).click();
  const recordingDialog = page.getByRole('dialog', { name: 'マイクをオーディオトラックへ録音' });
  await expect(recordingDialog).toContainText('既存トラック「Record Target」');
  await expect(recordingDialog.getByLabel('自動補正')).toHaveValue('estimated');
  await expect(recordingDialog).toContainText('実測校正ではありません');
  await recordingDialog.getByLabel('入力デバイス').selectOption('usb-vocal-microphone');
  await recordingDialog.getByRole('button', { name: '実測校正…', exact: true }).click();
  const calibrationDialog = page.getByRole('dialog', { name: '録音レイテンシを実測校正' });
  await expect(calibrationDialog).toContainText('ケーブルを接続');
  await expect(calibrationDialog).toContainText('開放スピーカーとマイクでは実行しない');
  await expect(calibrationDialog).toContainText('Direct Monitor / LoopbackをOFF');
  await expect(calibrationDialog).toContainText('プロジェクトも変更しません');
  await expect(
    calibrationDialog.getByRole('button', { name: '3秒後に実測' }),
  ).toBeFocused();
  await calibrationDialog.getByRole('button', { name: '録音設定へ戻る' }).click();
  await expect(recordingDialog).toBeVisible();
  await expect(
    recordingDialog.getByRole('button', { name: '録音を開始' }),
  ).toBeFocused();
  await recordingDialog.getByRole('button', { name: '録音を開始' }).click();
  await expect(recordingDialog.getByText('録音開始まで3秒', { exact: true })).toBeVisible();
  await expect(recordingDialog.getByRole('status')).toContainText(
    '録音中・伴奏再生中',
    { timeout: 7_000 },
  );
  await expect(page.locator('#transport-playback-status')).toHaveText('再生中です。');
  await page.waitForTimeout(700);
  await recordingDialog.getByRole('button', { name: '録音を終了して保存' }).click();
  await expect(recordingDialog).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('#transport-playback-status')).toHaveText('再生は停止しています。');

  await expect(page.locator('.track-row')).toHaveCount(trackCountBefore);
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(2);
  await expect(arm).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => page.evaluate(() => {
    type RecordingTestWindow = Window & typeof globalThis & {
      __ctsRecordingConstraints?: MediaStreamConstraints;
    };
    const audio = (window as RecordingTestWindow).__ctsRecordingConstraints?.audio;
    if (!audio || typeof audio === 'boolean') return null;
    const requested = audio.deviceId;
    if (!requested || typeof requested === 'string' || Array.isArray(requested)) return null;
    return requested.exact;
  })).toBe('usb-vocal-microphone');

  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  await expect(page.locator('.arranger__clip.is-audio')).toHaveCount(1);
  await expect(trackButton).toBeVisible();
});

test('R3-1 protects shared writes and plays retained audio after orphan cleanup', async ({ page }) => {
  await page.goto('/');
  await dismissWelcome(page);
  const lockName = 'cts.audio-assets.v1.gc';
  await page.evaluate(name => new Promise<void>(resolve => {
    void navigator.locks.request(name, () => new Promise<void>(release => {
      window.addEventListener('release-test-lock', () => release(), { once: true });
      resolve();
    }));
  }), lockName);

  await page.getByRole('button', { name: '＋ 追加', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'トラックを追加' });
  await add.getByRole('radio', { name: /オーディオトラック/ }).check();
  await add.getByLabel('名前', { exact: true }).fill('Retained');
  await add.locator('input[type="file"]').setInputFiles({
    name: 'retained.wav', mimeType: 'audio/wav', buffer: createMonoFixture(),
  });
  await expect.poll(() => page.evaluate(async name =>
    (await navigator.locks.query()).pending?.some(lock => lock.name === name && lock.mode === 'shared'),
  lockName)).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('release-test-lock')));
  await expect(page.getByRole('button', { name: 'Retained トラックを選択' })).toBeVisible();
  await page.keyboard.press('Control+S');
  await expect(page.locator('#project-save-status')).toContainText('保存済み');

  // Model a completed binary write whose metadata was never adopted.
  await page.evaluate(async () => {
    const bytes = new Float32Array([0, 0.25, 0]).buffer;
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const checksumSha256 = Array.from(new Uint8Array(hash), byte =>
      byte.toString(16).padStart(2, '0')).join('');
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('compose-tutor-studio-audio-assets-v1', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction('assets', 'readwrite');
        tx.objectStore('assets').add({ checksumSha256, byteLength: bytes.byteLength, bytes });
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve();
        request.result.close();
      };
    });
  });
  expect(await indexedAudioAssetCount(page)).toBe(2);
  await page.getByRole('button', { name: '☰ プロジェクト', exact: true }).click();
  await page.getByRole('tab', { name: '素材プール' }).click();
  const inspect = page.getByRole('button', { name: '使われていない音声を調べる' });
  const other = await page.context().newPage();
  await other.goto('/');
  await expect(other.getByRole('button', { name: 'Retained トラックを選択' })).toBeVisible();
  await inspect.click();
  await expect(page.getByText(/このアプリがほかのタブやウィンドウでも開かれています/)).toBeVisible();
  expect(await indexedAudioAssetCount(page)).toBe(2);
  await other.close();

  await inspect.click();
  await expect(page.getByText('使われていない音声が 1 件（合計 12 B）見つかりました。')).toBeVisible();
  await page.getByRole('button', { name: 'この 1 件を消す…' }).click();
  const confirm = page.getByRole('dialog', { name: '使われていない音声を消しますか？' });
  await expect(confirm.getByRole('button', { name: 'キャンセル' })).toBeFocused();
  await confirm.getByRole('button', { name: '1 件を消す', exact: true }).click();
  await expect(page.getByText('1 件（合計 12 B）の音声データを消しました。')).toBeVisible();
  expect(await indexedAudioAssetCount(page)).toBe(1);
  await inspect.click();
  await expect(page.getByText('使われていない音声はありませんでした。')).toBeVisible();

  // Discard cached buffers and observe the actual half-second Web Audio source.
  await page.reload();
  await dismissWelcome(page);
  await expect(page.getByRole('button', { name: 'Retained トラックを選択' })).toBeVisible();
  await page.evaluate(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      // Decoding and resampling can round the buffer length by a frame.
      if (!this.buffer || Math.abs(this.buffer.duration - 0.5) > 0.001) return;
      const samples = this.buffer.getChannelData(0);
      let cycles = 0;
      for (let i = 1; i < samples.length; i++) {
        if (samples[i - 1]! <= 0 && samples[i]! > 0) cycles++;
      }
      if (Math.abs(cycles - 220) <= 1 && samples.some(x => x > 0.3)) {
        document.body.dataset.retainedPlayed = 'true';
      }
    };
  });
  await page.getByRole('button', { name: '再生', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-retained-played', 'true');
});
