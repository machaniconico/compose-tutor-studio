// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuickSearchDialog } from '../src/features/common/QuickSearchDialog';

describe('QuickSearchDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('filters features and executes the selected command with keyboard navigation', () => {
    const onClose = vi.fn();
    const onExecuteCommand = vi.fn();

    render(
      <QuickSearchDialog
        onClose={onClose}
        onExecuteCommand={onExecuteCommand}
      />,
    );

    const input = screen.getByLabelText('機能や用語を検索');
    fireEvent.change(input, { target: { value: 'ドラム' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onExecuteCommand).toHaveBeenCalledWith('view:drums');
  });

  it('switches to glossary tab, filters by category, and displays descriptions and tips', () => {
    render(
      <QuickSearchDialog
        onClose={vi.fn()}
        onExecuteCommand={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '用語辞書' }));
    fireEvent.click(screen.getByRole('button', { name: '編集・リズム' }));

    const input = screen.getByLabelText('機能や用語を検索');
    fireEvent.change(input, { target: { value: 'スウィング' } });

    expect(screen.getByText('スウィング')).toBeDefined();
    expect(screen.getByText(/裏拍のタイミングを少し後ろへずらし/)).toBeDefined();
  });
});
