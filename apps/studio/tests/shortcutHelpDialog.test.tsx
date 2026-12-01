// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ShortcutHelpDialog,
  formatShortcutKeys,
} from '../src/features/common/ShortcutHelpDialog';
import { KEYMAP } from '../src/features/common/keymap';

describe('ShortcutHelpDialog', () => {
  it('formats platform-specific modifier keys accurately', () => {
    const undo = KEYMAP.find((entry) => entry.scope === 'global' && entry.action === 'undo');
    expect(undo).toBeDefined();
    expect(formatShortcutKeys(undo!, true)).toBe('Cmd + Z');
    expect(formatShortcutKeys(undo!, false)).toBe('Ctrl + Z');
  });

  it('renders grouped shortcuts and closes via the close button', async () => {
    const onClose = vi.fn();
    render(<ShortcutHelpDialog onClose={onClose} />);

    expect(
      screen.getByRole('dialog', { name: 'キーボードショートカット一覧' }),
    ).toBeTruthy();
    expect(screen.getByText('全体・再生・保存')).toBeTruthy();
    expect(screen.getByText('ピアノロール編集')).toBeTruthy();
    expect(screen.getByText('再生/停止')).toBeTruthy();
    expect(screen.getByText('A〜L / W・E・T・Y・U')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
