// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { FeatureHint } from '../src/features/common/FeatureHint';
import {
  FEATURE_HINTS,
  FEATURE_HINTS_STORAGE_KEY,
  __resetFeatureHintsForTest,
  getActiveFeatureHintId,
  isFeatureHintSeen,
  markFeatureHintSeen,
  resetFeatureHints,
} from '../src/features/common/featureHints';
import {
  __resetRendererStorageFenceForTest,
  fenceRendererStorageWrites,
} from '../src/platform/rendererStorageFence';
import { installLocalStorage } from './localStorageStub';

const ON_DEMAND_LABEL = 'コード進行テンプレート / コード検出のヒントを表示';
const AUTO_LABEL = 'オートメーションのヒントを表示';

beforeEach(() => {
  installLocalStorage();
  __resetFeatureHintsForTest();
  __resetRendererStorageFenceForTest();
});

describe('featureHints catalog', () => {
  it('defines the six hints and marks only automation and take comping as auto-show-once', () => {
    expect(FEATURE_HINTS.map((hint) => hint.id)).toEqual([
      'chordTemplates',
      'scaleSnapAndRole',
      'automationModes',
      'mixerRouting',
      'punchRecording',
      'takeComping',
    ]);
    expect(FEATURE_HINTS.filter((hint) => hint.autoShowOnce).map((hint) => hint.id)).toEqual([
      'automationModes',
      'takeComping',
    ]);
  });
});

describe('FeatureHint on demand', () => {
  it('opens and closes with the ? button and exposes expanded state', () => {
    render(<FeatureHint id="chordTemplates" />);
    const trigger = screen.getByRole('button', { name: ON_DEMAND_LABEL });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region')).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByRole('region', { name: 'コード進行テンプレート / コード検出' });
    expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.textContent).toContain('試聴');
    expect(screen.queryByRole('button', { name: /わかった/ })).toBeNull();

    fireEvent.click(trigger);
    expect(screen.queryByRole('region')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes with the x button and returns focus to the trigger', () => {
    render(<FeatureHint id="chordTemplates" />);
    const trigger = screen.getByRole('button', { name: ON_DEMAND_LABEL });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'ヒントを閉じる' }));
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes with Escape', () => {
    render(<FeatureHint id="chordTemplates" />);
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    expect(screen.getByRole('region')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('closes on an outside click but not on a click inside the panel', () => {
    render(
      <div>
        <FeatureHint id="chordTemplates" />
        <p>ほかの場所</p>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    const panel = screen.getByRole('region');
    fireEvent.pointerDown(panel);
    expect(screen.getByRole('region')).toBeTruthy();
    fireEvent.pointerDown(screen.getByText('ほかの場所'));
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('is not modal: the panel is portaled to body without blocking other controls', () => {
    render(<FeatureHint id="chordTemplates" />);
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    const panel = screen.getByRole('region');
    expect(panel.parentElement).toBe(document.body);
    expect(panel.getAttribute('aria-modal')).toBeNull();
  });

  it('renders nothing for an unknown id', () => {
    const { container } = render(<FeatureHint id="nope" />);
    expect(container.textContent).toBe('');
  });
});

describe('FeatureHint auto show once', () => {
  it('opens automatically on first mount without stealing focus', () => {
    render(<FeatureHint id="automationModes" />);
    expect(screen.getByRole('region', { name: 'オートメーション' })).toBeTruthy();
    expect(screen.getByRole('button', { name: AUTO_LABEL }).getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(document.activeElement).toBe(document.body);
  });

  it('persists the seen flag when acknowledged and does not auto-show on remount', () => {
    const first = render(<FeatureHint id="automationModes" />);
    fireEvent.click(screen.getByRole('button', { name: 'わかった（今後は表示しない）' }));
    expect(screen.queryByRole('region')).toBeNull();
    expect(isFeatureHintSeen('automationModes')).toBe(true);
    expect(JSON.parse(localStorage.getItem(FEATURE_HINTS_STORAGE_KEY) ?? '[]')).toEqual([
      'automationModes',
    ]);
    first.unmount();

    render(<FeatureHint id="automationModes" />);
    expect(screen.queryByRole('region')).toBeNull();

    // オンデマンドでは開けるが、すでに既読なので「わかった」は出ない。
    fireEvent.click(screen.getByRole('button', { name: AUTO_LABEL }));
    expect(screen.getByRole('region')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /わかった/ })).toBeNull();
  });

  it('does not mark as seen when merely closed, so it shows again next time', () => {
    const first = render(<FeatureHint id="automationModes" />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(isFeatureHintSeen('automationModes')).toBe(false);
    first.unmount();
    render(<FeatureHint id="automationModes" />);
    expect(screen.getByRole('region')).toBeTruthy();
  });

  it('shows again after resetFeatureHints()', () => {
    markFeatureHintSeen('automationModes');
    const first = render(<FeatureHint id="automationModes" />);
    expect(screen.queryByRole('region')).toBeNull();
    first.unmount();

    act(() => resetFeatureHints());
    expect(isFeatureHintSeen('automationModes')).toBe(false);
    expect(localStorage.getItem(FEATURE_HINTS_STORAGE_KEY)).toBeNull();

    render(<FeatureHint id="automationModes" />);
    expect(screen.getByRole('region')).toBeTruthy();
  });

  it('clears the seen flag even when localStorage.removeItem throws SecurityError', () => {
    const storage = installLocalStorage();
    markFeatureHintSeen('automationModes');
    storage.removeItem = () => {
      throw new DOMException('denied', 'SecurityError');
    };

    expect(() => resetFeatureHints()).not.toThrow();
    expect(isFeatureHintSeen('automationModes')).toBe(false);
    expect(localStorage.getItem(FEATURE_HINTS_STORAGE_KEY)).toBe('[]');

    markFeatureHintSeen('automationModes');
    expect(isFeatureHintSeen('automationModes')).toBe(true);
  });

  it('falls back to the in-memory state when both removeItem and setItem throw on reset', () => {
    const storage = installLocalStorage();
    markFeatureHintSeen('automationModes');
    markFeatureHintSeen('takeComping');
    const originalSetItem = storage.setItem.bind(storage);
    const deny = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    storage.removeItem = deny;
    storage.setItem = deny;

    expect(() => resetFeatureHints()).not.toThrow();
    expect(isFeatureHintSeen('automationModes')).toBe(false);
    expect(isFeatureHintSeen('takeComping')).toBe(false);

    markFeatureHintSeen('automationModes');
    expect(isFeatureHintSeen('automationModes')).toBe(true);
    expect(isFeatureHintSeen('takeComping')).toBe(false);

    // 保存できるようになったら、古い既読を戻さずに今の既読だけを書く。
    storage.setItem = originalSetItem;
    markFeatureHintSeen('chordTemplates');
    expect(JSON.parse(localStorage.getItem(FEATURE_HINTS_STORAGE_KEY)!)).toEqual([
      'automationModes',
      'chordTemplates',
    ]);
    expect(isFeatureHintSeen('takeComping')).toBe(false);
  });

  it('does not resurrect an old seen flag when localStorage is unreachable only during reset', () => {
    markFeatureHintSeen('takeComping');
    expect(isFeatureHintSeen('takeComping')).toBe(true);
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    expect(() => resetFeatureHints()).not.toThrow();
    // アクセス復旧
    Object.defineProperty(globalThis, 'localStorage', descriptor);
    expect(isFeatureHintSeen('takeComping')).toBe(false);
  });

  it('keeps the seen flag in memory but skips storage writes when the storage fence is closed', () => {
    fenceRendererStorageWrites();
    markFeatureHintSeen('takeComping');
    expect(isFeatureHintSeen('takeComping')).toBe(true);
    expect(localStorage.getItem(FEATURE_HINTS_STORAGE_KEY)).toBeNull();
  });

  it('does not throw when localStorage is unavailable', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    expect(() => {
      render(<FeatureHint id="takeComping" />);
      fireEvent.click(screen.getByRole('button', { name: 'わかった（今後は表示しない）' }));
    }).not.toThrow();
    expect(isFeatureHintSeen('takeComping')).toBe(true);
  });
});

describe('FeatureHint single instance', () => {
  it('does not auto-open over a hint that is already open', () => {
    render(<FeatureHint id="chordTemplates" />);
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    render(<FeatureHint id="automationModes" />);
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(getActiveFeatureHintId()).toBe('chordTemplates');
    expect(screen.getByRole('button', { name: AUTO_LABEL }).getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  it('keeps at most one hint open when two auto-show hints mount together', () => {
    render(
      <>
        <FeatureHint id="automationModes" />
        <FeatureHint id="takeComping" />
      </>,
    );
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(getActiveFeatureHintId()).toBe('automationModes');
  });

  it('replaces the open hint when another ? is clicked', () => {
    render(
      <>
        <FeatureHint id="chordTemplates" />
        <FeatureHint id="punchRecording" />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    fireEvent.click(screen.getByRole('button', { name: 'パンチ録音のヒントを表示' }));
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'パンチ録音' })).toBeTruthy();
    expect(getActiveFeatureHintId()).toBe('punchRecording');
  });

  it('opens only the clicked instance when the same hint is rendered twice', () => {
    render(
      <>
        <FeatureHint id="mixerRouting" />
        <FeatureHint id="mixerRouting" />
      </>,
    );
    const [a, b] = screen.getAllByRole('button', { name: 'ミキサーの経路のヒントを表示' });
    fireEvent.click(b!);
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(a!.getAttribute('aria-expanded')).toBe('false');
    expect(b!.getAttribute('aria-expanded')).toBe('true');
  });

  it('releases the slot when the open hint unmounts', () => {
    const first = render(<FeatureHint id="takeComping" />);
    expect(getActiveFeatureHintId()).toBe('takeComping');
    first.unmount();
    expect(getActiveFeatureHintId()).toBeNull();
    render(<FeatureHint id="automationModes" />);
    expect(getActiveFeatureHintId()).toBe('automationModes');
    expect(screen.getByRole('button', { name: AUTO_LABEL }).getAttribute('aria-expanded')).toBe(
      'true',
    );
  });
});

describe('FeatureHint manual open placement', () => {
  it('focuses the panel only after the hidden state is released', () => {
    render(<FeatureHint id="chordTemplates" />);
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    let hiddenAtFocus: string | null = null;
    focusSpy.mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'region') hiddenAtFocus = this.style.visibility;
    });
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    const panel = screen.getByRole('region');
    const panelCalls = focusSpy.mock.contexts.filter((el) => el === panel);
    expect(panelCalls).toHaveLength(1);
    expect(hiddenAtFocus).toBe('');
    expect(panel.style.visibility).not.toBe('hidden');
    focusSpy.mockRestore();
  });

  it('clamps top into the viewport when neither side fits', () => {
    const heightSpy = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(200);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const isPanel = this.getAttribute('role') === 'region';
        return (isPanel
          ? { left: 0, top: 0, width: 200, height: 180, right: 200, bottom: 180 }
          : { left: 20, top: 100, width: 22, height: 22, right: 42, bottom: 122 }) as DOMRect;
      });
    render(<FeatureHint id="chordTemplates" />);
    fireEvent.click(screen.getByRole('button', { name: ON_DEMAND_LABEL }));
    const top = Number.parseFloat(screen.getByRole('region').style.top);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + 180).toBeLessThanOrEqual(200 - 8);
    heightSpy.mockRestore();
    rectSpy.mockRestore();
  });
});
