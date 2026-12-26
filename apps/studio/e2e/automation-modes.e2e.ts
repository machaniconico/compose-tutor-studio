import { expect, test, type Page } from '@playwright/test';

async function openAutomation(page: Page): Promise<void> {
  await page.goto('/');
  const welcome = page.getByRole('dialog', { name: 'ようこそ' });
  if (await welcome.isVisible()) {
    await welcome.getByRole('button', { name: 'あとで', exact: true }).click();
  }
  await page
    .getByRole('tablist', { name: 'エディタ切替' })
    .getByRole('tab', { name: 'オートメーション' })
    .click();
}

async function saveProject(page: Page): Promise<void> {
  const save = page.locator('.transport-bar__save-button');
  if (await save.isEnabled()) await save.click();
  await expect(page.locator('#project-save-status')).toContainText('保存済み');
}

async function automationPointIds(page: Page): Promise<readonly string[]> {
  return page.locator('[data-automation-point-id]').evaluateAll((points) => (
    points.map((point) => point.getAttribute('data-automation-point-id') ?? '')
  ));
}

test('exposes independent Read gates, modes, and safe Write confirmation', async ({
  page,
}) => {
  await openAutomation(page);
  const panel = page.getByRole('tabpanel', { name: 'オートメーション' });
  const globalRead = panel.getByRole('button', { name: 'Global Read: オン' });
  const trackRead = panel.getByRole('button', { name: 'Track Read: オン' });
  const modes = panel.getByRole('radiogroup', { name: /記録モード$/ });

  await expect(globalRead).toHaveAttribute('aria-pressed', 'true');
  await expect(trackRead).toHaveAttribute('aria-pressed', 'true');
  for (const name of ['Read', 'Touch', 'Latch', 'Write']) {
    await expect(modes.getByRole('radio', { name, exact: true })).toHaveCount(1);
  }
  await expect(panel.getByText('読み取り（Read）')).toBeVisible();

  await panel.getByRole('button', { name: '再生位置に点を追加' }).click();
  const laneBypass = panel.getByRole('button', { name: 'Lane Bypass: オフ' });
  await expect(laneBypass).toHaveAttribute('aria-pressed', 'false');
  await globalRead.click();
  await expect(panel.getByRole('button', { name: 'Global Read: オフ' }))
    .toHaveAttribute('aria-pressed', 'false');
  await expect(laneBypass).toHaveAttribute('aria-pressed', 'false');
  await panel.getByRole('button', { name: 'Global Read: オフ' }).click();

  await modes.getByRole('radio', { name: 'Touch', exact: true }).click();
  await expect(panel.getByText('待機中（Armed）')).toBeVisible();

  const write = modes.getByRole('radio', { name: 'Write', exact: true });
  await write.focus();
  await write.press('Enter');
  const confirmation = page.getByRole('dialog', {
    name: 'Writeモードを有効にしますか？',
  });
  await expect(confirmation).toContainText(
    '触れなくても再生位置の下にある音量とパンのオートメーションを両方とも置き換えます',
  );
  await expect(confirmation).toContainText('Touchモードへ自動的に戻ります');
  const cancel = confirmation.getByRole('button', { name: 'キャンセル' });
  await cancel.press('Enter');
  await expect(confirmation).toBeHidden();
  await expect(write).toBeFocused();
  await expect(modes.getByRole('radio', { name: 'Touch' }))
    .toHaveAttribute('aria-checked', 'true');

  await write.press('Enter');
  await confirmation
    .getByRole('button', { name: 'Writeを有効にする' })
    .press('Enter');
  await expect(write).toHaveAttribute('aria-checked', 'true');
  await expect(panel.getByText('待機中（Armed）')).toBeVisible();

  await page.getByRole('button', { name: '再生', exact: true }).click();
  const pause = page.getByRole('button', { name: '一時停止', exact: true });
  await expect(pause).toBeVisible();
  await expect(panel.getByText('記録中（Writing）')).toBeVisible();
  await pause.click();
  await expect(modes.getByRole('radio', { name: 'Touch' }))
    .toHaveAttribute('aria-checked', 'true');
  await expect(
    panel.locator('[data-automation-write-status="armed"]'),
  ).toContainText('Touch');
});

test('records one Touch gesture as one undoable pass and persists Read, Bypass, and the curve', async ({
  page,
}) => {
  await openAutomation(page);
  const panel = page.getByRole('tabpanel', { name: 'オートメーション' });
  const touch = panel.getByRole('radio', { name: 'Touch', exact: true });
  await touch.click();

  await page.getByRole('button', { name: '再生', exact: true }).click();
  await expect(page.getByRole('button', { name: '一時停止', exact: true }))
    .toBeVisible();

  const mixer = page.getByRole('region', { name: 'ミキサー', exact: true });
  const volume = mixer.getByRole('slider', {
    name: 'Chords 音量',
    exact: true,
  });
  await volume.focus();
  await volume.press('ArrowDown');
  await page.waitForTimeout(180);
  await page.getByRole('button', { name: '一時停止', exact: true }).click();

  const points = panel.locator('[data-automation-point-id]');
  await expect.poll(async () => points.count()).toBeGreaterThan(0);
  const recordedIds = await automationPointIds(page);
  expect(recordedIds.every((id) => id.length > 0)).toBe(true);

  const undo = page.getByRole('button', { name: '元に戻す', exact: true });
  const redo = page.getByRole('button', { name: 'やり直す', exact: true });
  await undo.click();
  await expect(points).toHaveCount(0);
  await redo.click();
  await expect.poll(() => automationPointIds(page)).toEqual(recordedIds);

  await panel.getByRole('button', { name: 'Track Read: オン' }).click();
  const bypass = panel.getByRole('button', { name: 'Lane Bypass: オフ' });
  await bypass.click();
  await expect(
    panel.getByRole('button', { name: 'Lane Bypass: オン' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await saveProject(page);

  await page.reload();
  await openAutomation(page);
  const reopened = page.getByRole('tabpanel', { name: 'オートメーション' });
  await expect(
    reopened.getByRole('button', { name: 'Track Read: オフ' }),
  ).toHaveAttribute('aria-pressed', 'false');
  await expect(
    reopened.getByRole('button', { name: 'Lane Bypass: オン' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => automationPointIds(page)).toEqual(recordedIds);
});

test('edits and persists effective Master automation while runtime mode safely returns to Read', async ({
  page,
}) => {
  await openAutomation(page);
  const trackList = page.getByRole('navigation', { name: 'トラック一覧' });
  await trackList
    .getByRole('button', { name: 'Master トラックを選択', exact: true })
    .click();

  const panel = page.getByRole('tabpanel', { name: 'オートメーション' });
  await expect(
    panel.getByRole('heading', { name: 'Masterのオートメーション' }),
  ).toBeVisible();
  const target = panel.getByRole('group', { name: 'オートメーション対象' });
  await expect(
    target.getByRole('button', { name: 'Master出力音量', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(target.getByRole('button', { name: 'パン', exact: true }))
    .toHaveCount(0);

  const masterRead = panel.getByRole('button', { name: 'Master Read: オン' });
  await expect(masterRead).toHaveAttribute('aria-pressed', 'true');
  const modes = panel.getByRole('radiogroup', { name: 'Master 記録モード' });
  await expect(modes.getByRole('radio', { name: 'Read', exact: true }))
    .toHaveAttribute('aria-checked', 'true');
  await expect(modes.getByRole('radio', { name: 'Touch', exact: true }))
    .toHaveCount(1);

  await panel.getByRole('button', { name: '再生位置に点を追加' }).click();
  const point = panel.locator('[data-automation-point-id]').first();
  await expect(point).toHaveCount(1);
  await point.click();
  const inspector = panel.getByRole('group', { name: '選択中の点' });
  const value = inspector.getByLabel('Master出力音量（%）', { exact: true });
  await value.fill('42');
  await value.press('Enter');
  await expect(point).toHaveAttribute('aria-label', /値 42%/);
  const persistedPointIds = await automationPointIds(page);

  await modes.getByRole('radio', { name: 'Touch', exact: true }).click();
  await expect(modes.getByRole('radio', { name: 'Touch', exact: true }))
    .toHaveAttribute('aria-checked', 'true');
  await expect(panel.getByText('待機中（Armed）')).toBeVisible();

  const mixer = page.getByRole('region', { name: 'ミキサー', exact: true });
  const trackListFader = trackList.getByLabel('Master 音量', { exact: true });
  const mixerFader = mixer.getByLabel('Master 音量', { exact: true });
  await expect(trackListFader).toBeVisible();
  await expect(mixerFader).toBeVisible();
  await mixerFader.fill('0.66');
  await expect(mixerFader).toHaveValue('0.66');
  await expect(trackListFader).toHaveValue('0.66');

  await masterRead.click();
  await expect(
    panel.getByRole('button', { name: 'Master Read: オフ' }),
  ).toHaveAttribute('aria-pressed', 'false');
  await saveProject(page);

  await page.reload();
  await openAutomation(page);
  const reopenedTrackList = page.getByRole('navigation', {
    name: 'トラック一覧',
  });
  await reopenedTrackList
    .getByRole('button', { name: 'Master トラックを選択', exact: true })
    .click();
  const reopened = page.getByRole('tabpanel', { name: 'オートメーション' });
  await expect(
    reopened.getByRole('button', { name: 'Master Read: オフ' }),
  ).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => automationPointIds(page)).toEqual(persistedPointIds);
  await expect(reopened.locator('[data-automation-point-id]').first())
    .toHaveAttribute('aria-label', /値 42%/);
  const reopenedModes = reopened.getByRole('radiogroup', {
    name: 'Master 記録モード',
  });
  await expect(reopenedModes.getByRole('radio', { name: 'Read', exact: true }))
    .toHaveAttribute('aria-checked', 'true');
  await expect(reopened.locator('[data-automation-write-status="read"]'))
    .toContainText('Read');

  const reopenedMixer = page.getByRole('region', {
    name: 'ミキサー',
    exact: true,
  });
  const reopenedTrackListFader = reopenedTrackList.getByLabel(
    'Master 音量',
    { exact: true },
  );
  const reopenedMixerFader = reopenedMixer.getByLabel(
    'Master 音量',
    { exact: true },
  );
  await expect(reopenedTrackListFader).toHaveValue('0.66');
  await expect(reopenedMixerFader).toHaveValue('0.66');
  await reopened.getByRole('button', { name: 'Master Read: オフ' }).click();
  await page.getByRole('button', { name: '再生', exact: true }).click();
  await expect(page.getByRole('button', { name: '一時停止', exact: true }))
    .toBeVisible();
  await expect(reopenedTrackListFader).toHaveValue('0.42');
  await expect(reopenedMixerFader).toHaveValue('0.42');
  await page.getByRole('button', { name: '一時停止', exact: true }).click();
});

test('keeps 44px focusable controls and internal timeline scroll at 320px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await openAutomation(page);
  const panel = page.getByRole('tabpanel', { name: 'オートメーション' });
  const globalRead = panel.getByRole('button', { name: 'Global Read: オン' });
  const trackRead = panel.getByRole('button', { name: 'Track Read: オン' });
  const write = panel.getByRole('radio', { name: 'Write', exact: true });

  const fill = panel.getByRole('button', { name: '一定値で塗る', exact: true });
  await fill.click();
  const groups = panel.getByRole('group', { name: '再生中だけ変化を止める' });
  await expect(groups.getByRole('button')).toHaveCount(5);
  for (const control of [globalRead, trackRead, write, fill, ...await groups.getByRole('button').all(),
    panel.getByRole('button', { name: 'カーブに合わせて記録' }),
    panel.getByRole('button', { name: '指定範囲を一定値で塗る' })]) {
    const box = await control.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await control.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(control).toBeFocused();
    const outline = await control.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        style: style.outlineStyle,
        width: Number.parseFloat(style.outlineWidth),
      };
    });
    expect(outline.style).not.toBe('none');
    expect(outline.width).toBeGreaterThan(0);
  }

  const layout = await page.evaluate(() => {
    const global = document.querySelector<HTMLElement>(
      '.automation-lane__read-gates button:first-child',
    );
    const track = document.querySelector<HTMLElement>(
      '.automation-lane__read-gates button:nth-child(2)',
    );
    const timeline = document.querySelector<HTMLElement>(
      '.automation-lane__timeline-scroll',
    );
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      globalTop: global?.getBoundingClientRect().top ?? 0,
      trackTop: track?.getBoundingClientRect().top ?? 0,
      timelineClientWidth: timeline?.clientWidth ?? 0,
      timelineScrollWidth: timeline?.scrollWidth ?? 0,
    };
  });

  expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
  expect(layout.trackTop).toBeGreaterThan(layout.globalTop);
  expect(layout.timelineScrollWidth).toBeGreaterThan(layout.timelineClientWidth);
});


async function shortLoop(page: Page) {
  await page.getByRole('button', { name: /ループとパンチの設定を開く/ }).click();
  await page.getByRole('button', { name: /ループ範囲を編集/ }).click();
  const dialog = page.getByRole('dialog', { name: 'ループ範囲' });
  await dialog.getByLabel('開始拍').fill('0');
  await dialog.getByLabel('終了拍').fill('2');
  await dialog.getByRole('button', { name: '範囲を設定' }).click();
}

test('fills fractional, loop and remaining ranges with notices, focus and Undo', async ({ page }) => {
  await openAutomation(page);
  const panel = page.getByRole('tabpanel', { name: 'オートメーション' });
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  await button('一定値で塗る').press('Enter');
  await button('ループ範囲を一定値で塗る').click();
  await expect(panel.getByRole('alert')).toContainText('ループ');
  await panel.getByLabel('塗る値', { exact: false }).fill('33');
  await panel.getByLabel('開始（拍）').fill('0.25');
  await panel.getByLabel('終了（拍）').fill('1.5');
  await button('指定範囲を一定値で塗る').press('Enter');
  const points = panel.locator('[data-automation-point-id]');
  await expect(points).toHaveCount(2);
  await expect(points.first()).toBeFocused();
  await expect(points.first()).toHaveAttribute('aria-label', /拍 0.25、値 33%/);
  await expect(panel.locator('.automation-lane__notice')).toContainText('一定値で塗りました');
  await page.keyboard.press('Control+z');
  await expect(points).toHaveCount(0);
  await expect(panel.locator('.automation-lane__notice')).toContainText('元に戻しました');
  await shortLoop(page);
  await button('ループ範囲を一定値で塗る').click();
  await expect(points.last()).toHaveAttribute('aria-label', /拍 2、値 33%/);
  await panel.getByLabel('塗る値', { exact: false }).fill('');
  await button('末尾まで一定値で塗る').click();
  await expect(points.first()).toHaveAttribute('aria-label', /拍 0、値 33%/);
  await expect(panel.locator('[data-automation-total-points]')).toHaveAttribute('data-automation-total-points', '2');
  await points.first().press('PageDown');
  await expect(points.last()).toHaveAttribute('aria-label', /2点目、拍 32、値 33%/);
  await expect(points.last()).toBeFocused();
});

test('waits for pickup, keeps physical key and pointer ownership across wraps and releases both', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openAutomation(page);
  await shortLoop(page);
  const panel = page.getByRole('tabpanel', { name: 'オートメーション' });
  const pickup = panel.getByRole('button', { name: 'カーブに合わせて記録' });
  const volume = page.getByRole('region', { name: 'ミキサー', exact: true }).getByRole('slider', { name: 'Chords 音量', exact: true });
  await panel.getByRole('button', { name: '一定値で塗る', exact: true }).click();
  await panel.getByLabel('塗る値', { exact: false }).fill('150');
  await panel.getByRole('button', { name: 'ループ範囲を一定値で塗る' }).click();
  await pickup.click();
  await panel.getByRole('radio', { name: 'Touch' }).click();
  await page.getByRole('button', { name: '再生', exact: true }).click();
  const pause = page.getByRole('button', { name: '一時停止', exact: true });
  await expect(pause).toBeVisible();
  const status = panel.locator('[data-automation-write-status]');
  const firstId = async () => (await automationPointIds(page))[0];
  const before = await firstId();
  await volume.focus();
  await page.keyboard.down('ArrowDown');
  await expect(status).toHaveAttribute('data-automation-write-status', 'armed');
  await page.keyboard.down('End');
  await expect(status).toHaveAttribute('data-automation-write-status', 'writing');
  await expect.poll(firstId).not.toBe(before);
  await expect(status).toHaveAttribute('data-automation-write-status', 'writing');
  await page.keyboard.up('End');
  await page.keyboard.up('ArrowDown');
  await expect(status).toHaveAttribute('data-automation-write-status', 'armed');
  await pickup.click();
  await volume.scrollIntoViewIfNeeded();
  const box = (await volume.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(status).toHaveAttribute('data-automation-write-status', 'writing');
  const previous = await firstId();
  await expect.poll(firstId).not.toBe(previous);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 4);
  await page.mouse.up();
  await expect(status).toHaveAttribute('data-automation-write-status', 'armed');
  await pause.click();
  const group = panel.getByRole('group', { name: '再生中だけ変化を止める' });
  await group.getByRole('button', { name: '音量' }).press('Enter');
  await expect(group).toContainText('一時停止中');
  await pickup.click();
  await saveProject(page);
  await page.reload();
  await openAutomation(page);
  await expect(group).not.toContainText('一時停止中');
  await expect(pickup).toHaveAttribute('aria-pressed', 'false');
});
