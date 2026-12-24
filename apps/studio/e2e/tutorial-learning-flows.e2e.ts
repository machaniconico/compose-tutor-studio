import { expect, test } from '@playwright/test';

const basicLesson = '音名と半音・全音';
const firstStep = 'ピアノロールに音を置いてみよう';
let pageErrors: string[];

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  await page
    .getByRole('dialog', { name: 'ようこそ' })
    .getByRole('button', { name: 'あとで', exact: true })
    .click();
  await page.getByRole('tab', { name: 'チュートリアル', exact: true }).click();
});

test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

test('guides the learner to stop transport before auditioning a demo', async ({ page }) => {
  await page.getByRole('button', { name: basicLesson, exact: false }).click();
  await page.getByRole('button', { name: 'Melody トラックを選択', exact: true }).click();
  await page.getByRole('group', { name: /^ピアノロール入力位置/ }).press('Enter');
  await expect(page.getByText('半音と全音を確認しよう', { exact: true })).toBeVisible();

  const play = page.getByRole('button', { name: '再生', exact: true });
  const stop = page.getByRole('button', { name: '一時停止', exact: true });
  const rescue = page.getByRole('region', { name: 'ステップのヒントと練習' });
  const preview = rescue.getByRole('button', { name: 'お手本を聴く', exact: true });
  const stopPreview = rescue.getByRole('button', { name: '試聴を止める', exact: true });
  const notice = page.getByRole('status').filter({
    hasText: '再生中は試聴できません。再生を止めてからお試しください。',
  });

  await play.click();
  await expect(stop).toBeVisible();
  await preview.click();
  await expect(notice).toBeVisible();
  await expect(stopPreview).toHaveCount(0);
  await notice.getByRole('button', { name: '閉じる', exact: true }).click();

  await stop.click();
  await expect(play).toBeVisible();
  await preview.click();
  await expect(stopPreview).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(page.locator('.toast[role="alert"]')).toHaveCount(0);
});

test('switches theory levels and folds the explanation in simple mode', async ({ page }) => {
  // At this width the density toggle is visible in the transport bar.
  await page.setViewportSize({ width: 900, height: 800 });
  await page.getByRole('button', { name: /音名と半音・全音/ }).click();

  const stepTitle = page.getByText(firstStep, { exact: true });
  const levels = page.getByRole('group', { name: '解説のくわしさ' });
  const explanation = page.locator('.lesson-runner__why p');
  const standard = 'Cメジャーでは C が第1音で、トニック（I）の根音です。';
  const advanced = 'MIDIでは12半音ごとに同じ音名が現れます。Cの音名が同じでも、どの高さに置くかで旋律の音域が変わります。';
  const fullInstruction = page.getByText(
    'ピアノロールエディタを開き、「C」の音（ド）をクリックして1つノートを置いてください。',
    { exact: true },
  );
  const shortInstruction = page.getByText('ピアノロールの C（ド）の行に音を1つ置きましょう。', { exact: true });

  await expect(fullInstruction).toBeVisible();
  await expect(levels.getByRole('button', { name: '標準', pressed: true })).toBeVisible();
  await expect(explanation).toHaveText(standard);
  await levels.getByRole('button', { name: '入門', exact: true }).click();
  await expect(levels.getByRole('button', { name: '入門', pressed: true })).toBeVisible();
  await expect(explanation).toHaveText('ドは画面では C と書かれています。まずはドの音を1つ見つけましょう。');

  await page.getByRole('button', { name: '表示モード切り替え(いまは標準表示)', exact: true }).click();
  await expect(shortInstruction).toBeVisible();
  await expect(fullInstruction).toBeHidden();
  const details = page.locator('details.lesson-runner__why-details');
  const summary = details.locator('summary');
  await expect(summary).toHaveText('なぜ？');
  await expect(details).toHaveJSProperty('open', false);
  await expect(explanation).toBeHidden();

  await summary.click();
  await expect(details).toHaveJSProperty('open', true);
  await expect(levels.getByRole('button', { name: '入門', pressed: true })).toBeVisible();
  await levels.getByRole('button', { name: '発展', exact: true }).click();
  await expect(levels.getByRole('button', { name: '発展', pressed: true })).toBeVisible();
  await expect(explanation).toHaveText(advanced);
  await expect(explanation).toBeVisible();

  await summary.click();
  await expect(details).toHaveJSProperty('open', false);
  await expect(explanation).toBeHidden();
  await page.getByRole('button', { name: '表示モード切り替え(いまはかんたん表示)', exact: true }).click();
  await expect(details).toHaveCount(0);
  await expect(fullInstruction).toBeVisible();
  await expect(explanation).toBeVisible();
  await expect(explanation).toHaveText(advanced);
  await expect(stepTitle).toBeVisible();
});

test('uses all four rescue levels and completes an independent retry from the review list', async ({ page }) => {
  await page.getByRole('button', { name: /音名と半音・全音/ }).click();
  await page.getByRole('button', { name: 'Melody トラックを選択', exact: true }).click();
  const grid = page.getByRole('group', { name: /^ピアノロール入力位置/ });
  const notes = page.locator('.pr__note');
  await expect(page.getByText(firstStep, { exact: true })).toBeVisible();
  await grid.press('Enter');
  await expect(page.getByText('半音と全音を確認しよう', { exact: true })).toBeVisible();
  await expect(notes).toHaveCount(1);

  const rescue = page.getByRole('region', { name: 'ステップのヒントと練習' });
  await rescue.getByRole('button', { name: 'ヒントを見る (残り 2)', exact: true }).click();
  await expect(rescue.getByText(/間に黒鍵（C#）がある/)).toBeVisible();
  await rescue.getByRole('button', { name: 'ヒントを見る (残り 1)', exact: true }).click();
  await expect(rescue.getByRole('button', { name: 'ヒントはすべて表示しました', exact: true })).toBeDisabled();

  const preview = rescue.getByRole('button', { name: 'お手本を聴く', exact: true });
  await preview.click({ trial: true });
  const clockStart = Date.now();
  await page.clock.install({ time: clockStart });
  await page.clock.pauseAt(clockStart + 5_000);
  // Dispatch directly because normal clicks wait for animation frames on the paused clock.
  await preview.dispatchEvent('click');
  await expect(rescue.getByRole('button', { name: '試聴を止める', exact: true })).toBeVisible();
  await page.clock.runFor(1_000);
  await expect(preview).toBeVisible();
  await page.clock.resume();
  await expect(notes).toHaveCount(1);
  await expect(page.getByText('ステップ 2 / 3', { exact: true })).toBeVisible();

  const applyDemo = rescue.getByRole('button', { name: 'お手本を適用する', exact: true });
  await applyDemo.click();
  const confirmation = rescue.getByRole('group', { name: /^C（ド）と D（レ）を1拍ずつ置きます/ });
  await expect(confirmation).toBeVisible();
  await expect(notes).toHaveCount(1);
  await confirmation.getByRole('button', { name: '今の曲に適用する', exact: true }).click();
  await expect(page.getByText('音名クイズ', { exact: true })).toBeVisible();
  await expect(notes).toHaveCount(2);

  await rescue.getByRole('button', { name: 'このステップをスキップ', exact: true }).click();
  const completion = page.getByText(/このレッスンは完了しました！/);
  await expect(completion).toBeVisible();
  await page.getByRole('button', { name: '一覧へ戻る', exact: true }).click();
  const review = page.getByRole('region', { name: 'あとで復習する', exact: true });
  await expect(review.getByText('スキップ 1・お手本 1', { exact: true })).toBeVisible();

  // Remove the demo and initial note so the retry must satisfy both note goals by hand.
  const undo = page.getByRole('button', { name: '元に戻す', exact: true });
  await undo.click();
  await undo.click();
  await expect(notes).toHaveCount(0);
  await review.getByRole('button', { name: `${basicLesson}を復習する`, exact: true }).click();
  await expect(page.getByText(firstStep, { exact: true })).toBeVisible();
  await expect(page.getByText('ステップ 1 / 3', { exact: true })).toBeVisible();

  await grid.press('Enter');
  await expect(page.getByText('半音と全音を確認しよう', { exact: true })).toBeVisible();
  await grid.press('ArrowRight');
  await grid.press('ArrowUp');
  await grid.press('ArrowUp');
  await grid.press('Enter');
  await expect(page.getByText('音名クイズ', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'C#（ド#）', exact: true }).check();
  await page.getByRole('button', { name: '回答する', exact: true }).click();
  await expect(completion).toBeVisible();
  await page.getByRole('button', { name: '一覧へ戻る', exact: true }).click();
  await expect(page.getByText('レッスン一覧', { exact: true })).toBeVisible();
  await expect(review).toHaveCount(0);
});

test('shows level-specific explanations in the expanded compose course', async ({ page }) => {
  await page.getByRole('button', { name: /8小節のコード進行を作る/ }).click();
  const stepTitle = page.getByText('最初のコードを置こう', { exact: true });
  const levels = page.getByRole('group', { name: '解説のくわしさ' });
  const explanation = page.locator('.lesson-runner__why p');
  await expect(stepTitle).toBeVisible();
  await expect(explanation).toBeVisible();
  await expect(explanation).toHaveText('Cメジャーの主和音は C です。曲の最初に置くと、調の中心を示せます。');

  await levels.getByRole('button', { name: '発展', exact: true }).click();
  await expect(levels.getByRole('button', { name: '発展', pressed: true })).toBeVisible();
  await expect(explanation).toHaveText('冒頭の C の響きを覚えておくと、進行の途中で C に戻らずに先へ進む効果を聴き取りやすくなります。');
  await expect(stepTitle).toBeVisible();
});
