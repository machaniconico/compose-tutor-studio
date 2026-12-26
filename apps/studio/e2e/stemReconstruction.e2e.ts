import { expect, test } from '@playwright/test';
import { build } from 'vite';

test('the stereo source WAV samples sum to Master at 16 and 24 bits', async ({ page }) => {
  const result = await build({
    configFile: false,
    logLevel: 'error',
    define: { __CTS_APP_VERSION__: '"test"' },
    build: { write: false, rollupOptions: {
      input: 'e2e/fixtures/stemReconstruction.ts',
      output: { entryFileNames: 'stem-reconstruction.js' },
    } },
  });
  if (!('output' in result)) throw new Error('Missing fixture bundle');
  for (const file of result.output) await page.route(`**/${file.fileName}`, (route) => route.fulfill({
    contentType: 'application/javascript',
    body: file.type === 'chunk' ? file.code : Buffer.from(file.source),
  }));
  await page.route('**/stem-reconstruction.html', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<script type="module" src="/stem-reconstruction.js"></script>',
  }));
  await page.goto('/stem-reconstruction.html');

  for (const bitDepth of [16, 24] as const) {
    for (const soloBus of [false, true]) {
      await test.step(`${bitDepth}-bit, Bus solo ${soloBus ? 'on' : 'off'}`, async () => {
        const result = await page.evaluate(({ bitDepth, soloBus }) => {
          const harness = window as unknown as {
            measureStemSum: (bits: 16 | 24, solo: boolean) => Promise<{
              linearSumExpected: boolean; maxError: number; mixLength: number; stemLengths: number[];
              mixPeaks: number[]; stemPeaks: number[][];
            }>;
          };
          return harness.measureStemSum(bitDepth, soloBus);
        }, { bitDepth, soloBus });
        expect(result.linearSumExpected).toBe(true);
        expect(result.stemLengths).toEqual([result.mixLength, result.mixLength]);
        for (const peak of [...result.mixPeaks, ...result.stemPeaks.flat()]) {
          expect(peak).toBeGreaterThan(2 ** (bitDepth - 1) * 0.001);
          expect(peak).toBeLessThan(2 ** (bitDepth - 1) * 0.2);
        }
        // Two rounded stems and one rounded Master can differ by up to two integer PCM steps.
        expect(result.maxError).toBeLessThanOrEqual(2);
      });
    }
  }
});
