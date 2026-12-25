// @vitest-environment jsdom
// R3-1 acceptance tests (orphan audio GC, UI). Written from the SPEC BEFORE the implementation; do not edit.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatAudioStorageSize,
  OrphanAudioCleanupSection,
} from '../../src/features/projectMenu/OrphanAudioCleanupSection';
import type {
  OrphanAudioGcExecution,
  OrphanAudioGcPreview,
  OrphanAudioGcRefusal,
  OrphanAudioGcRequest,
} from '../../src/platform/orphanAudioGc';
import { deferred } from './r3-1-orphan-audio-gc-helpers';

afterEach(cleanup);

const HEADING = '使われていない音声データの整理';
const INSPECT = '使われていない音声を調べる';
const DIALOG = '使われていない音声を消しますか？';
const DELETE = 'この 2 件を消す…';
const CONFIRM = '2 件を消す';
const UNEXPECTED = '予期しない問題が起きたため、整理を中止しました。';
const NATIVE =
  'このデスクトップ版では、この整理機能は使えません。音声データはそのまま安全に残ります。';

const CANDIDATES = [
  { checksumSha256: 'a'.repeat(64), byteLength: 1024 },
  { checksumSha256: 'b'.repeat(64), byteLength: 512 },
];

function readyPreview(
  candidates: typeof CANDIDATES = CANDIDATES,
): OrphanAudioGcPreview {
  return {
    status: 'ready',
    candidates,
    totalBytes: candidates.reduce((sum, c) => sum + c.byteLength, 0),
    storedCount: candidates.length,
    reachableStoredCount: 0,
  };
}

const DONE: OrphanAudioGcExecution = {
  status: 'completed',
  deleted: CANDIDATES,
  freedBytes: 1536,
  skippedChecksums: [],
  remainingOrphanCount: 0,
};

function mount(
  preview: () => Promise<OrphanAudioGcPreview> = async () => readyPreview(),
  execute: (request: OrphanAudioGcRequest) => Promise<OrphanAudioGcExecution> = async () => DONE,
) {
  const previewSpy = vi.fn(preview);
  const executeSpy = vi.fn(execute);
  const view = render(
    <OrphanAudioCleanupSection runtimeKind="web" preview={previewSpy} execute={executeSpy} />,
  );
  return { ...view, preview: previewSpy, execute: executeSpy, user: userEvent.setup() };
}

function button(name: string): HTMLButtonElement {
  return screen.getByRole('button', { name }) as HTMLButtonElement;
}

function text(): string {
  return document.body.textContent ?? '';
}

function roleText(role: 'status' | 'alert'): string {
  return screen
    .queryAllByRole(role)
    .map((element) => element.textContent ?? '')
    .join('\n');
}

async function openDialog(view: ReturnType<typeof mount>): Promise<HTMLElement> {
  await view.user.click(button(INSPECT));
  await view.user.click(await screen.findByRole('button', { name: DELETE }));
  return screen.findByRole('dialog', { name: DIALOG });
}

async function confirmDeletion(view: ReturnType<typeof mount>): Promise<void> {
  const dialog = await openDialog(view);
  await view.user.click(within(dialog).getByRole('button', { name: CONFIRM }));
}

describe('R3-1 I. cleanup section UI', () => {
  it('R3-1-AC-73 web renders the heading and the inspect button only', () => {
    const view = mount();
    expect(screen.getByRole('heading', { name: HEADING })).toBeTruthy();
    expect(button(INSPECT)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view.preview).not.toHaveBeenCalled();
  });

  it('R3-1-AC-74 native renders the explanation without buttons', () => {
    const preview = vi.fn(async () => readyPreview());
    render(<OrphanAudioCleanupSection runtimeKind="native" preview={preview} />);
    expect(text()).toContain(NATIVE);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(preview).not.toHaveBeenCalled();
  });

  it('R3-1-AC-75 shows progress while previewing', async () => {
    const view = mount(() => deferred<OrphanAudioGcPreview>().promise);
    const inspect = button(INSPECT);
    await view.user.click(inspect);
    await waitFor(() => expect(roleText('status')).toContain('調べています…'));
    expect(inspect.disabled).toBe(true);
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('true');
  });

  it('R3-1-AC-76 shows the preview result without executing', async () => {
    const view = mount();
    await view.user.click(button(INSPECT));
    expect(await screen.findByRole('button', { name: DELETE })).toBeTruthy();
    expect(text()).toContain('使われていない音声が 2 件（合計 1.5 KB）見つかりました。');
    expect(view.execute).not.toHaveBeenCalled();
  });

  it('R3-1-AC-77 shows the empty result', async () => {
    const view = mount(async () => readyPreview([]));
    await view.user.click(button(INSPECT));
    await waitFor(() => expect(text()).toContain('使われていない音声はありませんでした。'));
    expect(screen.queryByRole('button', { name: /件を消す/ })).toBeNull();
  });

  it('R3-1-AC-78 asks for confirmation with focus on cancel', async () => {
    const view = mount();
    const dialog = await openDialog(view);
    expect(dialog.textContent).toContain('消した音声は元に戻せません。');
    expect(dialog.textContent).toContain(
      'このアプリをほかのタブやウィンドウでも開いている場合は、先にそちらを閉じてください。',
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'キャンセル' })),
    );
    expect(view.execute).not.toHaveBeenCalled();
  });

  it('R3-1-AC-79 cancel and Escape close without executing', async () => {
    for (const method of ['cancel', 'escape'] as const) {
      const view = mount();
      const dialog = await openDialog(view);
      if (method === 'cancel') {
        await view.user.click(within(dialog).getByRole('button', { name: 'キャンセル' }));
      } else {
        await view.user.keyboard('{Escape}');
      }
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(view.execute).not.toHaveBeenCalled();
      expect(button(DELETE)).toBeTruthy();
      view.unmount();
    }
  });

  it('R3-1-AC-80 executes exactly once and cannot be dismissed while running', async () => {
    const view = mount(undefined, () => deferred<OrphanAudioGcExecution>().promise);
    const dialog = await openDialog(view);
    const cancel = within(dialog).getByRole('button', { name: 'キャンセル' }) as HTMLButtonElement;
    const confirm = within(dialog).getByRole('button', { name: CONFIRM }) as HTMLButtonElement;
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(view.execute).toHaveBeenCalledTimes(1);
    expect(view.execute).toHaveBeenCalledWith({
      confirmedChecksums: CANDIDATES.map((c) => c.checksumSha256),
    });
    await waitFor(() => expect(text()).toContain('消しています…'));
    expect(cancel.disabled).toBe(true);
    expect(confirm.disabled).toBe(true);
    await view.user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: DIALOG })).not.toBeNull();
  });

  it('R3-1-AC-81 reports the completed deletion', async () => {
    const view = mount();
    await confirmDeletion(view);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(roleText('status')).toContain('2 件（合計 1.5 KB）の音声データを消しました。'),
    );
    expect(screen.queryByRole('button', { name: /件を消す/ })).toBeNull();
  });

  it('R3-1-AC-82 mentions entries kept because they became used', async () => {
    const view = mount(undefined, async () => ({
      status: 'completed',
      deleted: [CANDIDATES[0]!],
      freedBytes: 1024,
      skippedChecksums: [CANDIDATES[1]!.checksumSha256],
      remainingOrphanCount: 0,
    }));
    await confirmDeletion(view);
    await waitFor(() =>
      expect(text()).toContain('1 件は、調べたあとに使われ始めたため残しました。'),
    );
  });

  it('R3-1-AC-83 shows refusal messages and allows retry', async () => {
    const cases: readonly [OrphanAudioGcRefusal, string][] = [
      [
        'other-tab-open',
        'このアプリがほかのタブやウィンドウでも開かれています。ほかを閉じてから、もう一度お試しください。',
      ],
      ['transport-active', '再生中は整理できません。再生を止めてからお試しください。'],
    ];
    for (const [reason, message] of cases) {
      const view = mount(async () => ({ status: 'refused', reason }));
      await view.user.click(button(INSPECT));
      await waitFor(() => expect(roleText('alert')).toContain(message));
      expect(button(INSPECT).disabled).toBe(false);
      await view.user.click(button(INSPECT));
      expect(view.preview).toHaveBeenCalledTimes(2);
      view.unmount();
    }
  });

  it('R3-1-AC-84 shows failure messages and recovers', async () => {
    const cases: readonly [OrphanAudioGcExecution, string][] = [
      [
        {
          status: 'failed',
          reason: 'concurrent-change',
          deleted: [CANDIDATES[0]!],
          freedBytes: 1024,
        },
        '途中で止めました。1 件',
      ],
      [
        { status: 'failed', reason: 'snapshot-inspection-incomplete', deleted: [], freedBytes: 0 },
        '何も消しませんでした',
      ],
    ];
    for (const [outcome, message] of cases) {
      const view = mount(undefined, async () => outcome);
      await confirmDeletion(view);
      await waitFor(() => expect(roleText('alert')).toContain(message));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(button(INSPECT).disabled).toBe(false);
      view.unmount();
    }
  });

  it('R3-1-AC-85 survives rejecting injected functions', async () => {
    const previewFailure = mount(async () => {
      throw new Error('preview rejected');
    });
    await previewFailure.user.click(button(INSPECT));
    await waitFor(() => expect(roleText('alert')).toContain(UNEXPECTED));
    expect(button(INSPECT).disabled).toBe(false);
    previewFailure.unmount();

    const executeFailure = mount(undefined, async () => {
      throw new Error('execute rejected');
    });
    await confirmDeletion(executeFailure);
    await waitFor(() => expect(roleText('alert')).toContain(UNEXPECTED));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button(INSPECT).disabled).toBe(false);
  });

  it('R3-1-AC-86 formats storage sizes', () => {
    expect(formatAudioStorageSize(0)).toBe('0 B');
    expect(formatAudioStorageSize(1023)).toBe('1023 B');
    expect(formatAudioStorageSize(1536)).toBe('1.5 KB');
    expect(formatAudioStorageSize(5_242_880)).toBe('5.0 MB');
    expect(formatAudioStorageSize(1_610_612_736)).toBe('1.5 GB');
  });

  it('R3-1-AC-87 is mounted in the asset pool tab and the pool stays read-only', async () => {
    const { ProjectMenuContent } = await import('../../src/features/projectMenu/ProjectMenuContent');
    const user = userEvent.setup();
    render(<ProjectMenuContent onDone={() => undefined} />);
    await user.click(screen.getByRole('tab', { name: '素材プール' }));
    expect(await screen.findByRole('heading', { name: HEADING })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /未使用素材を整理/ })).toBeNull();
  });
});
