// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorArea } from '../src/features/editor/EditorArea';
import { TransportBar } from '../src/features/transport/TransportBar';
import { getBridgeSnapshot, dismissToast } from '../src/state/tutorialBridge';
import { useStore } from '../src/state/store';
import { DisplayPreferencesSection } from '../src/features/projectMenu/ProjectMenuContent';
import {
  getUiPreferences,
  resetUiPreferencesForTests,
  setUiPreferences,
} from '../src/state/uiPreferences';

describe('DisplayPreferencesSection density mode', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiPreferencesForTests();
  });

  afterEach(() => {
    resetUiPreferencesForTests();
  });

  it('toggles between standard and simple density modes and updates document dataset', async () => {
    const user = userEvent.setup();
    render(<DisplayPreferencesSection />);

    const standardBtn = screen.getByRole('button', { name: '標準表示' });
    const simpleBtn = screen.getByRole('button', { name: 'かんたん表示' });
    expect(standardBtn.getAttribute('aria-pressed')).toBe('true');
    expect(simpleBtn.getAttribute('aria-pressed')).toBe('false');

    await user.click(simpleBtn);
    expect(getUiPreferences().densityMode).toBe('simple');
    expect(document.documentElement.dataset.density).toBe('simple');
    expect(simpleBtn.getAttribute('aria-pressed')).toBe('true');

    await user.click(standardBtn);
    expect(getUiPreferences().densityMode).toBe('standard');
    expect(document.documentElement.dataset.density).toBe('standard');
  });
});

describe('EditorArea simple density tabs', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiPreferencesForTests();
    useStore.getState().setActiveView('pianoRoll');
  });

  afterEach(() => {
    cleanup();
    resetUiPreferencesForTests();
    useStore.getState().setActiveView('pianoRoll');
  });

  it('keeps arrow-key navigation inside the four simple tabs', () => {
    setUiPreferences({ densityMode: 'simple' });
    render(<EditorArea />);

    const tabs = screen.getAllByRole('tab').map((tab) => tab.id);
    expect(tabs).toEqual([
      'editor-tab-pianoRoll', 'editor-tab-drums', 'editor-tab-liveLoops', 'editor-tab-arranger',
    ]);

    const drums = screen.getByRole('tab', { name: 'ドラム' });
    fireEvent.click(drums);
    fireEvent.keyDown(drums, { key: 'ArrowRight' });
    expect(useStore.getState().editor.activeView).toBe('liveLoops');
    expect(document.activeElement?.id).toBe('editor-tab-liveLoops');

    const arranger = screen.getByRole('tab', { name: 'アレンジ' });
    fireEvent.click(arranger);
    fireEvent.keyDown(arranger, { key: 'ArrowRight' });
    expect(useStore.getState().editor.activeView).toBe('pianoRoll');
    expect(document.activeElement?.id).toBe('editor-tab-pianoRoll');
  });

  it('moves away from a hidden tab when switching to simple density', () => {
    useStore.getState().setActiveView('automation');
    render(<EditorArea />);
    expect(useStore.getState().editor.activeView).toBe('automation');

    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    expect(useStore.getState().editor.activeView).toBe('pianoRoll');
  });

  it('keeps an advanced tab the user explicitly opens while in simple density', () => {
    setUiPreferences({ densityMode: 'simple' });
    render(<EditorArea />);

    act(() => {
      useStore.getState().setActiveView('automation');
    });

    expect(useStore.getState().editor.activeView).toBe('automation');
    const tab = screen.getByRole('tab', { name: 'オートメーション' });
    expect(tab.id).toBe('editor-tab-automation');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: 'テンポ / 拍子' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'テイク編集' })).toBeNull();
  });
});

describe('densityMode.css simple density hidden tabs', () => {
  afterEach(() => {
    delete document.documentElement.dataset.density;
    document.body.innerHTML = '';
  });

  it('does not hide an unselected advanced tab that a lesson is pointing at', () => {
    const css = readFileSync(resolve(__dirname, '../src/features/common/densityMode.css'), 'utf8');
    const hideRule = css.match(/([^{}]*#editor-tab-tempoMap[^{}]*)\{\s*display:\s*none;/);
    const selectorList = hideRule?.[1];
    if (selectorList === undefined) throw new Error('非表示ルールが densityMode.css に見つかりません');
    const selectors = selectorList
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((selector) => selector.trim())
      .filter(Boolean);

    document.documentElement.dataset.density = 'simple';
    const tab = document.createElement('button');
    tab.id = 'editor-tab-tempoMap';
    tab.setAttribute('aria-selected', 'false');
    document.body.appendChild(tab);

    // 前提: レッスン案内が無ければ非表示セレクタに一致する
    expect(selectors.some((selector) => tab.matches(selector))).toBe(true);

    tab.setAttribute('data-lesson-active-target', 'true');
    expect(selectors.some((selector) => tab.matches(selector))).toBe(false);
  });

  it('does not hide mixer effects while a lesson is pointing at the mixer', () => {
    const css = readFileSync(resolve(__dirname, '../src/features/common/densityMode.css'), 'utf8');
    const hideRule = css.match(/([^{}]*\.mix-ch__effects[^{}]*)\{\s*display:\s*none;/);
    const selectorList = hideRule?.[1];
    if (selectorList === undefined) throw new Error('非表示ルールが densityMode.css に見つかりません');
    const selectors = selectorList
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((selector) => selector.trim())
      .filter(Boolean);

    document.documentElement.dataset.density = 'simple';
    const mixer = document.createElement('section');
    mixer.className = 'mixer-strip';
    mixer.setAttribute('data-lesson-target', 'mixer');
    const effects = document.createElement('div');
    effects.className = 'mix-ch__effects';
    mixer.appendChild(effects);
    document.body.appendChild(mixer);

    // 前提: レッスン案内が無ければ非表示セレクタに一致する
    expect(selectors.some((selector) => effects.matches(selector))).toBe(true);

    mixer.setAttribute('data-lesson-active-target', 'true');
    expect(selectors.some((selector) => effects.matches(selector))).toBe(false);
  });
});

const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const queryButton = (name: string | RegExp): HTMLElement | null =>
  screen.queryByRole('button', { name });
const moreButton = (): HTMLElement => button(/^ループ(とパンチ)?の設定を開く/);
const popover = (): HTMLElement | null =>
  screen.queryByRole('dialog', { name: /^ループ(とパンチ)?の設定$/ });

function resetTransportUi(): void {
  localStorage.clear();
  resetUiPreferencesForTests();
  useStore.setState((state) => ({
    transport: { ...state.transport, loopEnabled: false, punchEnabled: false },
    midiRecordingActive: false,
  }));
  for (const toast of getBridgeSnapshot().toasts) dismissToast(toast.id);
}

describe('TransportBar loop / punch popover', () => {
  beforeEach(resetTransportUi);
  afterEach(() => {
    cleanup();
    resetTransportUi();
  });

  it('keeps range editing and punch settings behind the ▾ button', async () => {
    const user = userEvent.setup();
    render(<TransportBar onOpenGuide={() => undefined} />);
    expect(queryButton(/ループ範囲を編集/)).toBeNull();
    expect(queryButton('パンチ')).toBeNull();

    const more = moreButton();
    expect(more.getAttribute('aria-haspopup')).toBe('dialog');
    expect(more.getAttribute('aria-expanded')).toBe('false');

    await user.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(popover()?.id).toBe(more.getAttribute('aria-controls'));
    expect(document.activeElement).toBe(button(/ループ範囲を編集/));
    expect(button('パンチ')).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(popover()).toBeNull();
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(more);
  });

  it('closes on an outside click and when focus tabs away', async () => {
    const user = userEvent.setup();
    render(<TransportBar onOpenGuide={() => undefined} />);

    await user.click(moreButton());
    await user.click(screen.getByLabelText('BPM'));
    expect(popover()).toBeNull();

    await user.click(moreButton());
    act(() => screen.getByLabelText('BPM').focus());
    expect(popover()).toBeNull();
  });

  it('lets an open feature hint take the first Escape', async () => {
    const user = userEvent.setup();
    render(<TransportBar onOpenGuide={() => undefined} />);
    await user.click(moreButton());
    await user.click(button('パンチ録音のヒントを表示'));

    await user.keyboard('{Escape}');
    expect(popover()).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(popover()).toBeNull();
  });

  it('returns focus to the ▾ button after the range dialog is closed', async () => {
    const user = userEvent.setup();
    render(<TransportBar onOpenGuide={() => undefined} />);
    for (const name of [/ループ範囲を編集/, /パンチ範囲を編集/]) {
      await user.click(moreButton());
      await user.click(button(name));
      expect(popover()).toBeNull();
      await user.click(button('キャンセル'));
      expect(document.activeElement).toBe(moreButton());
    }
  });

  it('shows a removable badge while punch is on', async () => {
    const user = userEvent.setup();
    render(<TransportBar onOpenGuide={() => undefined} />);
    expect(queryButton(/パンチ録音はオンです/)).toBeNull();
    await user.click(moreButton());
    await user.click(button('パンチ'));
    await user.keyboard('{Escape}');

    await user.click(button(/パンチ録音はオンです/));
    expect(useStore.getState().transport.punchEnabled).toBe(false);
    expect(queryButton(/パンチ録音はオンです/)).toBeNull();
    expect(document.activeElement).toBe(moreButton());
  });
});

describe('TransportBar simple density', () => {
  beforeEach(resetTransportUi);
  afterEach(() => {
    cleanup();
    resetTransportUi();
  });

  const KEPT = [
    '再生', '先頭へ戻す', 'ループ', 'メトロノーム', '元に戻す', '書き出し',
    '機能や用語を検索', 'はじめてガイドを開く',
  ];
  const HIDDEN = [
    /録音を開く/, 'タップテンポ', '曲全体を移調', 'やり直す', 'カラオケ用音源を作る',
    '再生位置', /マスター出力/,
  ];

  it('narrows the bar to the essential set and restores it', () => {
    render(<TransportBar onOpenGuide={() => undefined} onOpenQuickSearch={() => undefined} />);
    for (const name of [...KEPT, ...HIDDEN]) expect(button(name)).toBeTruthy();

    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    for (const name of KEPT) expect(button(name)).toBeTruthy();
    for (const name of HIDDEN) expect(queryButton(name)).toBeNull();
    expect(screen.queryByLabelText('プロジェクト名')).toBeNull();
    expect(screen.getByLabelText('BPM')).toBeTruthy();
    expect(screen.getByLabelText('キー')).toBeTruthy();
    expect(screen.getByLabelText('スケール')).toBeTruthy();
    expect(button(/表示モード切り替え\(いまはかんたん表示\)/)).toBeTruthy();

    act(() => {
      setUiPreferences({ densityMode: 'standard' });
    });
    for (const name of HIDDEN) expect(button(name)).toBeTruthy();
  });

  it('keeps only loop settings in the popover', async () => {
    const user = userEvent.setup();
    setUiPreferences({ densityMode: 'simple' });
    render(<TransportBar onOpenGuide={() => undefined} />);
    await user.click(moreButton());
    expect(button(/ループ範囲を編集/)).toBeTruthy();
    expect(queryButton('パンチ')).toBeNull();
  });

  it('never hides loop, punch or recording state and their release', async () => {
    const user = userEvent.setup();
    useStore.setState((state) => ({
      transport: { ...state.transport, loopEnabled: true, punchEnabled: true },
      midiRecordingActive: true,
    }));
    setUiPreferences({ densityMode: 'simple' });
    render(<TransportBar onOpenGuide={() => undefined} />);

    expect(button('ループ').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByRole('status').some((node) => node.textContent?.includes('録音中'))).toBe(true);
    // The store refuses punch changes during a take, so the release is shown but locked.
    const badge = button(/パンチ録音はオンです/) as HTMLButtonElement;
    expect(badge.disabled).toBe(true);

    act(() => useStore.setState({ midiRecordingActive: false }));
    await user.click(badge);
    expect(useStore.getState().transport.punchEnabled).toBe(false);
  });

  it.each([
    ['タップテンポ', () => button('タップテンポ')],
    ['移調', () => button('曲全体を移調')],
    ['カラオケ', () => button('カラオケ用音源を作る')],
    ['プロジェクト名', () => screen.getByLabelText('プロジェクト名')],
  ])('moves focus to 再生 when the focused %s control disappears', (_label, find) => {
    render(<TransportBar onOpenGuide={() => undefined} />);
    act(() => find().focus());

    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    expect(document.activeElement).toBe(button('再生'));
  });

  it('moves focus from a closing popover to the ▾ button', async () => {
    const user = userEvent.setup();
    render(<TransportBar onOpenGuide={() => undefined} />);
    await user.click(moreButton());
    act(() => button('パンチ').focus());

    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(moreButton());
  });

  it('leaves focus alone on a control that stays visible', () => {
    render(<TransportBar onOpenGuide={() => undefined} />);
    act(() => screen.getByLabelText('BPM').focus());
    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    expect(document.activeElement).toBe(screen.getByLabelText('BPM'));
  });

  it('announces each density change once and ignores other preference changes', () => {
    render(<TransportBar onOpenGuide={() => undefined} />);
    act(() => {
      setUiPreferences({ theme: 'light' });
    });
    expect(getBridgeSnapshot().toasts).toHaveLength(0);
    act(() => {
      setUiPreferences({ densityMode: 'simple' });
    });
    act(() => {
      setUiPreferences({ densityMode: 'standard' });
    });
    expect(getBridgeSnapshot().toasts.map((toast) => toast.message)).toEqual([
      expect.stringContaining('かんたん表示にしました'),
      expect.stringContaining('標準表示にしました'),
    ]);
  });
});
