// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetRuntimeDiagnosticsForTest,
  recordRuntimeDiagnostic,
} from '../src/platform/runtimeDiagnostics';
import { DiagnosticsSupportSection } from '../src/features/projectMenu/ProjectMenuContent';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  __resetRuntimeDiagnosticsForTest();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  __resetRuntimeDiagnosticsForTest();
  vi.restoreAllMocks();
});

describe('DiagnosticsSupportSection', () => {
  it('displays recorded count and copies privacy-safe JSON report', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    recordRuntimeDiagnostic({ stage: 'render', error: new TypeError('secret-title-123') });

    act(() => {
      root.render(<DiagnosticsSupportSection />);
    });

    expect(container.textContent).toContain('1件記録');
    const copyBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === '診断ログをコピー',
    )!;
    expect(copyBtn).toBeTruthy();

    await act(async () => {
      copyBtn.click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(copied).toContain('"schemaVersion": 1');
    expect(copied).toContain('"stage": "render"');
    expect(copied).not.toContain('secret-title-123');
    expect(container.textContent).toContain('コピーしました');
  });
});
