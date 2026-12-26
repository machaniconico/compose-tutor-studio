import {
  expandSectionChain,
  flattenSectionChainToProject,
  MAX_PROJECT_LENGTH_BARS,
  resolveActiveChainSlice,
  validateProject,
  type ExpandedSectionSlice,
  type SectionChainStep,
  deleteSection,
  duplicateSection,
  moveSection,
  sectionBeatRange,
  type Project,
  type SectionEditResult,
} from '@cts/project-model';
import { runtimeAuditionBlockReason, startRuntimeAudition, stopRuntimeAudition } from '../audio/playback';
import { useStore } from './store';
import { pushToast } from './tutorialBridgeStore';

function hasClip(project: Project, clipId: string | null): boolean {
  if (!clipId) return false;
  return project.tracks.some((t) => t.clips.some((c) => c.id === clipId));
}

function hasTakeFolder(project: Project, folderId: string | null): boolean {
  if (!folderId) return false;
  return project.audioTakeFolders.some((f) => f.id === folderId);
}

type LoopUpdate =
  | { kind: 'keep' }
  | { kind: 'set'; startBeat: number; endBeat: number }
  | { kind: 'clear' };

function applySectionEdit(
  edit: (project: Project) => SectionEditResult,
  computeLoopUpdate?: (before: Project, after: Project, loopStart: number, loopEnd: number) => LoopUpdate,
): boolean {
  const store = useStore.getState();
  if (store.audioRecordingOperationId !== null || store.midiRecordingActive || store.automationRecording.ownership !== null) {
    pushToast('録音中はセクションを編集できません。録音を止めてから試してください。', 'error');
    return false;
  }
  if (store.projectOperationBusy || store.isProjectTransactionOpen()) {
    pushToast('ほかの操作が終わってから試してください。', 'error');
    return false;
  }
  const before = store.project;
  const { loopEnabled, loopStartBeat, loopEndBeat } = store.transport;
  const hadLoop = loopEnabled && loopEndBeat > loopStartBeat;

  const result = edit(before);
  if (!result.ok) {
    pushToast(result.reason, 'error');
    return false;
  }
  if (!store.applyProjectChange(() => result.project)) {
    pushToast('セクションを編集できませんでした。', 'error');
    return false;
  }

  const after = useStore.getState();
  if (!hasClip(after.project, after.editor.selectedClipId)) {
    after.selectClip(null);
    after.selectNotes([]);
  }
  if (!hasTakeFolder(after.project, after.editor.selectedTakeFolderId)) {
    after.selectTakeFolder(null);
  }

  if (hadLoop && computeLoopUpdate) {
    const update = computeLoopUpdate(before, after.project, loopStartBeat, loopEndBeat);
    if (update.kind === 'set') {
      after.setLoopRange(update.startBeat, update.endBeat);
    } else if (update.kind === 'clear' && after.transport.loopEnabled) {
      after.toggleLoop();
    }
  }
  return true;
}

/** Duplicate a section with its clips, chords, tempo/meter, take folders, and automation. */
export function duplicateSectionInSong(sectionId: string): boolean {
  return applySectionEdit(
    (project) => duplicateSection(project, sectionId),
    (before, _after, loopStart, loopEnd) => {
      const range = sectionBeatRange(before, sectionId);
      if (!range) return { kind: 'keep' };
      const length = range.endBeat - range.startBeat;
      if (loopStart >= range.endBeat) {
        return { kind: 'set', startBeat: loopStart + length, endBeat: loopEnd + length };
      }
      return { kind: 'keep' };
    },
  );
}

/** Swap a section with its previous (-1) or next (1) neighbor. */
export function moveSectionInSong(sectionId: string, direction: -1 | 1): boolean {
  return applySectionEdit(
    (project) => moveSection(project, sectionId, direction),
    (before, after, loopStart, loopEnd) => {
      const oldRange = sectionBeatRange(before, sectionId);
      const newRange = sectionBeatRange(after, sectionId);
      if (
        oldRange
        && newRange
        && loopStart === oldRange.startBeat
        && loopEnd === oldRange.endBeat
      ) {
        return { kind: 'set', startBeat: newRange.startBeat, endBeat: newRange.endBeat };
      }
      return { kind: 'keep' };
    },
  );
}

/** Delete a section along with its content; later bars move forward. */
export function deleteSectionFromSong(sectionId: string): boolean {
  return applySectionEdit(
    (project) => deleteSection(project, sectionId),
    (before, after, loopStart, loopEnd) => {
      const range = sectionBeatRange(before, sectionId);
      if (!range) return { kind: 'keep' };
      const length = range.endBeat - range.startBeat;
      const mapBeat = (b: number): number =>
        b <= range.startBeat
          ? b
          : b >= range.endBeat
            ? Math.max(0, b - length)
            : range.startBeat;
      const nextStart = Math.min(after.lengthBeats, mapBeat(loopStart));
      const nextEnd = Math.min(after.lengthBeats, mapBeat(loopEnd));
      if (nextEnd > nextStart) {
        return { kind: 'set', startBeat: nextStart, endBeat: nextEnd };
      }
      return { kind: 'clear' };
    },
  );
}

/** Loop the bars of a section (clamped to the song end) and turn loop on. */
export function loopSection(sectionId: string): boolean {
  const store = useStore.getState();
  const range = sectionBeatRange(store.project, sectionId);
  if (!range) return false;
  return store.setLoopRange(range.startBeat, range.endBeat);
}

export function chainLengthAuditionBlockReason(bars: number): string | null {
  if (!bars) return '試聴するセクションを再生順に追加してください。';
  if (bars > MAX_PROJECT_LENGTH_BARS) {
    return `再生順を ${MAX_PROJECT_LENGTH_BARS} 小節までに減らしてください。`;
  }
  return null;
}

export function auditionSectionChain(
  chain: readonly SectionChainStep[],
  onSlice: (slice: ExpandedSectionSlice | null) => void,
  onStop: () => void,
): (() => void) | null {
  const state = useStore.getState();
  const blocked = runtimeAuditionBlockReason(state);
  if (blocked) {
    pushToast(blocked, 'error');
    return null;
  }
  const slices = expandSectionChain(state.project, chain);
  const bars = slices.reduce((sum, slice) => sum + slice.lengthBars, 0);
  const lengthBlocked = chainLengthAuditionBlockReason(bars);
  if (lengthBlocked) {
    pushToast(lengthBlocked, 'error');
    return null;
  }
  const project = flattenSectionChainToProject(state.project, chain);
  if (!project) {
    pushToast('試聴できません。曲の長さや、区切りをまたぐ音やクリップを確認してください。', 'error');
    return null;
  }
  return startRuntimeAudition(project, beat => onSlice(resolveActiveChainSlice(slices, beat)), issue => {
    onStop();
    if (issue) pushToast(issue, 'error');
  });
}

export function flattenSectionChainInSong(chain: readonly SectionChainStep[]): boolean {
  stopRuntimeAudition();
  const applied = applySectionEdit((project) => {
    const candidate = flattenSectionChainToProject(project, chain);
    if (!candidate || !validateProject(candidate).valid) {
      return {
        ok: false, project, code: 'invalidResult',
        reason: '曲を展開できません。曲の長さや、区切りをまたぐ音やクリップを確認してください。',
      };
    }
    return { ok: true, project: candidate };
  }, () => ({ kind: 'clear' }));
  if (!applied) return false;
  const state = useStore.getState();
  if (state.transport.phase !== 'stopped') state.stop(true);
  pushToast('指定した順番で曲を展開しました。「元に戻す」で前の曲に戻せます。', 'success');
  return true;
}
