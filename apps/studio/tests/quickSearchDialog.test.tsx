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

  it('lets the keyboard reach a disabled command, explains it, and never runs it', () => {
    const onClose = vi.fn();
    const onExecuteCommand = vi.fn();
    render(
      <QuickSearchDialog
        onClose={onClose}
        onExecuteCommand={onExecuteCommand}
        getDisabledReason={(id) => (id === 'action:undo' ? '理由のテキスト' : null)}
      />,
    );
    const input = screen.getByLabelText('機能や用語を検索');
    fireEvent.change(input, { target: { value: 'Redo' } });
    fireEvent.change(input, { target: { value: '' } });
    const undo = screen.getByRole('button', { name: /元に戻す（Undo）/ });
    const options = screen.getAllByRole('option');
    const undoIndex = options.findIndex((option) => option.contains(undo));
    for (let i = 0; i < undoIndex; i += 1) fireEvent.keyDown(input, { key: 'ArrowDown' });

    expect(options[undoIndex]!.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[undoIndex]!.id);
    expect(undo.getAttribute('aria-disabled')).toBe('true');
    expect(undo.hasAttribute('disabled')).toBe(false);
    expect(undo.textContent).toContain('現在使えません：理由のテキスト');

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(undo);
    expect(onClose).not.toHaveBeenCalled();
    expect(onExecuteCommand).not.toHaveBeenCalled();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'ignores the Enter that confirms IME conversion (%o)',
    (imeEvent) => {
      const onExecuteCommand = vi.fn();
      render(<QuickSearchDialog onClose={vi.fn()} onExecuteCommand={onExecuteCommand} />);
      const input = screen.getByLabelText('機能や用語を検索');
      fireEvent.change(input, { target: { value: 'ドラム' } });
      fireEvent.keyDown(input, { key: 'Enter', ...imeEvent });
      expect(onExecuteCommand).not.toHaveBeenCalled();
    },
  );
});
