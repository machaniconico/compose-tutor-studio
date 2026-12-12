// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import {
  getCommandDisabledReason,
  type CommandAvailabilityContext,
} from '../src/features/common/commandAvailability';
import { setUiPreferences } from '../src/state/uiPreferences';
import { useStore } from '../src/state/store';
import { installLocalStorage } from './localStorageStub';

beforeEach(() => {
  installLocalStorage();
  localStorage.setItem('cts.onboarded', '1');
});

async function run(query: string, title: RegExp) {
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const input = await screen.findByRole('searchbox', { name: '機能や用語を検索' }, { timeout: 5000 });
  fireEvent.change(input, { target: { value: query } });
  fireEvent.click(screen.getByRole('button', { name: title }));
}

const focusedInside = (key: string) =>
  document.querySelector(`[data-quick-target="${key}"]`)?.contains(document.activeElement);

describe('quick search commands in the app', () => {
  it('navigates to the score, lane, meter and assistant targets', async () => {
    render(<App />);
    const drum = useStore.getState().project.tracks.find((t) => t.type === 'drum')!;
    useStore.getState().selectTrack(drum.id);
    useStore.getState().setActiveView('arranger');

    await run('楽譜', /五線譜（楽譜ビュー）を開く/);
    const { editor, project } = useStore.getState();
    expect(editor.activeView).toBe('pianoRoll');
    expect(editor.pianoRollMode).toBe('score');
    expect(project.tracks.find((t) => t.id === editor.selectedTrackId)?.type).toBe('instrument');

    await run('強弱', /表現レーンを開く/);
    expect(useStore.getState().editor.pianoRollMode).toBe('roll');
    await waitFor(() => expect(focusedInside('controller-lane')).toBe(true));

    await run('音割れ', /周波数・音割れメーターを開く/);
    expect(useStore.getState().editor.spectrumOpen).toBe(true);
    await waitFor(() => expect(focusedInside('spectrum-meter')).toBe(true));

    await run('相談', /AI作曲コーチに相談する/);
    await waitFor(() => expect(focusedInside('llm-coach')).toBe(true), { timeout: 5000 });

    await run('鼻歌', /鼻歌からメロディを作る/);
    await waitFor(() => expect(focusedInside('hum-to-melody')).toBe(true));
  }, 20000);
});

describe('commands and controls while recording', () => {
  const ready: CommandAvailabilityContext = {
    canUndo: true,
    canRedo: true,
    hasChords: true,
    hasBassTarget: true,
    hasInstrumentTrack: true,
    hasMidiClip: true,
    projectOperationBusy: false,
    isRecording: false,
    isAudioRecording: false,
  };

  afterEach(() => {
    cleanup();
    act(() => useStore.setState({ midiRecordingActive: false }));
  });

  it('disables bass generation and progression placement with a reason', () => {
    for (const id of ['action:generateBass', 'action:applyProgression'] as const) {
      expect(getCommandDisabledReason(id, ready)).toBeNull();
      expect(getCommandDisabledReason(id, { ...ready, isRecording: true })).toMatch(/録音中/);
    }
  });

  it('matches the store: toggleLoop is disabled and a no-op during MIDI or audio recording', () => {
    const recordingStates = [
      { midiRecordingActive: true, audioRecordingOperationId: null },
      { midiRecordingActive: false, audioRecordingOperationId: 1 },
    ];
    try {
      expect(getCommandDisabledReason('action:toggleLoop', ready)).toBeNull();
      act(() => useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null }));
      const loopBefore = useStore.getState().transport.loopEnabled;
      act(() => useStore.getState().toggleLoop());
      expect(useStore.getState().transport.loopEnabled).toBe(!loopBefore);
      act(() => useStore.getState().toggleLoop());

      for (const state of recordingStates) {
        act(() => useStore.setState(state));
        const s = useStore.getState();
        expect(
          getCommandDisabledReason('action:toggleLoop', {
            ...ready,
            isRecording: s.audioRecordingOperationId !== null || s.midiRecordingActive,
          }),
        ).toBe('録音中はループを切り替えられません');
        const before = s.transport.loopEnabled;
        act(() => useStore.getState().toggleLoop());
        expect(useStore.getState().transport.loopEnabled).toBe(before);
      }
    } finally {
      act(() => useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null }));
    }
  });

  it('matches the store: toggleMetronome is disabled only during audio recording', () => {
    try {
      act(() => useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null }));
      expect(getCommandDisabledReason('action:toggleMetronome', ready)).toBeNull();

      // MIDI 録音中はストアも拒否しないので、無効化しない。
      act(() => useStore.setState({ midiRecordingActive: true }));
      expect(
        getCommandDisabledReason('action:toggleMetronome', { ...ready, isRecording: true }),
      ).toBeNull();
      const midiBefore = useStore.getState().transport.metronome;
      act(() => useStore.getState().toggleMetronome());
      expect(useStore.getState().transport.metronome).toBe(!midiBefore);
      act(() => useStore.getState().toggleMetronome());

      act(() => useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: 1 }));
      expect(
        getCommandDisabledReason('action:toggleMetronome', {
          ...ready,
          isRecording: true,
          isAudioRecording: true,
        }),
      ).toBe('録音中はメトロノームを切り替えられません');
      const audioBefore = useStore.getState().transport.metronome;
      act(() => useStore.getState().toggleMetronome());
      expect(useStore.getState().transport.metronome).toBe(audioBefore);
    } finally {
      act(() => useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null }));
    }
  });

  it('does not report success when the store rejects the change', async () => {
    render(<App />);
    const { applyProjectChange } = useStore.getState();
    try {
      await run('コード進行', /定番コード進行/);
      expect(screen.getByText(/定番のコード進行を置きました/)).toBeTruthy();
      await run('ベース', /ベースを自動生成/);
      expect(screen.getByText(/ベースを自動生成しました/)).toBeTruthy();
      cleanup();
      // 成功通知は共有ストアに残るので、拒否後は件数が増えないことを確認する。
      const successCount = () => screen.queryAllByText(/置きました|自動生成しました/).length;

      render(<App />);
      act(() => useStore.setState({ applyProjectChange: () => false }));
      const before = successCount();
      await run('コード進行', /定番コード進行/);
      expect(screen.getByText(/コード進行を置けませんでした/)).toBeTruthy();
      await run('ベース', /ベースを自動生成/);
      expect(screen.getByText(/ベースを生成できませんでした/)).toBeTruthy();
      expect(successCount()).toBe(before);
    } finally {
      act(() => useStore.setState({ applyProjectChange }));
    }
  }, 20000);

  it('locks punch toggle and range editing during MIDI recording', () => {
    setUiPreferences({ densityMode: 'standard' });
    act(() => {
      if (!useStore.getState().transport.punchEnabled) useStore.getState().togglePunch();
    });
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /ループとパンチの設定を開く/ }));
    const range = () => screen.getByRole('button', { name: /パンチ範囲を編集/ }) as HTMLButtonElement;
    expect(range().disabled).toBe(false);

    act(() => useStore.setState({ midiRecordingActive: true }));

    expect(range().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'パンチ' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTitle('パンチ録音を解除') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(range());
    expect(screen.queryByRole('dialog', { name: 'オートパンチ範囲' })).toBeNull();
  });
});
