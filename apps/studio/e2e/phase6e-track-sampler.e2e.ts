import { expect, test } from '@playwright/test';
import { samplerFixture } from './samplerFixture';

test('keyboard sampler assignment, preview, selected stereo WAV and live Freeze', async ({ page }) => {
  await page.addInitScript(() => {
    // The imported Audio Clip also starts at beat zero. Identify sampler
    // voices by their own low-pass node, independently of the clip.
    const samplers = new WeakSet<AudioBufferSourceNode>();
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = new Proxy(connect, {
      apply(target, source, args) {
        if (source instanceof AudioBufferSourceNode && args[0] instanceof BiquadFilterNode) samplers.add(source);
        return Reflect.apply(target, source, args);
      },
    });
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const buffer = this.buffer;
      if (this.context instanceof AudioContext && buffer?.numberOfChannels === 2) {
        const power = (channel: number) => buffer.getChannelData(channel)
          .subarray(0, 20000).reduce((sum, n) => sum + n * n, 0);
        if (power(1) > 0 && power(0) > 4 * power(1)) {
          document.documentElement.dataset[buffer.duration > 2 ? 'frozen' : samplers.has(this) ? 'sample' : 'clip'] = 'yes';
        }
      }
      start.apply(this, args);
    };
  });
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  if (await button('あとで').isVisible()) await button('あとで').click();
  await button('＋ 追加').click();
  const dialog = page.getByRole('dialog', { name: 'トラックを追加' });
  await dialog.getByRole('radio', { name: /オーディオトラック/ }).check();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'stereo.wav', mimeType: 'audio/wav', buffer: samplerFixture(),
  });
  await expect(dialog).toBeHidden();
  await button('Chords トラックを選択').click();
  const select = page.getByRole('combobox', { name: '音声素材', exact: true });
  await select.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await expect(button('適用')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(button('試聴')).toBeFocused();
  // Hold verification open so Chromium has to keep focus across a real render.
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = async (...args) => {
      crypto.subtle.digest = digest;
      await new Promise<void>(resolve => {
        window.addEventListener('resume-digest', () => resolve(), { once: true });
        document.documentElement.dataset.verifying = 'yes';
      });
      return digest(...args);
    };
  });
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-verifying', 'yes');
  await expect(button('試聴')).toHaveAttribute('aria-disabled', 'true');
  await expect(button('試聴')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(select).toBeFocused();
  await expect(page.getByText('音を読み込んでいます…')).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new Event('resume-digest')));
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(button('試聴')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-sample', 'yes');
  await button('元に戻す').press('Enter');
  await expect(select).toHaveValue('');
  await button('やり直す').press('Enter');
  await expect(select).not.toHaveValue('');
  await button('書き出し').click();
  const download = page.waitForEvent('download');
  await button('選択トラックをWAV').click();
  const stream = await (await download).createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const wav = Buffer.concat(chunks);
  expect(wav.readUInt16LE(22)).toBe(2);
  let left = 0, right = 0;
  for (let i = wav.indexOf('data') + 8; i < wav.length - 3; i += 4) {
    left += wav.readInt16LE(i) ** 2;
    right += wav.readInt16LE(i + 2) ** 2;
  }
  expect(right).toBeGreaterThan(100000);
  expect(left).toBeGreaterThan(right * 4);
  await page.getByRole('dialog').getByRole('button', { name: '閉じる', exact: true }).click();
  await page.evaluate(() => { delete document.documentElement.dataset.sample; });
  await button('再生').click();
  await expect(page.locator('html')).toHaveAttribute('data-sample', 'yes');
  await button('一時停止').click();
  await button('先頭へ戻す').click();
  await button('Chords フリーズ').click();
  await expect(button('Chords フリーズ')).toHaveAttribute('aria-pressed', 'true');
  await button('再生').click();
  await expect(page.locator('html')).toHaveAttribute('data-frozen', 'yes');
});
