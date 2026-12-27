// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject, midiClipNaturalPatternLength, PPQ, type NoteEvent, type Project } from '@cts/project-model';
import type { NoteEditOutcome } from '../src/state/noteEditActions';
import { collectGhostNotes } from '../src/features/pianoRoll/ghostNotes';
import { installLocalStorage } from './localStorageStub';

let useStore: typeof import('../src/state/store')['useStore'];
let tools: typeof import('../src/state/noteToolActions');
let PianoRoll: typeof import('../src/features/pianoRoll/PianoRoll')['PianoRoll'];

beforeAll(async () => {
  installLocalStorage();
  ({ useStore } = await import('../src/state/store'));
  tools = await import('../src/state/noteToolActions');
  ({ PianoRoll } = await import('../src/features/pianoRoll/PianoRoll'));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ids = ['a', 'b'];
const note = (id: string, pitch: number, start: number, duration: number, velocity = 90): NoteEvent =>
  ({ id, pitch, startBeat: start / PPQ, durationBeats: duration / PPQ, velocity });

function fixture(
  notes: NoteEvent[],
  { loop = false, lengthBeats = 8, parts = false, sameTrackPart = parts }: { loop?: boolean; lengthBeats?: number; parts?: boolean; sameTrackPart?: boolean } = {},
): Project {
  const base = createEmptyProject({ timeSignature: [3, 4] });
  const instruments = base.tracks.filter((track) => track.type === 'instrument');
  return {
    ...base,
    swing: 0,
    tracks: base.tracks.map((track) => {
      const index = instruments.indexOf(track);
      if (index === 0) return {
        ...track, name: '主旋律',
        clips: [
          { id: 'lead', trackId: track.id, type: 'midi', startBeat: 0, lengthBeats, loop, notes },
          ...(sameTrackPart ? [{
            id: 'lead-next', trackId: track.id, type: 'midi' as const, startBeat: 4, lengthBeats: 4, loop: false,
            notes: [note('next-1', 69, 0, 120)],
          }] : []),
        ],
      };
      if (parts && (index === 1 || index === 2)) {
        return {
          ...track, name: index === 1 ? '伴奏' : '低音',
          clips: [{
            id: index === 1 ? 'harmony' : 'bass', trackId: track.id, type: 'midi', startBeat: 0, lengthBeats: 8,
            loop: false, notes: [note('backing', index === 1 ? 67 : 48, 0, 120)],
          }],
        };
      }
      return { ...track, clips: [] };
    }),
  };
}

const melody = () => [note('a', 60, 121, 120, 70), note('b', 64, 361, 240, 100), note('c', 72, 960, 480)];
const chord = () => [note('a', 60, 120, 120), note('b', 64, 120, 180), note('c', 67, 120, 240)];
const notesOf = (project: Project) => project.tracks.flatMap((track) => track.clips).find((clip) => clip.id === 'lead')!.notes!;
const projectNow = () => useStore.getState().project;
const changedNotes = (result: NoteEditOutcome) => {
  if (!result.ok) throw new Error(result.reason);
  expect(result.changed).toBe(true);
  return notesOf(result.project);
};

function load(notes = melody(), options?: Parameters<typeof fixture>[1]) {
  const project = { ...fixture(notes, options), id: projectNow().id };
  useStore.setState((state) => ({
    project, past: [], future: [], audioRecordingOperationId: null, midiRecordingActive: false, projectOperationBusy: false,
    editor: { ...state.editor, activeView: 'pianoRoll', selectedClipId: 'lead', selectedNoteIds: ids, ghostNotes: false },
  }));
  return project;
}

describe('高度 MIDI 変換', () => {
  beforeEach(async () => {
    installLocalStorage();
    await useStore.getState().createNewProject('高度 MIDI 変換');
    load();
  });

  it('長さを 1 ティックに統一でき、指定長と同じ音には変更を加えない', () => {
    const project = projectNow();
    const result = changedNotes(tools.setFixedLengthInProject(project, 'lead', ids, 1));
    expect(result).toEqual([note('a', 60, 121, 1, 70), note('b', 64, 361, 1, 100), notesOf(project)[2]]);
    expect(result[2]).toBe(notesOf(project)[2]);
    expect(tools.setFixedLengthInProject(project, 'lead', ['a'], 120)).toMatchObject({
      ok: true, changed: false, message: expect.stringMatching(/すでに/),
    });
    for (const ticks of [0, -1, 1.5, NaN]) {
      expect(tools.setFixedLengthInProject(project, 'lead', ids, ticks)).toMatchObject({ ok: false, reason: expect.stringMatching(/整数/) });
    }
    expect(tools.setSelectedNotesFixedLength('lead', ids, 1 / 7)).toMatchObject({ ok: false });
  });

  it('先頭の音の位置を保って時間を 0.5 倍または 2 倍にする', () => {
    const project = projectNow();
    for (const [factor, expected] of [
      [0.5, [note('a', 60, 121, 60, 70), note('b', 64, 241, 120, 100)]],
      [2, [note('a', 60, 121, 240, 70), note('b', 64, 601, 480, 100)]],
    ] as const) {
      expect(changedNotes(tools.scaleNoteTimeInProject(project, 'lead', ['b', 'a'], factor)))
        .toEqual([...expected, notesOf(project)[2]]);
    }
  });

  it('ループ末尾の音を 74 ティックで分割しても周期は 524 ティックのままになる', () => {
    const project = fixture([note('a', 60, 44, 480)], { loop: true });
    const before = midiClipNaturalPatternLength(notesOf(project));
    const result = changedNotes(tools.splitNotesInProject(project, 'lead', ['a'], 74, () => 'a2'));
    expect(result).toEqual([note('a', 60, 44, 30), note('a2', 60, 74, 450)]);
    expect(before).toBe(524 / PPQ);
    expect(midiClipNaturalPatternLength(result)).toBe(before);
  });

  it('ループ末尾の和音を 30 ティックずらしても周期は 524 ティックのままになる', () => {
    const project = fixture([note('a', 60, 44, 480), note('b', 64, 44, 480)], { loop: true });
    const result = changedNotes(tools.strumNotesInProject(project, 'lead', ids, 30, 'up'));
    expect(result).toEqual([note('a', 60, 44, 480), note('b', 64, 74, 450)]);
    expect(midiClipNaturalPatternLength(result)).toBe(524 / PPQ);
  });

  it('非選択音のループ位置に丸め誤差があっても 9 ティックで分割できる', () => {
    const project = fixture([note('x', 64, 0, 120), note('a', 60, 1, 480)], { loop: true });
    for (const p of [project, { ...project, hiHatChoke: false }]) {
      expect(tools.splitNotesInProject(p, 'lead', ['a'], 9, () => 'a2')).toMatchObject({ ok: true, changed: true });
    }
  });

  it('非選択音のループ位置に丸め誤差があっても和音を 60 ティックずらせる', () => {
    const project = fixture([note('x', 72, 0, 120), note('a', 60, 14, 480), note('b', 64, 14, 480)], { loop: true });
    for (const p of [project, { ...project, hiHatChoke: false }]) {
      expect(tools.strumNotesInProject(p, 'lead', ['a', 'b'], 60, 'up')).toMatchObject({ ok: true, changed: true });
    }
  });

  it('非選択音が 0.4 ティックから始まるループでも分割とストラムができる', () => {
    const melody = {
      ...fixture([note('x', 64, 0.4, 120), note('a', 60, 1, 480)], { loop: true }),
      hiHatChoke: false,
    };
    const chord = {
      ...fixture([note('x', 72, 0.4, 120), note('a', 60, 14, 480), note('b', 64, 14, 480)], { loop: true }),
      hiHatChoke: false,
    };
    expect(tools.splitNotesInProject(melody, 'lead', ['a'], 9, () => 'a2')).toMatchObject({ ok: true, changed: true });
    expect(tools.strumNotesInProject(chord, 'lead', ['a', 'b'], 60, 'up')).toMatchObject({ ok: true, changed: true });
  });

  it('600 拍のループで非選択音の位置に丸め誤差があっても 9 ティックで分割できる', () => {
    const project = {
      ...fixture([note('x', 64, 0, 120), note('a', 60, 1, 480)], { loop: true, lengthBeats: 600 }),
      lengthBars: 200,
      lengthBeats: 600,
      hiHatChoke: false,
    };
    expect(tools.splitNotesInProject(project, 'lead', ['a'], 9, () => 'a2')).toMatchObject({ ok: true, changed: true });
  });

  it('600 拍のループ末尾で非選択音が切り詰められても 9 ティックで分割できる', () => {
    const p = {
      ...fixture([note('x', 64, 0, 480), note('a', 60, 1, 480)], { loop: true, lengthBeats: 600 }),
      lengthBars: 200,
      lengthBeats: 600,
      hiHatChoke: false,
    };
    expect(tools.splitNotesInProject(p, 'lead', ['a'], 9, () => 'a2')).toMatchObject({ ok: true });
  });

  it('480 ティックがクリップに収まっても曲の終わりが 479.6 ティックなら拒否する', () => {
    const project = { ...fixture([note('a', 60, 0, 240)], { lengthBeats: 1 }), lengthBeats: 479.6 / PPQ };
    expect(tools.setFixedLengthInProject(project, 'lead', ['a'], 480))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/曲の終わりを超える/) });
  });

  it('固定長でループ周期が 1 ティック未満だけ変わる場合も拒否する', () => {
    const project = fixture([note('a', 60, 0, 480.4)], { loop: true });
    expect(tools.setFixedLengthInProject(project, 'lead', ['a'], 480))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/ループの長さ/) });
  });

  it('8 拍のループで周期が 5e-13 拍だけ延びて繰り返しが減る固定長変更を拒否する', () => {
    const project = fixture([note('a', 60, 0, (1 - 5e-13) * PPQ)], { loop: true });
    expect(tools.setFixedLengthInProject(project, 'lead', ['a'], 480))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/ループの長さ/) });
  });

  it('480 ティックへの固定はクリップの終わりが 479.6 ティックなら拒否し、480 なら許可する', () => {
    const notes = [note('a', 60, 0, 240)];
    const short = fixture(notes, { lengthBeats: 479.6 / PPQ });
    expect(tools.setFixedLengthInProject(short, 'lead', ['a'], 480))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/クリップの終わりを超える/) });
    const exact = fixture(notes, { lengthBeats: 480 / PPQ });
    expect(changedNotes(tools.setFixedLengthInProject(exact, 'lead', ['a'], 480)))
      .toEqual([note('a', 60, 0, 480)]);
  });

  it.each([
    [note('b', 64, 362, 240), /目盛り/],
    [note('b', 64, 361, 241), /目盛り/],
    [note('b', 64, 361, 1), /1 ティック未満/],
  ])('0.5 倍で端数または 1 ティック未満になる場合は全体を拒否する', (last, reason) => {
    const project = load([melody()[0]!, last]);
    expect(tools.scaleSelectedNotesTime('lead', ids, 0.5)).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
    expect(projectNow()).toBe(project);
    expect(useStore.getState().past).toHaveLength(0);
  });

  it('各音の終わりを基準に選択範囲内で反転し、長さ・高さ・強さを保つ', () => {
    const project = projectNow();
    expect(changedNotes(tools.reverseNotesInProject(project, 'lead', ids)))
      .toEqual([note('a', 60, 481, 120, 70), note('b', 64, 121, 240, 100), notesOf(project)[2]]);
    expect(tools.reverseNotesInProject(project, 'lead', ['a'])).toMatchObject({ ok: true, changed: false });
    expect(tools.reverseNotesInProject(fixture([note('a', 60, 120, 120), note('b', 64, 120, 120)]), 'lead', ids))
      .toMatchObject({ ok: true, changed: false, message: expect.stringMatching(/変わりません/) });
  });

  it('選択した最高音・最低音を軸に、MIDI 音域の両端も含めて高さを反転する', () => {
    const project = fixture(
      [note('a', 0, 0, 120), note('b', 127, 240, 120), note('c', 40, 480, 120), note('d', 90, 720, 120)],
      { loop: true },
    );
    expect(changedNotes(tools.invertNotesPitchInProject(project, 'lead', ['a', 'b', 'c'])).map((n) => n.pitch))
      .toEqual([127, 0, 87, 90]);
    expect(tools.invertNotesPitchInProject(fixture([note('a', 60, 0, 120), note('b', 60, 240, 120)]), 'lead', ids))
      .toMatchObject({ ok: true, changed: false, message: expect.stringMatching(/同じ高さ/) });
  });

  it.each([
    ['up', 120, [0, 120, 240], [120, 180, 241]],
    ['down', 1, [2, 1, 0], [120, 180, 241]],
  ] as const)('ストラム %s は指定の順にずらし、各音の終わりと単独音を保つ', (direction, step, offsets, ends) => {
    const notes = [...chord(), note('d', 72, 960, 120), note('e', 62, 480, 240), note('f', 65, 480, 240)];
    notes[2] = note('c', 67, 120, 241);
    const project = fixture(notes, { loop: true });
    const result = changedNotes(tools.strumNotesInProject(project, 'lead', ['c', 'd', 'b', 'a', 'e', 'f'], step, direction));
    expect(result.slice(0, 3)).toEqual(notes.slice(0, 3).map((n, index) =>
      note(n.id, n.pitch, 120 + offsets[index]!, ends[index]! - offsets[index]!)));
    expect(result[3]).toBe(notes[3]);
    expect(result.slice(4)).toEqual(direction === 'up'
      ? [notes[4], note('f', 65, 480 + step, 240 - step)]
      : [note('e', 62, 480 + step, 240 - step), notes[5]]);
  });

  it('ストラムはずれ幅が範囲外、和音がない、または音が短すぎるときに理由を返す', () => {
    for (const step of [0, 121, 15.5]) {
      expect(tools.strumNotesInProject(fixture(chord()), 'lead', ids, step, 'up'))
        .toMatchObject({ ok: false, reason: expect.stringMatching(/1〜120/) });
    }
    expect(tools.strumNotesInProject(projectNow(), 'lead', ids, 15, 'up'))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/同じ位置/) });
    const project = load(chord());
    expect(tools.strumSelectedNotes('lead', ['a', 'b', 'c'], 120, 'up'))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/短すぎる/) });
    expect(projectNow()).toBe(project);
    expect(useStore.getState().past).toHaveLength(0);
  });

  it.each([
    ['長さ', () => tools.setSelectedNotesFixedLength('lead', ids, 0.25)],
    ['倍速', () => tools.scaleSelectedNotesTime('lead', ids, 0.5)],
    ['並び', () => tools.reverseSelectedNotes('lead', ids)],
    ['高さ', () => tools.invertSelectedNotesPitch('lead', ids)],
    ['ストラム', () => tools.strumSelectedNotes('lead', ids, 30, 'down')],
  ] as const)('%s は未選択音を保ち、Undo 1 回で元のノートに戻る', (name, run) => {
    const project = load(name === 'ストラム' ? chord() : melody());
    expect(run()).toMatchObject({ ok: true, changed: true, noteIds: ids });
    expect(notesOf(projectNow())[2]).toBe(notesOf(project)[2]);
    expect(useStore.getState().past).toHaveLength(1);
    useStore.getState().undo();
    expect(notesOf(projectNow())).toEqual(notesOf(project));
    expect(useStore.getState().past).toHaveLength(0);
  });

  it('ループ周期の変化、クリップの終端超過、同じ高さの重なりを理由付きで拒否する', () => {
    const loop = load(melody().slice(0, 2), { loop: true });
    for (const result of [
      tools.setSelectedNotesFixedLength('lead', ids, 1),
      tools.scaleSelectedNotesTime('lead', ids, 2),
    ]) expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/ループの長さ/) });
    expect(projectNow()).toBe(loop);
    expect(useStore.getState().past).toHaveLength(0);

    expect(tools.setFixedLengthInProject(loop, 'lead', ids, 8 * PPQ))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/クリップの終わり/) });

    const overlap = load([...melody(), note('other', 64, 121, 120)]);
    expect(tools.invertSelectedNotesPitch('lead', ids)).toMatchObject({ ok: false, reason: expect.stringMatching(/重なって/) });
    expect(projectNow()).toBe(overlap);
    expect(useStore.getState().past).toHaveLength(0);
    expect(tools.setFixedLengthInProject(overlap, 'lead', ['other'], 600))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/重なって/) });
    const timingOverlap = fixture([...melody(), note('other', 64, 121, 121)]);
    expect(tools.reverseNotesInProject(timingOverlap, 'lead', ids))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/重なって/) });
    expect(tools.scaleNoteTimeInProject(timingOverlap, 'lead', ids, 0.5))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/重なって/) });
    const swungChord = {
      ...fixture([note('a', 60, 0, 180), note('b', 64, 0, 180), note('c', 64, 180, 120)]),
      swing: 50,
    };
    expect(tools.strumNotesInProject(swungChord, 'lead', ids, 120, 'up'))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/重なって/) });
  });

  it('変更なし・録音中・トランザクション中に履歴を追加しない', () => {
    const project = projectNow();
    expect(tools.setSelectedNotesFixedLength('lead', ['a'], 0.25)).toMatchObject({ ok: true, changed: false });
    useStore.setState({ midiRecordingActive: true });
    expect(tools.invertSelectedNotesPitch('lead', ids)).toMatchObject({ ok: false, reason: expect.stringMatching(/録音中/) });
    useStore.setState({ midiRecordingActive: false });
    const token = {};
    expect(useStore.getState().beginProjectTransaction(token, 1)).toBe(true);
    try {
      expect(tools.reverseSelectedNotes('lead', ids)).toMatchObject({ ok: false, reason: expect.stringMatching(/ほかの操作/) });
    } finally {
      useStore.getState().cancelProjectTransaction(token);
    }
    expect(projectNow()).toBe(project);
    expect(useStore.getState().past).toHaveLength(0);
  });
});

describe('ピアノロールのパート切替と高度変換', () => {
  beforeEach(async () => {
    installLocalStorage();
    await act(async () => {
      await useStore.getState().createNewProject('パート編集');
      load(melody(), { parts: true });
    });
  });

  const partPicker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: '編集する MIDI パート' });
  const ghostPicker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'ゴースト表示パート' });

  it('全パートを表示し、クリップを切り替えても曲や履歴を変更しない', () => {
    const project = projectNow();
    const original = useStore.getState().selectClip;
    const selectClip = vi.fn(original);
    act(() => useStore.setState({ selectClip }));
    try {
      render(<PianoRoll />);
      expect([...partPicker().options].map((option) => option.text)).toEqual([
        '主旋律 / Clip 1 (1小節〜)', '主旋律 / Clip 2 (2小節〜)', '伴奏 / Clip 1 (1小節〜)', '低音 / Clip 1 (1小節〜)',
      ]);
      fireEvent.change(partPicker(), { target: { value: 'harmony' } });
      expect(selectClip).toHaveBeenCalledExactlyOnceWith('harmony');
      expect(partPicker().value).toBe('harmony');
      expect(screen.getByRole('button', { name: /^G4。開始/ })).toBeDefined();
      expect(useStore.getState().editor.selectedNoteIds).toEqual([]);
      expect(useStore.getState().editor.activeView).toBe('pianoRoll');
      expect(projectNow()).toBe(project);
      expect(useStore.getState().past).toHaveLength(0);
    } finally {
      act(() => useStore.setState({ selectClip: original }));
    }
  });

  it('選べるパートが 1 つでも表示し、パートが未選択なら選べる', () => {
    act(() => { load(); });
    render(<PianoRoll />);
    expect(partPicker().disabled).toBe(true);
    act(() => useStore.getState().selectClip(null));
    expect(partPicker().disabled).toBe(false);
    fireEvent.change(partPicker(), { target: { value: 'lead' } });
    expect(partPicker().value).toBe('lead');
    expect(partPicker().disabled).toBe(true);
  });

  it('録音中とトランザクション中は切り替えを無効にする', () => {
    render(<PianoRoll />);
    for (const patch of [{ midiRecordingActive: true }, { audioRecordingOperationId: 1 }, { projectOperationBusy: true }]) {
      act(() => useStore.setState(patch));
      expect(partPicker().disabled).toBe(true);
      fireEvent.change(partPicker(), { target: { value: 'harmony' } });
      expect(useStore.getState().editor.selectedClipId).toBe('lead');
      act(() => useStore.setState({ midiRecordingActive: false, audioRecordingOperationId: null, projectOperationBusy: false }));
    }
    expect(partPicker().disabled).toBe(false);
    const token = {};
    act(() => { useStore.getState().beginProjectTransaction(token, 1); });
    try {
      expect(partPicker().disabled).toBe(true);
      fireEvent.change(partPicker(), { target: { value: 'harmony' } });
      expect(useStore.getState().editor.selectedClipId).toBe('lead');
    } finally {
      act(() => { useStore.getState().commitProjectTransaction(token); });
    }
    expect(partPicker().disabled).toBe(false);
  });

  it('高度変換から指定した長さとストラム設定を使い、適用・拒否を読み上げる', () => {
    act(() => { load(chord()); });
    render(<PianoRoll />);
    fireEvent.click(screen.getByRole('button', { name: 'ゆらぎ…' }));
    const group = within(screen.getByRole('group', { name: '高度変換' }));
    const length = group.getByRole('combobox', { name: 'そろえる音の長さ' });
    expect(within(length).getAllByRole('option').map((option) => option.textContent)).toEqual(['1/16', '1/8', '1/4', '1/2', '4拍']);
    fireEvent.change(length, { target: { value: '4' } });
    fireEvent.click(group.getByRole('button', { name: '長さをそろえる' }));
    expect(notesOf(projectNow()).map((n) => n.durationBeats)).toEqual([4, 4, 0.5]);
    fireEvent.change(length, { target: { value: '2' } });
    fireEvent.click(group.getByRole('button', { name: '長さをそろえる' }));
    expect(notesOf(projectNow()).map((n) => n.durationBeats)).toEqual([1, 1, 0.5]);
    expect(screen.getByRole('status').textContent).toMatch(/そろえました/);
    fireEvent.change(group.getByRole('combobox', { name: 'ストラムのずれ幅' }), { target: { value: '60' } });
    fireEvent.change(group.getByRole('combobox', { name: 'ストラムの方向' }), { target: { value: 'down' } });
    fireEvent.click(group.getByRole('button', { name: '和音をずらす' }));
    expect(notesOf(projectNow()).map((n) => n.startBeat)).toEqual([180 / PPQ, 120 / PPQ, 120 / PPQ]);
    expect(screen.getByRole('status').textContent).toMatch(/ずらしました/);
    fireEvent.click(group.getByRole('button', { name: '和音をずらす' }));
    expect(screen.getByRole('status').textContent).toMatch(/同じ位置/);
    const controls = [...group.getAllByRole<HTMLButtonElement>('button'), ...group.getAllByRole<HTMLSelectElement>('combobox')];
    act(() => useStore.setState({ midiRecordingActive: true }));
    expect(controls.every((control) => control.disabled)).toBe(true);
    act(() => {
      useStore.setState({ midiRecordingActive: false });
      useStore.getState().selectNotes([]);
    });
    expect(controls.every((control) => control.disabled)).toBe(true);
  });

  it('フィルターを省略すると同じトラックの別クリップもゴースト表示に含める', () => {
    const project = projectNow();
    const viewedTrack = project.tracks.find((track) => track.name === '主旋律')!;
    expect(collectGhostNotes(project, 'lead', 0, 8, 0, 127).map((entry) => entry.pitch)).toEqual([69, 67, 48]);
    expect(collectGhostNotes(project, 'lead', 0, 8, 0, 127, undefined, null).map((entry) => entry.pitch)).toEqual([69, 67, 48]);
    expect(collectGhostNotes(project, 'lead', 0, 8, 0, 127, undefined, viewedTrack.id).map((entry) => entry.pitch)).toEqual([69]);
    render(<PianoRoll />);
    fireEvent.click(screen.getByRole('checkbox', { name: /^ゴースト/ }));
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(3);
    fireEvent.change(ghostPicker(), { target: { value: viewedTrack.id } });
    expect(ghostPicker().value).toBe(viewedTrack.id);
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(1);
  });

  it('比較パートを絞り込み、削除やプロジェクト切替で全パートに戻す', () => {
    act(() => { load(melody(), { parts: true, sameTrackPart: false }); });
    const project = projectNow();
    const harmony = project.tracks.find((track) => track.name === '伴奏')!;
    const bass = project.tracks.find((track) => track.name === '低音')!;
    expect(collectGhostNotes(project, 'lead', 0, 8, 0, 127, undefined, harmony.id).map((entry) => entry.pitch)).toEqual([67]);
    expect(collectGhostNotes(project, 'lead', 0, 8, 0, 127, undefined, null).map((entry) => entry.pitch)).toEqual([67, 48]);
    render(<PianoRoll />);
    expect(screen.queryByLabelText('ゴースト表示パート')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /^ゴースト/ }));
    expect([...ghostPicker().options].map((option) => option.value)).toEqual(['', harmony.id, bass.id]);
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(2);
    fireEvent.change(ghostPicker(), { target: { value: harmony.id } });
    const [ghost] = screen.getAllByTestId('ghost-note');
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(1);
    expect(ghost?.getAttribute('aria-hidden')).toBe('true');
    expect(projectNow()).toBe(project);
    act(() => useStore.setState({ project: { ...project, tracks: project.tracks.filter((track) => track !== harmony) } }));
    expect(ghostPicker().value).toBe('');
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(1);
    fireEvent.change(ghostPicker(), { target: { value: bass.id } });
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(1);
    act(() => useStore.setState({ project: { ...project, id: 'different-project' } }));
    expect(ghostPicker().value).toBe('');
    expect(screen.getAllByTestId('ghost-note')).toHaveLength(2);
    act(() => useStore.setState({ project: { ...project, tracks: project.tracks.filter((track) => track !== harmony && track !== bass) } }));
    expect(screen.queryByLabelText('ゴースト表示パート')).toBeNull();
  });
});
