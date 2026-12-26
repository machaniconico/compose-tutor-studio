import { readFile } from 'node:fs/promises';
import type { Project } from '@cts/project-model';
import { expect, type Page } from '@playwright/test';

const SAMPLE_RATE = 48_000;

function createMonoFixture(seconds: number): Buffer {
  const frames = SAMPLE_RATE * seconds;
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
    const sample = 0.25 * Math.sin((2 * Math.PI * 220 * frame) / SAMPLE_RATE);
    bytes.writeInt16LE(Math.round(sample * 0x7fff), 44 + frame * 2);
  }
  return bytes;
}

export async function dismissWelcome(page: Page): Promise<void> {
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'あとで', exact: true }).click();
  }
}

export async function installSyntheticRecordingInput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type SyntheticInputState = Readonly<{
      context: AudioContext;
      oscillator: OscillatorNode;
      gain: GainNode;
      stream: MediaStream;
    }>;

    let state: SyntheticInputState | null = null;
    const mediaDevices = navigator.mediaDevices;
    Object.defineProperty(mediaDevices, 'enumerateDevices', {
      configurable: true,
      value: async () => [],
    });
    Object.defineProperty(mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => {
        if (state?.stream.getAudioTracks().some((track) => track.readyState === 'live')) {
          return state.stream;
        }
        if (state) {
          state.oscillator.stop();
          await state.context.close().catch(() => undefined);
          state = null;
        }
        const context = new AudioContext({ sampleRate: 48_000 });
        const destination = context.createMediaStreamDestination();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.frequency.value = 220;
        gain.gain.value = 0.2;
        oscillator.connect(gain);
        gain.connect(destination);
        oscillator.start();
        state = { context, oscillator, gain, stream: destination.stream };
        await context.resume();
        return destination.stream;
      },
    });
  });
}

export async function saveProject(page: Page): Promise<void> {
  const save = page.locator('.transport-bar__save-button');
  if (await save.isEnabled()) await save.click();
  await expect(page.locator('#project-save-status')).toContainText('保存済み');
}

export async function exportProject(
  page: Page,
  outputPath: string,
): Promise<Project> {
  await page.getByRole('button', { name: '書き出し', exact: true }).click();
  const dialog = page.getByRole('dialog', {
    name: '書き出し / 読み込み',
    exact: true,
  });
  const downloadPromise = page.waitForEvent('download');
  await dialog
    .getByRole('button', { name: 'プロジェクト書き出し', exact: true })
    .click();
  const download = await downloadPromise;
  await download.saveAs(outputPath);
  const project = JSON.parse(await readFile(outputPath, 'utf8')) as Project;
  await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
  return project;
}

export async function createAndArmPunchTarget(page: Page, seconds = 2): Promise<void> {
  await page.getByRole('button', { name: '＋ 追加', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: 'トラックを追加' });
  await addDialog.getByRole('radio', { name: /オーディオトラック/ }).check();
  await addDialog.getByLabel('名前', { exact: true }).fill('Punch Vocal');
  await addDialog.locator('input[type="file"]').setInputFiles({
    name: 'punch-vocal.wav',
    mimeType: 'audio/wav',
    buffer: createMonoFixture(seconds),
  });

  await expect(page.getByRole('button', {
    name: 'Punch Vocal トラックを選択',
    exact: true,
  })).toBeVisible({ timeout: 20_000 });
  const arm = page.locator('.track-list').getByRole('button', {
    name: 'Punch Vocal 録音待機',
    exact: true,
  });
  await arm.click();
  await expect(arm).toHaveAttribute('aria-pressed', 'true');
}

