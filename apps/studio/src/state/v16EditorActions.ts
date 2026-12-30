import { liveLoopSession, loopBlockReason, type LoopSession } from './liveLoopSession';
import * as model from '@cts/project-model';
import { useStore, rememberMidiEdit, type StoreState, type MidiFocus } from './store';
import { action, v15Busy } from './v15EditorActions';

export const createExpressionMap = action(model.createExpressionMap);
export const upsertArticulation = action(model.upsertArticulation);
export const deleteArticulation = action(model.deleteArticulation);
export const deleteExpressionMap = action(model.deleteExpressionMap);
export const setNotesPerformance = action(model.setNotesPerformance);

export function midiBlockReason(s: StoreState) {
  if (s.audioRecordingOperationId !== null || s.midiRecordingActive || s.automationRecording.passActive)
    return '録音を終えるとテイクを編集できます。';
  if (v15Busy(s) || s.localDataErase.phase !== 'idle') return 'ほかの操作が終わってから編集してください。';
  return null;
}

export const staleMidiEdit = '内容が変わりました。テイクを選び直してください。';
export type MidiSnapshot = { project: model.Project; activation: string; takeId?: string };

type Input = { folderId?: string; clipId?: string; preferredClipId?: string; takeId?: string };
type Details = { folderId: string; takeId?: string; clipIds?: string[]; removedClipIds?: string[] };

function midiAction<I extends Input, T extends Details>(
  build: (p: model.Project, input: I, ids?: model.IdOptions) => model.V15Result<T>,
  message: string,
) {
  return (input: I, expected?: MidiSnapshot, ids?: model.IdOptions) => {
    const s = useStore.getState();
    const busy = midiBlockReason(s);
    if (busy) return { ok: false, code: 'operation-busy', message: busy } as const;
    const rejected = { ok: false, code: 'commit-rejected', message: staleMidiEdit } as const;
    const clipId = input.clipId ?? input.preferredClipId;
    const current = () => {
      const state = useStore.getState();
      return !midiBlockReason(state) && state.project === s.project &&
        state.saveState.activationId === s.saveState.activationId &&
        (!expected || (expected.project === state.project && expected.activation === state.saveState.activationId &&
          (clipId ? state.editor.selectedClipId === clipId : state.editor.selectedMidiTakeFolderId === input.folderId)));
    };
    if (!current()) return rejected;
    const result = action((p): model.V15Result<T> => {
      const candidate = build(p, input, ids);
      // A custom ID source can re-enter the store before adoption.
      return current() ? candidate : { ok: false, error: { code: 'invalid-project', message: staleMidiEdit } };
    })();
    if ('code' in result) {
      if (!current() || result.code === 'commit-rejected') return rejected;
      return result.code === 'invalid-comp-range'
        ? { ...result, message: '切り替え位置が近すぎます。開始と終了を範囲内で指定してください。' } : result;
    }
    if (!result.changed) return result;

    const project = useStore.getState().project;
    const old = s.project.midiTakeFolders.find(f => f.id === result.folderId);
    const folder = project.midiTakeFolders.find(f => f.id === result.folderId);
    const trackId = (folder ?? old)!.trackId;
    const origin = clipId ?? result.removedClipIds?.[0];
    const takeId = input.takeId ?? expected?.takeId;
    const before: MidiFocus = origin ? { trackId, clipId: origin } : { trackId, folderId: result.folderId, takeId };
    let after: MidiFocus;
    if (folder) {
      const index = old?.takes.findIndex(t => t.id === takeId) ?? -1;
      const next = result.takeId ?? takeId;
      after = { trackId, folderId: folder.id, takeId: !next || folder.takes.some(t => t.id === next)
        ? next : (folder.takes[index] ?? folder.takes[index - 1])?.id };
    } else {
      const items = [...project.midiTakeFolders, ...project.tracks.find(t => t.id === trackId)!.clips]
        .filter(item => item.trackId === trackId).sort((a,b) => a.startBeat - b.startBeat);
      const item = items.find(i => i.startBeat >= old!.startBeat) ?? items.at(-1);
      after = result.clipIds ? { trackId, clipId: result.clipIds[0] }
        : item && 'takes' in item ? { trackId, folderId: item.id } : { trackId, clipId: item?.id };
    }
    rememberMidiEdit(s.project, before, after, message + (result.playbackStopped ? ' 再生位置を保って再生を停止しました。' : ''));
    return result;
  };
}

export const groupMidiClipsIntoTakeFolder = midiAction(model.groupMidiClipsIntoTakeFolder, 'テイクにまとめました。');
export const addMidiClipToTakeFolder = midiAction(model.addMidiClipToTakeFolder, 'テイクに追加しました。');
export const duplicateMidiTake = midiAction(model.duplicateMidiTake, 'テイクを複製しました。');
export const selectMidiTake = midiAction(model.selectMidiTake, '全体に使うテイクを変更しました。');
export const paintMidiCompRange = midiAction(model.paintMidiCompRange, '選んだ範囲に使うテイクを変更しました。');
export const moveMidiCompBoundary = midiAction(model.moveMidiCompBoundary, '切り替え位置を変更しました。');
export const deleteUnusedMidiTake = midiAction(model.deleteUnusedMidiTake, '未採用のテイクを削除しました。');
export const flattenMidiTakeFolder = midiAction(model.flattenMidiTakeFolder, '通常のクリップに戻しました。');
export const deleteMidiTakeFolder = midiAction(model.deleteMidiTakeFolder, 'テイクフォルダを削除しました。');

export const addLiveLoopScene = action(model.addLiveLoopScene);
export const reorderLiveLoopScene = action(model.reorderLiveLoopScene);
export const updateLiveLoopScene = action(model.updateLiveLoopScene);
export const deleteLiveLoopScene = action(model.deleteLiveLoopScene);
export const setLiveLoopDefault = action(model.setLiveLoopDefault);
export const addLiveLoopAudio = action(model.addLiveLoopAudio);
export const copyClipToLiveLoop = action(model.copyClipToLiveLoop);
export const moveLiveLoopCell = action(model.moveLiveLoopCell);
export const duplicateLiveLoopCell = action(model.duplicateLiveLoopCell);
export const updateLiveLoopCell = action(model.updateLiveLoopCell);
export const deleteLiveLoopCell = action(model.deleteLiveLoopCell);

export function commitLiveLoops(take: model.LiveLoopTake, ids?: model.IdOptions, session: LoopSession = liveLoopSession()) {
  const rejected = { ok: false, message: '演奏と録音を停止し、曲が変わった場合は記録し直してください。' } as const;
  function current() {
    const s = useStore.getState();
    const view = session.getSnapshot();
    return !loopBlockReason(s) && !view.running && !view.armed && !view.stale && view.take === take &&
      s.project === take.project && s.saveState.activationId === take.activationId;
  }
  if (!current()) return rejected;
  const s = useStore.getState();
  const result = model.planLiveLoopCommit(s.project, take.activationId, take, ids);
  if (!result.ok) return { ok: false, ...result.error } as const;
  const clipId = result.clipIds[0]!;
  const { track } = model.findClip(result.project, clipId)!;
  if (!current() || !s.applyProjectChange(p => p === take.project && current() ? result.project : p)) return rejected;
  session.discard(take);
  const after = useStore.getState();
  if (after.saveState.activationId === take.activationId && after.past.at(-1) === s.project) {
    rememberMidiEdit(s.project, { trackId: s.editor.selectedTrackId ?? track.id, clipId: s.editor.selectedClipId ?? undefined },
      { trackId: track.id, clipId }, '演奏を曲に配置しました。1回で元に戻せます。');
  }
  return { ok: true, clipId } as const;
}
