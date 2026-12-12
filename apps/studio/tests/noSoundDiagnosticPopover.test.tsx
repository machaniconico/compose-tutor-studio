// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { NoSoundDiagnosticPopover } from '../src/features/transport/NoSoundDiagnosticPopover';
import { buildNoSoundInput } from '../src/features/transport/diagnoseNoSound';
import { useStore } from '../src/state/store';
import { addStudioTrack } from '../src/state/trackActions';
import { startEmptyProject } from './startEmptyProject';

beforeEach(startEmptyProject);

const tracks = () => useStore.getState().project.tracks;
const check = (id: string) => document.querySelector<HTMLElement>(`[data-check="${id}"]`)!;
const trigger = () => screen.getByRole('button', { name: /音が出ないときの診断チェックリスト/ });

describe('NoSoundDiagnosticPopover', () => {
  it('closes on Escape and returns focus to the trigger', () => {
    render(<NoSoundDiagnosticPopover />);
    fireEvent.click(trigger());
    const dialog = screen.getByRole('dialog', { name: '音が出ないときのセルフ診断' });
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(dialog.id);

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('repairs master volume, mutes and solos, and turns each item to OK', () => {
    const master = tracks().find((t) => t.type === 'master')!;
    const sounds = tracks().filter((t) => t.type !== 'master');
    act(() => {
      useStore.getState().applyProjectChange((project) => ({
        ...project,
        tracks: project.tracks.map((t) =>
          t.id === master.id ? { ...t, volume: 0 } : t,
        ),
      }));
    });
    render(<NoSoundDiagnosticPopover />);
    fireEvent.click(trigger());

    // 中身が無い曲: 定番コード進行で鳴らせるようにする。
    fireEvent.click(screen.getByRole('button', { name: '定番コード進行を置く' }));
    expect(useStore.getState().project.chordTrack.length).toBeGreaterThan(0);
    expect(check('noNotesOrClipsInProject').textContent).toContain('OK');

    fireEvent.click(screen.getByRole('button', { name: 'マスター音量を標準に戻す' }));
    expect(tracks().find((t) => t.id === master.id)!.volume).toBe(1);
    expect(check('masterVolumeMutedOrZero').textContent).toContain('OK');

    act(() => sounds.forEach((t) => useStore.getState().toggleMute(t.id)));
    fireEvent.click(screen.getByRole('button', { name: 'すべてのミュートを解除' }));
    expect(tracks().filter((t) => t.type !== 'master').some((t) => t.mute)).toBe(false);
    expect(check('allAudibleTracksMuted').textContent).toContain('OK');

    const drum = tracks().find((t) => t.type === 'drum')!;
    act(() => useStore.getState().toggleSolo(drum.id));
    fireEvent.click(screen.getByRole('button', { name: 'すべてのソロを解除' }));
    expect(tracks().some((t) => t.solo)).toBe(false);
    expect(check('soloIsolatingEmptyTrack').textContent).toContain('OK');
    // 直したあとはパネルにフォーカスが残り、まだ開いている。
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });

  it('places starter chords without claiming to audition them', () => {
    render(<NoSoundDiagnosticPopover />);
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('button', { name: '定番コード進行を置く' }));
    expect(screen.getByRole('status').textContent).toBe(
      '定番コード進行を置きました。再生ボタンで音を確認してください。',
    );
    expect(useStore.getState().transport.phase).not.toBe('playing');
  });

  it('hides the starter chords repair without a chord track', () => {
    act(() => {
      useStore.getState().applyProjectChange((project) => ({
        ...project,
        tracks: project.tracks.map((t) =>
          t.role === 'learning.chords' ? { ...t, role: 'general' as const } : t,
        ),
      }));
    });
    render(<NoSoundDiagnosticPopover />);
    fireEvent.click(trigger());
    expect(check('noNotesOrClipsInProject').textContent).toContain('トラックを追加');
    expect(check('noNotesOrClipsInProject').querySelector('button')).toBeNull();
  });

  it('does not announce success when the chords could not be written', () => {
    const original = useStore.getState().applyProjectChange;
    render(<NoSoundDiagnosticPopover />);
    fireEvent.click(trigger());
    act(() => useStore.setState({ applyProjectChange: () => false }));
    try {
      fireEvent.click(screen.getByRole('button', { name: '定番コード進行を置く' }));
      expect(screen.getByRole('status').textContent).toBe('');
    } finally {
      act(() => useStore.setState({ applyProjectChange: original }));
    }
  });

  it('reads bus outputs and audible sends from the project routing', () => {
    const { project } = useStore.getState();
    const [first, second] = project.tracks.filter((t) => t.type !== 'master');
    const send = {
      id: 'on', sourceTrackId: second!.id, targetBusId: 'bus-a',
      position: 'post-fader' as const, gain: 0.5, enabled: true,
    };
    const input = buildNoSoundInput({
      ...project,
      audioRouting: {
        outputs: [{ sourceTrackId: first!.id, destination: { type: 'bus', trackId: 'bus-a' } }],
        sends: [
          send,
          { ...send, id: 'off', targetBusId: 'bus-b', enabled: false },
          { ...send, id: 'zero', targetBusId: 'bus-c', gain: 0 },
        ],
      },
    }, null);
    expect(input.tracks.find((t) => t.id === first!.id)!.outputBusId).toBe('bus-a');
    expect(input.tracks.find((t) => t.id === second!.id)!.sendBusIds).toEqual(['bus-a']);
    expect(input.hasChordTrack).toBe(true);
  });

  it('disables repairs while recording', () => {
    const drum = tracks().find((t) => t.type === 'drum')!;
    act(() => useStore.getState().toggleSolo(drum.id));
    act(() => useStore.setState({ midiRecordingActive: true }));
    render(<NoSoundDiagnosticPopover />);
    fireEvent.click(trigger());
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'すべてのソロを解除' });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(tracks().find((t) => t.id === drum.id)!.solo).toBe(true);
    act(() => useStore.setState({ midiRecordingActive: false }));
  });
  describe('repairs leave the instrument audible (Astra 2nd gate)', () => {
    // 定番コード進行を置き、音のあるトラックを返す。
    const setupSource = () => {
      render(<NoSoundDiagnosticPopover />);
      fireEvent.click(trigger());
      fireEvent.click(screen.getByRole('button', { name: '定番コード進行を置く' }));
      const { project } = useStore.getState();
      const source = buildNoSoundInput(project, null).tracks.find((t) => t.noteCount > 0)!;
      return source.id;
    };
    const patchTracks = (fn: (t: ReturnType<typeof tracks>[number]) => ReturnType<typeof tracks>[number]) =>
      // 壊れた値(NaN など)は通常の編集では入らないので、保存済みの曲を読んだ状態を直接作る。
      act(() => {
        const { project } = useStore.getState();
        useStore.setState({ project: { ...project, tracks: project.tracks.map(fn) } });
      });
    const fixAll = () => fireEvent.click(screen.getByRole('button', { name: 'すべてのミュートを解除' }));

    it('raises a quiet instrument (0.05) behind a quiet Bus (0.1) until it is heard', () => {
      const sourceId = setupSource();
      let busId = '';
      act(() => {
        const added = addStudioTrack({ kind: 'bus', name: 'バス' });
        if (!added.ok) throw new Error('bus was not added');
        busId = added.trackId;
      });
      act(() => {
        useStore.getState().applyProjectChange((project) => ({
          ...project,
          tracks: project.tracks.map((t) => {
            if (t.id === sourceId) return { ...t, volume: 0.05 };
            return t.id === busId ? { ...t, volume: 0.1 } : t;
          }),
          audioRouting: {
            ...project.audioRouting,
            // 各トラックの出力は 1 本ずつ。音のあるトラックだけをバス経由にする。
            outputs: project.audioRouting.outputs.map((route) => (route.sourceTrackId === sourceId
              ? { sourceTrackId: sourceId, destination: { type: 'bus' as const, trackId: busId } }
              : route)),
          },
        }));
      });
      expect(check('allAudibleTracksMuted').textContent).toContain('要対応');
      fixAll();
      const after = buildNoSoundInput(useStore.getState().project, null);
      expect(after.tracks.find((t) => t.id === sourceId)!.route?.reachesMaster).toBe(true);
      expect(check('allAudibleTracksMuted').textContent).toContain('OK');
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY])('restores a %s volume to the standard volume', (broken) => {
      const sourceId = setupSource();
      patchTracks((t) => (t.id === sourceId ? { ...t, volume: broken } : t));
      expect(check('allAudibleTracksMuted').textContent).toContain('要対応');
      fixAll();
      expect(tracks().find((t) => t.id === sourceId)!.volume).toBe(1);
      expect(check('allAudibleTracksMuted').textContent).toContain('OK');
    });

    it('raises a quiet instrument (0.05) under a quiet Master (0.1)', () => {
      const sourceId = setupSource();
      patchTracks((t) => {
        if (t.type === 'master') return { ...t, volume: 0.1 };
        return t.id === sourceId ? { ...t, volume: 0.05 } : t;
      });
      expect(check('allAudibleTracksMuted').textContent).toContain('要対応');
      fixAll();
      expect(tracks().find((t) => t.id === sourceId)!.volume).toBe(1);
      expect(check('allAudibleTracksMuted').textContent).toContain('OK');
      expect(check('masterVolumeMutedOrZero').textContent).toContain('OK');
    });

    it('keeps the normal volume of a muted track when unmuting it', () => {
      const sourceId = setupSource();
      patchTracks((t) => (t.id === sourceId ? { ...t, mute: true, volume: 0.5 } : t));
      fixAll();
      const fixed = tracks().find((t) => t.id === sourceId)!;
      expect(fixed.mute).toBe(false);
      expect(fixed.volume).toBe(0.5);
    });
  });
});
