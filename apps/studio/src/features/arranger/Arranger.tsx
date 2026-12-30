import { consumeFlattenFocus } from '../../state/compingActions';
import { SectionChainEditor } from './SectionChainEditor';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AudioClip,
  AudioTakeFolder,
  MidiTakeFolder,
  Clip,
  MusicalTimeIndex,
  Section,
  Track,
} from '@cts/project-model';
import {
  isMidiTakeCandidate,
  addSection,
  barToBeatAt,
  beatToBarPosition,
  compileMusicalTime,
  duplicateClip,
  beatTick,
  PPQ,
  resizeClip,
  setMidiClipLoop,
  unlinkClip,
  updateSection,
} from '@cts/project-model';
import { trackSelectionControlId } from '../tracklist/trackPresentation';
import { addMidiClipToTakeFolder, groupMidiClipsIntoTakeFolder, midiBlockReason, staleMidiEdit } from '../../state/v16EditorActions';
import { consumeMidiFocus, useStore } from '../../state/store';
import {
  deleteSectionFromSong,
  duplicateSectionInSong,
  loopSection,
  moveSectionInSong,
} from '../../state/sectionActions';
import { pxPerBeat } from '../timeline';
import { AudioClipEditor, audioBarNumberToBeat, beatAsBarNumber, parseAudioNumericDraft } from './AudioClipEditor';
import { AudioClipWaveform } from './AudioClipWaveform';
import { audioAssetStatusLabel } from '../audioTrack/audioAssetPresentation';

/**
 * Section types with Japanese labels and a one-line description.
 * Descriptions explain song-structure terms independent of difficulty mode.
 */
const SECTION_TYPES: { type: Section['type']; label: string; description: string }[] = [
  { type: 'intro', label: 'イントロ', description: '曲の入り口。歌や主旋律が始まる前に雰囲気を作る部分' },
  { type: 'verse', label: 'Aメロ', description: '歌い出し。曲のテーマを落ち着いて聞かせる部分' },
  { type: 'preChorus', label: 'Bメロ', description: 'サビへつなぐ部分。少しずつ盛り上げていく' },
  { type: 'chorus', label: 'サビ', description: '曲の一番盛り上がる部分' },
  { type: 'bridge', label: 'ブリッジ', description: '雰囲気を変えて、曲に変化をつける部分' },
  { type: 'outro', label: 'アウトロ', description: '曲の終わり。音を減らして締めくくる部分' },
];

function typeLabel(type: Section['type']): string {
  return SECTION_TYPES.find((t) => t.type === type)?.label ?? type;
}

function typeDescription(type: Section['type']): string {
  return SECTION_TYPES.find((t) => t.type === type)?.description ?? '';
}

function normalizedProjectBars(maxBars: number): number {
  return Number.isFinite(maxBars) ? Math.max(1, Math.floor(maxBars)) : 1;
}

function integerInputValue(value: string | number, fallback: number): number {
  if (value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function locateClip(
  tracks: readonly Track[],
  clipId: string | null,
): { track: Track; clip: Clip } | null {
  if (!clipId) return null;
  for (const track of tracks) {
    const clip = track.clips.find((candidate) => candidate.id === clipId);
    if (clip) return { track, clip };
  }
  return null;
}

function beatAtBarNumber(musicalTime: MusicalTimeIndex, barNumber: number): number {
  const bar = Math.floor(barNumber);
  const fraction = barNumber - bar;
  const barStart = barToBeatAt(musicalTime, bar);
  if (fraction === 0) return barStart;
  const barEnd = barToBeatAt(musicalTime, bar + 1);
  return barStart + (barEnd - barStart) * fraction;
}

function conciseBeat(beat: number): string {
  return Number(beat.toFixed(3)).toString();
}

export type ClipBarRange = Readonly<{
  startBeat: number;
  lengthBeats: number;
}>;

/** Convert whole or fractional bar drafts without calling the integer-only bar API incorrectly. */
export function clipBarRangeToBeats(
  musicalTime: MusicalTimeIndex,
  startBar: number,
  lengthBars: number,
): ClipBarRange | null {
  const endBar = startBar + lengthBars;
  if (
    !Number.isFinite(startBar)
    || startBar < 0
    || startBar > Number.MAX_SAFE_INTEGER
    || !Number.isFinite(lengthBars)
    || lengthBars <= 0
    || !Number.isFinite(endBar)
    || endBar > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  const startBeat = beatAtBarNumber(musicalTime, startBar);
  const endBeat = beatAtBarNumber(musicalTime, endBar);
  if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || endBeat <= startBeat) return null;
  return { startBeat, lengthBeats: endBeat - startBeat };
}

export type ClipNotice =
  | {
      kind: 'error';
      message: string;
    }
  | {
      kind: 'status';
      message: string;
      expected:
        | { operation: 'duplicate'; clipId: string }
        | { operation: 'split'; clipId: string }
        | { operation: 'unlink'; clipId: string }
        | { operation: 'resize'; clipId: string; startBeat: number; lengthBeats: number }
        | { operation: 'loop'; clipId: string; loop: boolean };
    };

/** Whether a success notice still describes the current undoable Project state. */
export function isClipNoticeCurrent(
  project: { tracks: readonly Track[] },
  notice: ClipNotice,
): boolean {
  if (notice.kind === 'error') return true;
  const located = locateClip(project.tracks, notice.expected.clipId);
  if (!located) return false;

  switch (notice.expected.operation) {
    case 'duplicate':
    case 'split':
      return true;
    case 'unlink':
      return located.clip.aliasOf === undefined;
    case 'resize':
      return (
        located.clip.startBeat === notice.expected.startBeat &&
        located.clip.lengthBeats === notice.expected.lengthBeats
      );
    case 'loop':
      return located.clip.type === 'midi' && located.clip.loop === notice.expected.loop;
  }
}

export function clipOperationMessage(reason: string): string {
  switch (reason) {
    case 'invalid-destination':
    case 'invalid-range':
      return 'クリップが曲の外へ出るため変更できません。開始位置か長さを短くしてください。';
    case 'content-out-of-range':
      return '後半に音があるため短くできません。先に後半の音を移動または削除してください。';
    case 'linked-length-locked':
      return '連動コピーの長さは元クリップと共通です。先に「連動を解除」してください。';
    case 'linked-dependents':
      return '連動コピーがあるため元クリップだけの長さは変えられません。コピーの連動を解除してください。';
    case 'clip-limit':
      return 'このトラックにはこれ以上クリップを追加できません。';
    case 'event-limit':
      return 'このコピーで再生イベントが多くなりすぎるため追加できません。ノート、ドラム、またはコピーを減らしてください。';
    default:
      return 'クリップを安全に変更できませんでした。曲は変更されていません。';
  }
}

/** Latest start bar that keeps the section's current length inside the project. */
export function sectionStartMax(lengthBars: number, maxBars: number): number {
  const projectBars = normalizedProjectBars(maxBars);
  const safeLength = Math.max(
    1,
    Math.min(projectBars, integerInputValue(lengthBars, 1)),
  );
  return projectBars - safeLength;
}

/** Latest length that keeps a section at its current start inside the project. */
export function sectionLengthMax(startBar: number, maxBars: number): number {
  const projectBars = normalizedProjectBars(maxBars);
  const safeStart = Math.max(
    0,
    Math.min(projectBars - 1, integerInputValue(startBar, 0)),
  );
  return projectBars - safeStart;
}

export function clampSectionStart(
  value: string | number,
  lengthBars: number,
  maxBars: number,
): number {
  const maximum = sectionStartMax(lengthBars, maxBars);
  return Math.max(0, Math.min(maximum, integerInputValue(value, 0)));
}

export function clampSectionLength(
  value: string | number,
  startBar: number,
  maxBars: number,
): number {
  const maximum = sectionLengthMax(startBar, maxBars);
  return Math.max(1, Math.min(maximum, integerInputValue(value, 1)));
}

/**
 * Section arranger: blocks on a bar timeline. Add a section with a type
 * picker, edit name / type / start / length, or remove. Blocks are colored
 * by type via CSS classes.
 */
export function Arranger() {
  const project = useStore((s) => s.project);
  const zoomX = useStore((s) => s.editor.zoomX);
  const positionBeat = useStore((s) => s.transport.positionBeat);
  const transportPhase = useStore((s) => s.transport.phase);
  const loopEnabled = useStore((s) => s.transport.loopEnabled);
  const loopStartBeat = useStore((s) => s.transport.loopStartBeat);
  const loopEndBeat = useStore((s) => s.transport.loopEndBeat);
  const applyProjectChange = useStore((s) => s.applyProjectChange);
  const selectedClipId = useStore((s) => s.editor.selectedClipId);
  const selectedTakeFolderId = useStore(s => s.editor.selectedMidiTakeFolderId ?? s.editor.selectedTakeFolderId);
  const request = useStore(s => s.editor.midiFocus);
  useEffect(() => {
    if (!request || request.folderId) return;
    consumeMidiFocus(request, request.clipId ? clipButtonRefs.current.get(request.clipId)
      : document.getElementById(trackSelectionControlId(request.trackId)));
  }, [request]);
  const audioAssetIssues = useStore((s) => s.audioAssetIssues);
  const selectTrack = useStore((s) => s.selectTrack);
  const selectClip = useStore((s) => s.selectClip);
  const selectTakeFolder = useStore((s) => s.selectTakeFolder);
  const setActiveView = useStore((s) => s.setActiveView);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [clipNotice, setClipNotice] = useState<ClipNotice | null>(null);
  const [focusClipId, setFocusClipId] = useState<string | null>(null);
  const clipButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const [focusSectionTarget, setFocusSectionTarget] = useState<string | 'add' | null>(null);
  const sectionButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const addSectionButtonRef = useRef<HTMLButtonElement>(null);

  const musicalTime = useMemo(
    () => compileMusicalTime(project),
    [project.lengthBeats, project.tempoMap, project.timeSignatureMap],
  );
  const ppb = pxPerBeat(zoomX);
  const laneWidth = project.lengthBeats * ppb;
  const clipTracks = project.tracks.filter(
    (track) => (
      track.type !== 'master'
      && (
        track.clips.length > 0
        || project.midiTakeFolders.some(f => f.trackId === track.id)
        || project.audioTakeFolders.some((folder) => folder.trackId === track.id)
      )
    ),
  );
  const selected = locateClip(project.tracks, selectedClipId);
  const selectedTakeFolder = [...project.midiTakeFolders, ...project.audioTakeFolders].find(
    (folder) => folder.id === selectedTakeFolderId,
  ) ?? null;

  useEffect(() => {
    setClipNotice((current) =>
      current && !isClipNoticeCurrent(project, current) ? null : current,
    );
  }, [project]);

  useEffect(() => {
    if (selectedClipId && consumeFlattenFocus(project, selectedClipId)) {
      clipButtonRefs.current.get(selectedClipId)?.focus();
    }
    if (!focusClipId) return;
    const button = clipButtonRefs.current.get(focusClipId);
    if (!button?.isConnected) return;
    button.focus();
    setFocusClipId(null);
  }, [focusClipId, project, selectedClipId]);

  useEffect(() => {
    if (!focusSectionTarget) return;
    const button =
      focusSectionTarget === 'add'
        ? addSectionButtonRef.current
        : sectionButtonRefs.current.get(focusSectionTarget);
    if (!button?.isConnected) return;
    button.focus();
    setFocusSectionTarget(null);
  }, [focusSectionTarget, project.sections]);

  const onAdd = () => {
    const startBar = project.sections.reduce(
      (max, s) => Math.max(max, s.startBar + s.lengthBars),
      0,
    );
    const clampedStart = Math.min(startBar, Math.max(0, project.lengthBars - 1));
    const length = Math.min(4, project.lengthBars - clampedStart) || 1;
    applyProjectChange((p) =>
      addSection(p, {
        name: '新しいセクション',
        type: 'verse',
        startBar: clampedStart,
        lengthBars: length,
      }),
    );
  };

  const onRemove = (id: string) => {
    const index = project.sections.findIndex((section) => section.id === id);
    const focusAfterDelete =
      project.sections[index + 1]?.id ?? project.sections[index - 1]?.id ?? 'add';
    const committed = applyProjectChange((p) => ({
      ...p,
      sections: p.sections.filter((s) => s.id !== id),
    }));
    if (!committed) return;
    if (editingId === id) setEditingId(null);
    setFocusSectionTarget(focusAfterDelete);
  };

  const onDelete = (id: string) => {
    const index = project.sections.findIndex((section) => section.id === id);
    const focusAfterDelete =
      project.sections[index + 1]?.id ?? project.sections[index - 1]?.id ?? 'add';
    if (!deleteSectionFromSong(id)) return;
    if (editingId === id) setEditingId(null);
    setFocusSectionTarget(focusAfterDelete);
  };

  const onSectionClick = (id: string) => {
    loopSection(id);
    setEditingId(id === editingId ? null : id);
  };

  const onPatch = (id: string, patch: Partial<Omit<Section, 'id'>>) => {
    applyProjectChange((p) => updateSection(p, id, patch));
  };

  const editing = editingId ? project.sections.find((s) => s.id === editingId) ?? null : null;
  const orderedSections = useMemo(
    () =>
      [...project.sections].sort(
        (a, b) => a.startBar - b.startBar || a.id.localeCompare(b.id),
      ),
    [project.sections],
  );
  const editingOrderIndex = editing
    ? orderedSections.findIndex((s) => s.id === editing.id)
    : -1;

  const selectArrangerClip = (track: Track, clip: Clip): void => {
    selectTrack(track.id);
    selectClip(clip.id);
    setClipNotice(null);
  };

  const selectArrangerTakeFolder = (
    track: Track,
    folder: AudioTakeFolder | MidiTakeFolder,
    openEditor: boolean,
  ): void => {
    selectTrack(track.id);
    selectTakeFolder(folder.id);
    setClipNotice(null);
    if (openEditor) setActiveView('comping');
  };

  const duplicateSelected = (linked: boolean): void => {
    if (!selected) return;
    const current = useStore.getState().project;
    const outcome = duplicateClip(current, selected.clip.id, {
      startBeat: selected.clip.startBeat + selected.clip.lengthBeats,
      linked,
    });
    if (!outcome.ok) {
      setClipNotice({
        kind: 'error',
        message: clipOperationMessage(outcome.reason),
      });
      return;
    }
    const committed = applyProjectChange((latest) =>
      latest === current ? outcome.project : latest,
    );
    if (!committed) {
      setClipNotice({ kind: 'error', message: clipOperationMessage('failed') });
      return;
    }
    selectTrack(selected.track.id);
    selectClip(outcome.clipId);
    setFocusClipId(outcome.clipId);
    setClipNotice({
      kind: 'status',
      message: linked
        ? '連動コピーを右隣に作りました。どちらを編集しても同じ素材へ反映されます。'
        : '独立コピーを右隣に作りました。元とは別々に編集できます。',
      expected: { operation: 'duplicate', clipId: outcome.clipId },
    });
  };

  const splitSelected = (beat: number): void => {
    if (!selected) return;
    const result = useStore.getState().splitClipAtBeat(selected.clip.id, beat);
    if (!result.ok) {
      setClipNotice({ kind: 'error', message: result.reason });
      return;
    }
    selectTrack(result.trackId);
    selectClip(result.rightClipId);
    setFocusClipId(result.rightClipId);
    setClipNotice({
      kind: 'status',
      message: 'クリップを分割しました。',
      expected: { operation: 'split', clipId: result.rightClipId },
    });
  };

  const unlinkSelected = (): void => {
    if (!selected?.clip.aliasOf) return;
    const current = useStore.getState().project;
    const outcome = unlinkClip(current, selected.clip.id);
    if (!outcome.ok) {
      setClipNotice({ kind: 'error', message: clipOperationMessage(outcome.reason) });
      return;
    }
    const committed = applyProjectChange((latest) =>
      latest === current ? outcome.project : latest,
    );
    if (!committed) {
      setClipNotice({ kind: 'error', message: clipOperationMessage('failed') });
      return;
    }
    setFocusClipId(selected.clip.id);
    setClipNotice({
      kind: 'status',
      message: '連動を解除しました。このクリップだけを変えられます。',
      expected: { operation: 'unlink', clipId: selected.clip.id },
    });
  };

  const resizeSelected = (startBeat: number, lengthBeats: number): boolean => {
    if (!selected) return false;
    const current = useStore.getState().project;
    const outcome = resizeClip(current, selected.clip.id, { startBeat, lengthBeats });
    if (!outcome.ok) {
      setClipNotice({
        kind: 'error',
        message: clipOperationMessage(outcome.reason),
      });
      return false;
    }
    const committed = applyProjectChange((latest) =>
      latest === current ? outcome.project : latest,
    );
    if (!committed) {
      setClipNotice({ kind: 'error', message: clipOperationMessage('failed') });
      return false;
    }
    setClipNotice({
      kind: 'status',
      message: 'クリップの配置を更新しました。',
      expected: {
        operation: 'resize',
        clipId: selected.clip.id,
        startBeat,
        lengthBeats,
      },
    });
    return true;
  };

  const setSelectedLoop = (loop: boolean): void => {
    if (!selected || selected.clip.type !== 'midi') return;
    const current = useStore.getState().project;
    const outcome = setMidiClipLoop(current, selected.clip.id, loop);
    if (!outcome.ok) {
      setClipNotice({ kind: 'error', message: clipOperationMessage(outcome.reason) });
      return;
    }
    const committed = applyProjectChange((latest) =>
      latest === current ? outcome.project : latest,
    );
    if (!committed) {
      setClipNotice({ kind: 'error', message: clipOperationMessage('failed') });
      return;
    }
    setClipNotice({
      kind: 'status',
      message: loop
        ? 'このクリップだけ、素材を末尾まで繰り返します。'
        : 'このクリップの素材は1回だけ再生します。',
      expected: { operation: 'loop', clipId: selected.clip.id, loop },
    });
  };

  return (
    <div className="arranger" data-lesson-target="arranger">
      <div className="arranger__toolbar">
        <strong>セクション（曲の構成）</strong>
        <button ref={addSectionButtonRef} type="button" onClick={onAdd}>
          ＋ セクションを追加
        </button>
      </div>

      <SectionChainEditor key={project.id} sections={orderedSections} />
      <div className="arranger__timeline" style={{ width: laneWidth }}>
        {loopEnabled && loopEndBeat > loopStartBeat ? (
          <div
            className="arranger__loop-band"
            aria-hidden="true"
            style={{
              left: loopStartBeat * ppb,
              width: (loopEndBeat - loopStartBeat) * ppb,
            }}
          />
        ) : null}
        {/* bar guides */}
        {Array.from({ length: project.lengthBars + 1 }, (_, bar) => (
          <div
            key={`bar-${bar}`}
            className="arranger__bar"
            style={{ left: barToBeatAt(musicalTime, bar) * ppb }}
          >
            {bar % 4 === 0 ? <span className="arranger__bar-num">{bar + 1}</span> : null}
          </div>
        ))}

        {project.sections.map((section) => {
          const sectionStartBeat = barToBeatAt(musicalTime, section.startBar);
          const sectionEndBeat = barToBeatAt(musicalTime, section.startBar + section.lengthBars);
          const isPlayingSection =
            transportPhase === 'playing'
            && positionBeat >= sectionStartBeat
            && positionBeat < sectionEndBeat;
          return (
          <button
            type="button"
            key={section.id}
            ref={(button) => {
              if (button) sectionButtonRefs.current.set(section.id, button);
              else sectionButtonRefs.current.delete(section.id);
            }}
            className={`arranger__section is-${section.type}${editingId === section.id ? ' is-editing' : ''}${isPlayingSection ? ' is-playing' : ''}`}
            style={{
              left: sectionStartBeat * ppb,
              width: (sectionEndBeat - sectionStartBeat) * ppb,
            }}
            onClick={() => onSectionClick(section.id)}
            aria-expanded={editingId === section.id}
            aria-controls={editingId === section.id ? 'arranger-section-editor' : undefined}
            title={`${section.name} / ${typeLabel(section.type)}`}
          >
            <span className="arranger__section-name">{section.name}</span>
            <span className="arranger__section-type">{typeLabel(section.type)}</span>
          </button>
          );
        })}
        {positionBeat >= 0 && positionBeat <= project.lengthBeats ? (
          <div
            className={`arranger__playhead${transportPhase === 'playing' ? ' is-playing' : ''}`}
            aria-hidden="true"
            style={{ left: positionBeat * ppb }}
          />
        ) : null}
      </div>

      {request && <span role="status">{request.message}</span>}
      <div className="arranger__clip-area" aria-label="トラック別クリップ配置">
        <div className="arranger__clip-canvas" style={{ width: laneWidth + 96 }}>
          {positionBeat >= 0 && positionBeat <= project.lengthBeats ? (
            <div
              className={`arranger__playhead arranger__playhead--clips${transportPhase === 'playing' ? ' is-playing' : ''}`}
              aria-hidden="true"
              style={{ left: 96 + positionBeat * ppb }}
            />
          ) : null}
          {clipTracks.map((track) => {
            const midi = project.midiTakeFolders.filter(f => f.trackId === track.id);
            const rows = new Map<string, number>();
            const ends: number[] = [];
            // Overlapping takes and their source clips must all remain clickable.
            if (track.type === 'instrument' || track.type === 'drum') {
              for (const item of [...track.clips, ...midi].sort((a,b) => a.startBeat - b.startBeat)) {
                const free = ends.findIndex(end => end <= item.startBeat);
                const row = free < 0 ? ends.length : free;
                ends[row] = item.startBeat + item.lengthBeats;
                rows.set(item.id, row);
              }
            }
            const height = ends.length > 1 ? ends.length * 36 : undefined;
            return (
            <div className="arranger__row" key={track.id} style={{ height }}>
              <span className="arranger__name" title={track.name}>
                {track.name}
              </span>
              <div
                className="arranger__lane"
                style={{ width: laneWidth, flexBasis: laneWidth, height }}
                role="group"
                aria-label={`${track.name}のクリップ`}
              >
                {Array.from({ length: project.lengthBars + 1 }, (_, bar) => (
                  <span
                    key={bar}
                    aria-hidden="true"
                    className="arranger__lane-bar"
                    style={{ left: barToBeatAt(musicalTime, bar) * ppb }}
                  />
                ))}
                {track.clips.map((clip, index) => {
                  const asset = clip.type === 'audio'
                    ? project.audioAssets.find((candidate) => candidate.id === clip.audioAssetId) ?? null
                    : null;
                  const assetIssue = asset ? audioAssetIssues[asset.id] ?? null : null;
                  const assetLabel = clip.type === 'audio'
                    ? asset?.availability === 'ready'
                      ? asset.originalName
                      : '音声素材なし'
                    : null;
                  const hasAssetIssue = clip.type === 'audio'
                    && audioAssetStatusLabel(asset, assetIssue) !== '音声素材を確認済み';
                  return (
                    <button
                    type="button"
                    key={clip.id}
                    ref={(button) => {
                      if (button) clipButtonRefs.current.set(clip.id, button);
                      else clipButtonRefs.current.delete(clip.id);
                    }}
                    className={`arranger__clip${clip.type === 'audio' ? ' is-audio' : ''}${selectedClipId === clip.id ? ' is-selected' : ''}${clip.aliasOf ? ' is-linked' : ''}${hasAssetIssue ? ' has-asset-issue' : ''}`}
                    style={{
                      ...(height && { top: rows.get(clip.id)! * 36 + 2, height: 32 }),
                      left: clip.startBeat * ppb,
                      width: clip.lengthBeats * ppb,
                    }}
                    aria-pressed={selectedClipId === clip.id}
                    aria-label={`${track.name}、クリップ${index + 1}${assetLabel ? `、${assetLabel}` : ''}、${beatAsBarNumber(musicalTime, clip.startBeat).toFixed(1)}小節から${(beatAsBarNumber(musicalTime, clip.startBeat + clip.lengthBeats) - beatAsBarNumber(musicalTime, clip.startBeat)).toFixed(1)}小節${clip.aliasOf ? '、連動コピー' : ''}${hasAssetIssue ? `、${audioAssetStatusLabel(asset, assetIssue)}` : ''}`}
                    onClick={() => selectArrangerClip(track, clip)}
                    onDoubleClick={() => {
                      selectArrangerClip(track, clip);
                      if (clip.type === 'drum') setActiveView('drums');
                      else if (clip.type === 'midi') setActiveView('pianoRoll');
                    }}
                  >
                    {clip.type === 'audio'
                    && asset?.availability === 'ready'
                    && !hasAssetIssue
                    && typeof clip.sourceStartFrame === 'number'
                    && typeof clip.sourceFrameCount === 'number' ? (
                      <AudioClipWaveform
                        asset={asset}
                        sourceStartFrame={clip.sourceStartFrame}
                        sourceFrameCount={clip.sourceFrameCount}
                        widthPx={clip.lengthBeats * ppb}
                      />
                    ) : null}
                    <span className="arranger__clip-label">
                      {assetLabel ?? (clip.aliasOf ? '連動' : `Clip ${index + 1}`)}
                    </span>
                  </button>
                  );
                })}
                {midi.map((folder, index) => (
                  <button key={folder.id} type="button" data-take-folder-id={folder.id}
                    className={`arranger__clip is-take-folder${selectedTakeFolderId === folder.id ? ' is-selected' : ''}`}
                    style={{ left: folder.startBeat * ppb, width: folder.lengthBeats * ppb,
                      ...(height && { top: rows.get(folder.id)! * 36 + 2, height: 32 }) }}
                    aria-pressed={selectedTakeFolderId === folder.id}
                    aria-label={`${track.name}、MIDIテイクフォルダ${index+1}、${folder.startBeat}拍から${folder.lengthBeats}拍分`}
                    onClick={() => selectArrangerTakeFolder(track, folder, false)}
                    onDoubleClick={() => selectArrangerTakeFolder(track, folder, true)}>
                    {folder.takes.length}テイク · {conciseBeat(folder.startBeat)}〜{conciseBeat(folder.startBeat + folder.lengthBeats)}拍
                  </button>
                ))}
                {project.audioTakeFolders
                  .filter((folder) => folder.trackId === track.id)
                  .map((folder, index) => {
                    const hasAssetIssue = folder.takes.some((take) => {
                      const asset = project.audioAssets.find(
                        (candidate) => candidate.id === take.audioAssetId,
                      ) ?? null;
                      const issue = asset ? audioAssetIssues[asset.id] ?? null : null;
                      return audioAssetStatusLabel(asset, issue) !== '音声素材を確認済み';
                    });
                    return (
                      <button
                        type="button"
                        key={folder.id}
                        data-take-folder-id={folder.id}
                        className={`arranger__clip is-audio is-take-folder${selectedTakeFolderId === folder.id ? ' is-selected' : ''}${hasAssetIssue ? ' has-asset-issue' : ''}`}
                        style={{
                          left: folder.startBeat * ppb,
                          width: folder.lengthBeats * ppb,
                        }}
                        aria-pressed={selectedTakeFolderId === folder.id}
                        aria-label={`${track.name}、テイクフォルダ${index + 1}、${folder.takes.length}テイク、${beatAsBarNumber(musicalTime, folder.startBeat).toFixed(1)}小節から${(beatAsBarNumber(musicalTime, folder.startBeat + folder.lengthBeats) - beatAsBarNumber(musicalTime, folder.startBeat)).toFixed(1)}小節${hasAssetIssue ? '、音声素材を確認してください' : ''}`}
                        onClick={() => selectArrangerTakeFolder(track, folder, false)}
                        onDoubleClick={() => selectArrangerTakeFolder(track, folder, true)}
                      >
                        <span title={`${conciseBeat(folder.startBeat)}–${conciseBeat(
                          folder.startBeat + folder.lengthBeats,
                        )}拍`}>
                          Comp · {folder.takes.length}テイク · {conciseBeat(
                            folder.startBeat,
                          )}–{conciseBeat(folder.startBeat + folder.lengthBeats)}拍
                        </span>
                      </button>
                    );
                  })}
              </div>
            </div>
          );})}
        </div>
      </div>

      {selected?.clip.type === 'audio' ? (
        <AudioClipEditor
          key={selected.clip.id}
          clip={selected.clip as AudioClip}
          trackName={selected.track.name}
          asset={project.audioAssets.find((asset) => asset.id === selected.clip.audioAssetId) ?? null}
          issue={
            selected.clip.audioAssetId
              ? audioAssetIssues[selected.clip.audioAssetId] ?? null
              : null
          }
          musicalTime={musicalTime}
          trackId={selected.track.id}
        />
      ) : selectedTakeFolder ? (
        <section className="arranger__clip-editor" aria-label="選択テイクフォルダ">
          <div className="arranger__clip-summary">
            <strong>
              {project.tracks.find((track) => track.id === selectedTakeFolder.trackId)?.name
                ?? 'Audio Track'}
            </strong>
            <span>{selectedTakeFolder.takes.length}テイクの仕上がり</span>
          </div>
          <button type="button" onClick={() => setActiveView('comping')}>
            テイク編集を開く
          </button>
        </section>
      ) : selected ? (
        <ClipEditor
          key={selected.clip.id}
          clip={selected.clip}
          trackName={selected.track.name}
          musicalTime={musicalTime}
          projectLengthBeats={project.lengthBeats}
          onCommit={resizeSelected}
          onDuplicate={(linked) => duplicateSelected(linked)}
          onUnlink={unlinkSelected}
          onSplit={splitSelected}
          onLoopChange={setSelectedLoop}
        />
      ) : (
        <p className="empty-hint">
          クリップを選ぶと、配置、トリム、コピーなどを編集できます。
        </p>
      )}
      {clipNotice ? (
        <p
          className={`arranger__clip-notice${clipNotice.kind === 'error' ? ' is-error' : ''}`}
          role={clipNotice.kind === 'error' ? 'alert' : 'status'}
        >
          {clipNotice.message}
        </p>
      ) : null}

      {editing ? (
        <SectionEditor
          id="arranger-section-editor"
          section={editing}
          maxBars={project.lengthBars}
          canMoveEarlier={editingOrderIndex > 0}
          canMoveLater={editingOrderIndex >= 0 && editingOrderIndex < orderedSections.length - 1}
          onPatch={(patch) => onPatch(editing.id, patch)}
          onDuplicate={() => duplicateSectionInSong(editing.id)}
          onMove={(direction) => moveSectionInSong(editing.id, direction)}
          onDelete={() => onDelete(editing.id)}
          onRemove={() => onRemove(editing.id)}
          onClose={() => {
            setEditingId(null);
            setFocusSectionTarget(editing.id);
          }}
        />
      ) : (
        <p className="empty-hint">
          セクションをクリックするとその範囲をループしながら編集できます。イントロは控えめに、サビは要素を増やすと盛り上がります。
        </p>
      )}
    </div>
  );
}

function ClipEditor(props: {
  clip: Clip;
  trackName: string;
  musicalTime: MusicalTimeIndex;
  projectLengthBeats: number;
  onCommit: (startBeat: number, lengthBeats: number) => boolean;
  onDuplicate: (linked: boolean) => void;
  onUnlink: () => void;
  onSplit: (beat: number) => void;
  onLoopChange: (loop: boolean) => void;
}) {
  const {
    clip,
    trackName,
    musicalTime,
    projectLengthBeats,
    onCommit,
    onDuplicate,
    onUnlink,
    onSplit,
    onLoopChange,
  } = props;
  const clipStartBar = beatAsBarNumber(musicalTime, clip.startBeat);
  const clipEndBar = beatAsBarNumber(musicalTime, clip.startBeat + clip.lengthBeats);
  const [startBars, setStartBars] = useState(String(clipStartBar));
  const [lengthBars, setLengthBars] = useState(String(clipEndBar - clipStartBar));
  const splitDefault = beatAsBarNumber(musicalTime, beatTick(clip.startBeat + clip.lengthBeats / 2) / PPQ);
  const [splitBar, setSplitBar] = useState(String(splitDefault));

  useEffect(() => setStartBars(String(clipStartBar)), [clip.startBeat, clipStartBar]);
  useEffect(() => setSplitBar(String(splitDefault)), [splitDefault]);
  useEffect(
    () => setLengthBars(String(clipEndBar - clipStartBar)),
    [clip.lengthBeats, clipEndBar, clipStartBar],
  );

  const commit = (): void => {
    const startBar = Number(startBars);
    const lengthInBars = Number(lengthBars);
    const range = clipBarRangeToBeats(musicalTime, startBar, lengthInBars);
    if (!range) {
      setStartBars(String(clipStartBar));
      setLengthBars(String(clipEndBar - clipStartBar));
      return;
    }
    if (!onCommit(range.startBeat, range.lengthBeats)) {
      setStartBars(String(clipStartBar));
      setLengthBars(String(clipEndBar - clipStartBar));
    }
  };
  const duplicateStart = clip.startBeat + clip.lengthBeats;
  const canDuplicate = duplicateStart + clip.lengthBeats <= projectLengthBeats;

  return (
    <section className="arranger__clip-editor" aria-label="選択クリップの編集">
      <div className="arranger__clip-summary">
        <strong>{trackName}</strong>
        <span>{clip.aliasOf ? '連動コピー' : '独立クリップ'}</span>
        <div className="arranger__split">
          <label>
            <span>分割位置（小節）</span>
            <input
              type="number"
              min={0}
              step="any"
              value={splitBar}
              onChange={(event) => setSplitBar(event.target.value)}
            />
          </label>
          <button
            type="button"
            onClick={() => {
              const bar = parseAudioNumericDraft(splitBar);
              onSplit(bar === null ? Number.NaN : audioBarNumberToBeat(musicalTime, bar) ?? Number.NaN);
            }}
          >
            分割
          </button>
        </div>
      </div>
      <div className="arranger__editor-row">
        <label>
          <span>開始位置（小節・0から）</span>
          <input
            type="number"
            min={0}
            step="any"
            value={startBars}
            onChange={(event) => setStartBars(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commit();
            }}
          />
        </label>
        <label>
          <span>長さ（小節）</span>
          <input
            type="number"
            min={0}
            step="any"
            value={lengthBars}
            disabled={clip.aliasOf !== undefined}
            onChange={(event) => setLengthBars(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commit();
            }}
          />
        </label>
      </div>
      {clip.type === 'midi' ? (
        <label className="arranger__loop-toggle">
          <input
            type="checkbox"
            checked={clip.loop}
            onChange={(event) => onLoopChange(event.target.checked)}
          />
          <span>素材をクリップ末尾まで繰り返す</span>
        </label>
      ) : null}
      <div className="arranger__clip-actions">
        <button type="button" disabled={!canDuplicate} onClick={() => onDuplicate(false)}>
          独立コピーを右へ
        </button>
        <button type="button" disabled={!canDuplicate} onClick={() => onDuplicate(true)}>
          連動コピーを右へ
        </button>
        {clip.aliasOf ? (
          <button type="button" onClick={onUnlink}>
            連動を解除
          </button>
        ) : null}
      </div>
      {(clip.type === 'midi' || clip.type === 'drum') && <MidiGrouping clip={clip} />}
      {!canDuplicate ? (
        <p className="arranger__timing-hint">
          右側に同じ長さの空きがありません。先に長さを短くするか、開始位置を移動してください。
        </p>
      ) : (
        <p className="arranger__timing-hint">
          連動コピーは同じ素材を共有します。変化を付ける時は連動を解除してください。
        </p>
      )}
    </section>
  );
}

function SectionEditor(props: {
  id: string;
  section: Section;
  maxBars: number;
  canMoveEarlier: boolean;
  canMoveLater: boolean;
  onPatch: (patch: Partial<Omit<Section, 'id'>>) => void;
  onDuplicate: () => void;
  onMove: (direction: -1 | 1) => void;
  onDelete: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const {
    id,
    section,
    maxBars,
    canMoveEarlier,
    canMoveLater,
    onPatch,
    onDuplicate,
    onMove,
    onDelete,
    onRemove,
    onClose,
  } = props;
  const startMax = sectionStartMax(section.lengthBars, maxBars);
  const lengthMax = sectionLengthMax(section.startBar, maxBars);
  const [startDraft, setStartDraft] = useState(() => String(section.startBar));
  const [lengthDraft, setLengthDraft] = useState(() => String(section.lengthBars));
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameInputRef.current?.focus();
  }, [section.id]);

  useEffect(() => {
    setStartDraft(String(section.startBar));
  }, [section.id, section.startBar]);
  useEffect(() => {
    setLengthDraft(String(section.lengthBars));
  }, [section.id, section.lengthBars]);

  const commitStartDraft = () => {
    const startBar =
      startDraft.trim() === ''
        ? section.startBar
        : clampSectionStart(startDraft, section.lengthBars, maxBars);
    setStartDraft(String(startBar));
    if (startBar !== section.startBar) onPatch({ startBar });
  };
  const commitLengthDraft = () => {
    const lengthBars =
      lengthDraft.trim() === ''
        ? section.lengthBars
        : clampSectionLength(lengthDraft, section.startBar, maxBars);
    setLengthDraft(String(lengthBars));
    if (lengthBars !== section.lengthBars) onPatch({ lengthBars });
  };

  const timingKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
    commit: () => void,
    restore: () => void,
  ) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      restore();
    }
  };
  return (
    <section id={id} className="arranger__editor" aria-label="選択セクションの編集">
      <p className="arranger__section-description">
        {typeLabel(section.type)}: {typeDescription(section.type)}
      </p>
      <div className="arranger__editor-row">
        <label>
          <span>名前</span>
          <input
            ref={nameInputRef}
            value={section.name}
            onChange={(e) => onPatch({ name: e.target.value })}
            aria-label="セクション名"
          />
        </label>
        <label>
          <span>種類</span>
          <select
            value={section.type}
            onChange={(e) => onPatch({ type: e.target.value as Section['type'] })}
            aria-label="セクション種類"
          >
            {SECTION_TYPES.map((t) => (
              <option key={t.type} value={t.type}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="arranger__editor-row">
        <label>
          <span>開始小節</span>
          <input
            type="number"
            min={0}
            max={startMax}
            step={1}
            value={startDraft}
            onChange={(e) => setStartDraft(e.target.value)}
            onBlur={commitStartDraft}
            onKeyDown={(event) =>
              timingKeyDown(event, commitStartDraft, () => setStartDraft(String(section.startBar)))
            }
            aria-label="開始小節"
            aria-describedby="section-timing-bounds"
          />
        </label>
        <label>
          <span>長さ（小節）</span>
          <input
            type="number"
            min={1}
            max={lengthMax}
            step={1}
            value={lengthDraft}
            onChange={(e) => setLengthDraft(e.target.value)}
            onBlur={commitLengthDraft}
            onKeyDown={(event) =>
              timingKeyDown(event, commitLengthDraft, () =>
                setLengthDraft(String(section.lengthBars)),
              )
            }
            aria-label="長さ（小節）"
            aria-describedby="section-timing-bounds"
          />
        </label>
      </div>
      <p
        id="section-timing-bounds"
        className="arranger__timing-hint"
        role="status"
        aria-live="polite"
      >
        開始小節は0から{startMax}、長さは1から{lengthMax}小節までです。入力はEnterまたはフォーカス移動で確定します。
      </p>
      <div className="arranger__editor-actions">
        <button
          type="button"
          onClick={onDuplicate}
          title="このセクションをクリップやコードごとすぐ後ろにコピーします"
        >
          複製
        </button>
        <button
          type="button"
          onClick={() => onMove(-1)}
          disabled={!canMoveEarlier}
          title="前のセクションと中身ごと入れ替えます"
        >
          前へ
        </button>
        <button
          type="button"
          onClick={() => onMove(1)}
          disabled={!canMoveLater}
          title="後ろのセクションと中身ごと入れ替えます"
        >
          後ろへ
        </button>
        <button
          type="button"
          className="arranger__remove"
          onClick={onDelete}
          title="中のクリップとコードも消して、後ろを詰めます"
        >
          削除
        </button>
        <button
          type="button"
          onClick={onRemove}
          title="クリップとコードは残し、セクションの区切りだけ外します"
        >
          区切りだけ外す
        </button>
        <button type="button" onClick={onClose}>
          閉じる
        </button>
      </div>
    </section>
  );
}

function MidiGrouping({ clip }: { clip: Clip }) {
  const project = useStore(s => s.project);
  const activation = useStore(s => s.saveState.activationId);
  const blocked = useStore(midiBlockReason);
  const [draft, setDraft] = useState<{ project: typeof project; activation: string; ids: string[] }>();
  const [error, setError] = useState('');
  const track = project.tracks.find(t => t.id === clip.trackId)!;
  const matches = (item: Clip | MidiTakeFolder) =>
    item.trackId === clip.trackId && item.startBeat === clip.startBeat && item.lengthBeats === clip.lengthBeats;
  const folder = project.midiTakeFolders.find(matches);
  const choices = track.clips.flatMap((item, index) => matches(item)
    ? [{ item, number: index + 1, eligible: isMidiTakeCandidate(track, item, clip) }] : []);
  const eligible = choices.filter(c => c.eligible);
  const valid = eligible.some(c => c.item.id === clip.id);
  const stale = draft && (draft.project !== project || draft.activation !== activation);
  const ids = eligible.filter(c => draft?.ids.includes(c.item.id)).map(c => c.item.id);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setDraft(undefined);
    setError('');
    trigger.current?.focus();
  }
  return <div className="midi-group" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === 'Escape') close();
  }}>
    <button ref={trigger} disabled={!!blocked || (folder && !valid)} aria-expanded={!!draft}
      onClick={() => {
        if (folder) {
          const result = addMidiClipToTakeFolder({ folderId: folder.id, clipId: clip.id }, { project, activation });
          if (!result.ok) setError(result.message);
        } else if (draft) close();
        else setDraft({ project, activation, ids: [clip.id] });
      }}>{folder ? 'テイクに追加' : 'テイクにまとめる'}</button>
    {blocked && <span role="status">{blocked}</span>}
    {draft && <>
      <p>同じ位置と長さのクリップ {choices.length}件 · 使用可能 {eligible.length}件 · 選択 {ids.length}件</p>
      {choices.map(({ item, number, eligible: allowed }) => <label key={item.id}>
        <input type="checkbox" checked={draft.ids.includes(item.id)} disabled={!allowed || item === clip || stale}
          onChange={e => setDraft({ ...draft, ids: e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id) })} />
        クリップ{number}（{item.notes?.length ?? item.drumEvents?.length ?? 0}音）
        {item === clip && '最初に使う'}{!allowed && '・取り込めません'}
      </label>)}
      {eligible.length < 2 && <p>同じトラックで開始位置と長さをそろえたクリップが2件必要です。</p>}
      <button disabled={!!blocked || stale || !valid || ids.length < 2} onClick={() => {
        const result = groupMidiClipsIntoTakeFolder({ clipIds: ids, preferredClipId: clip.id }, draft);
        if (!result.ok) setError(result.message);
      }}>選んだクリップをまとめる</button>
      <button onClick={close}>キャンセル</button>
    </>}
    {((draft && eligible.length < choices.length) || !valid) &&
      <p>ループ、連動コピーとその元、個別の音量などの変化、ドラム独自のゆらぎ、範囲をはみ出す音があるクリップは使えません。</p>}
    {(stale || error) && <p role="alert">{stale ? staleMidiEdit : error}</p>}
  </div>;
}
