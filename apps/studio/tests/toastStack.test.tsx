// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToastStack } from '../src/features/tutorial/ToastStack';
import {
  __resetBridgeForTest,
  dismissToast,
  getBridgeSnapshot,
  pushToast,
  subscribeBridge,
} from '../src/state/tutorialBridge';

afterEach(() => __resetBridgeForTest());

describe('ToastStack announcements', () => {
  it('announces failures assertively and confirmations politely', () => {
    pushToast('書き出しに失敗しました。', 'error');
    pushToast('書き出しました。', 'success');
    const html = renderToStaticMarkup(<ToastStack />);

    expect(html).toContain('role="alert"');
    expect(html).toContain('aria-live="assertive"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
  });
});

describe('ToastStack pause on hover / focus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  it('auto-dismisses an untouched toast after the TTL', () => {
    render(<ToastStack />);
    act(() => pushToast('保存しました。', 'success'));
    expect(screen.queryByText('保存しました。')).not.toBeNull();
    advance(4100);
    expect(screen.queryByText('保存しました。')).toBeNull();
  });

  it('keeps the toast while hovered and dismisses it with the remaining time after leaving', () => {
    render(<ToastStack />);
    act(() => pushToast('保存しました。', 'success'));
    const toast = screen.getByText('保存しました。').closest('.toast')!;

    advance(3000);
    fireEvent.mouseEnter(toast);
    advance(10_000);
    expect(screen.queryByText('保存しました。')).not.toBeNull();

    fireEvent.mouseLeave(toast);
    advance(900); // 残りは約 1000ms
    expect(screen.queryByText('保存しました。')).not.toBeNull();
    advance(200);
    expect(screen.queryByText('保存しました。')).toBeNull();
  });

  it('does not extend the remaining time when the system clock is moved backwards', () => {
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
    render(<ToastStack />);
    act(() => pushToast('保存しました。', 'success'));
    const toast = screen.getByText('保存しました。').closest('.toast')!;

    advance(1000);
    vi.setSystemTime(Date.now() - 3_600_000);
    fireEvent.mouseEnter(toast);
    fireEvent.mouseLeave(toast);
    advance(4100);
    expect(screen.queryByText('保存しました。')).toBeNull();
  });

  it('keeps the toast while focused and resumes after blur', () => {
    render(<ToastStack />);
    act(() => pushToast('取り込みました。', 'info'));
    const toast = screen.getByText('取り込みました。').closest('.toast')!;

    fireEvent.focus(toast);
    advance(10_000);
    expect(screen.queryByText('取り込みました。')).not.toBeNull();

    fireEvent.blur(toast);
    advance(4100);
    expect(screen.queryByText('取り込みました。')).toBeNull();
  });

  it('stays paused while either hover or focus remains', () => {
    render(<ToastStack />);
    act(() => pushToast('取り込みました。', 'info'));
    const toast = screen.getByText('取り込みました。').closest('.toast')!;

    fireEvent.mouseEnter(toast);
    fireEvent.focus(toast);
    fireEvent.mouseLeave(toast);
    advance(10_000);
    expect(screen.queryByText('取り込みました。')).not.toBeNull();

    fireEvent.blur(toast);
    advance(4100);
    expect(screen.queryByText('取り込みました。')).toBeNull();
  });

  it('resumes auto-dismiss when a hovered toast is unmounted and mounted again', () => {
    const first = render(<ToastStack />);
    act(() => pushToast('保存しました。', 'success'));
    advance(3000);
    fireEvent.mouseEnter(screen.getByText('保存しました。').closest('.toast')!);

    // ホバー中にアンマウント(mouseLeave は届かない)→ ポインター外で再マウント。
    first.unmount();
    render(<ToastStack />);
    expect(screen.queryByText('保存しました。')).not.toBeNull();
    advance(900); // 残りは約 1000ms
    expect(screen.queryByText('保存しました。')).not.toBeNull();
    advance(200);
    expect(screen.queryByText('保存しました。')).toBeNull();
  });
});

describe('dismissToast timers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels the auto-dismiss timer so listeners are not notified again', () => {
    pushToast('保存しました。', 'success');
    const id = getBridgeSnapshot().toasts[0]!.id;
    const listener = vi.fn();
    const unsubscribe = subscribeBridge(listener);
    dismissToast(id);
    const callsAtDismiss = listener.mock.calls.length;
    vi.advanceTimersByTime(4100);
    expect(listener.mock.calls.length).toBe(callsAtDismiss);
    expect(getBridgeSnapshot().toasts).toHaveLength(0);
    unsubscribe();
  });
});
