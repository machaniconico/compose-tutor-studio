import { useEffect, useRef, useState } from 'react';
import type { Track } from '@cts/project-model';
import { findMatchingChannelPresetId } from '../../audio/channelPresets';
import { canPreview, previewNote } from '../../audio/livePreview';
import { applyTrackChannelPreset } from '../../state/editorActions';
import { useStore } from '../../state/store';
import { setStudioTrackPreset, trackCommandErrorMessage } from '../../state/trackActions';
import {
  filterPresetCatalog,
  PRESET_CATALOG,
  PRESET_CATEGORY_LABELS,
  type PresetCatalogEntry,
  type PresetCategory,
} from './presetCatalog';
import './presetBrowser.css';

type PresetEditState = ReturnType<typeof useStore.getState>;

function isRecording(state: PresetEditState): boolean {
  return state.audioRecordingOperationId !== null || state.midiRecordingActive
    || state.automationRecording.ownership !== null || state.automationRecording.passActive;
}

function editBlockedReason(state: PresetEditState): string | null {
  if (isRecording(state)) return '録音中はプリセットを適用できません。';
  if (state.isProjectTransactionOpen()) return '編集中の操作を終えるとプリセットを適用できます。';
  if (state.projectOperationBusy) return 'プロジェクトの処理が終わるまでお待ちください。';
  return null;
}

function synthBlockedReason(track: Track): string | null {
  if (track.type !== 'instrument') return '内蔵音色は楽器トラックに適用できます。';
  if (track.sampler) return 'サンプラー使用中のトラックには内蔵音色を適用できません。';
  if (track.instrument && track.instrument.type !== 'synth') return 'この楽器には内蔵音色を適用できません。';
  return null;
}

const MASTER_FX_REASON = 'マスタートラックには音づくり FX を適用できません。';
const CATEGORIES = Object.entries(PRESET_CATEGORY_LABELS) as [PresetCategory, string][];

export function PresetBrowserPopover({ id, track }: Readonly<{ id: string; track: Track }>) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<PresetCategory>();
  const [notice, setNotice] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const editReason = useStore(editBlockedReason);
  const previewBlocked = useStore((state) => isRecording(state) || state.projectOperationBusy);
  const synthReason = synthBlockedReason(track);
  const fxReason = track.type === 'master' ? MASTER_FX_REASON : null;
  const entries = filterPresetCatalog(PRESET_CATALOG, { query, category });

  useEffect(() => {
    mounted.current = true;
    searchRef.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);

  function apply(entry: PresetCatalogEntry): void {
    const state = useStore.getState();
    const currentTrack = state.project.tracks.find(({ id }) => id === track.id);
    if (!currentTrack || state.editor.selectedTrackId !== track.id) {
      setNotice('プリセットを適用するトラックを選び直してください。');
      return;
    }
    const blocked = editBlockedReason(state) ?? (entry.kind === 'synth'
      ? synthBlockedReason(currentTrack)
      : currentTrack.type === 'master' ? MASTER_FX_REASON : null);
    if (blocked) {
      setNotice(blocked);
      return;
    }

    if (entry.kind === 'synth') {
      const result = setStudioTrackPreset(track.id, entry.id);
      if (!result.ok) {
        setNotice(trackCommandErrorMessage(result.code));
        return;
      }
      const applied = result.changed ? `「${entry.label}」を適用しました。` : `「${entry.label}」は適用済みです。`;
      setNotice(result.playbackStopped ? `${applied} 再生を停止しました。もう一度再生すると変更が反映されます。` : applied);
      return;
    }

    if (findMatchingChannelPresetId(currentTrack.effects) === entry.id) {
      setNotice(`「${entry.label}」は適用済みです。`);
      return;
    }
    const result = applyTrackChannelPreset(track.id, entry.id);
    setNotice(result.ok ? `「${result.preset.label}」を適用しました。` : '音づくり FX を適用できませんでした。');
  }

  function audition(preset: string): void {
    if (isRecording(useStore.getState()) || !canPreview()) return;
    setNotice('');
    const reportFailure = () => {
      if (mounted.current) setNotice('音色を試聴できませんでした。');
    };
    try {
      void previewNote({ type: 'synth', preset }, 60)?.catch(reportFailure);
    } catch {
      reportFailure();
    }
  }

  return (
    <section id={id} className="preset-browser" aria-label="プリセットブラウザ">
      <label>
        プリセットを検索
        <input
          ref={searchRef}
          type="search"
          aria-label="プリセットを検索"
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setNotice('');
          }}
        />
      </label>
      <div className="preset-browser__categories" role="group" aria-label="プリセットのカテゴリ">
        <button type="button" className="mini-btn" aria-pressed={category === undefined}
          onClick={() => { setCategory(undefined); setNotice(''); }}>
          すべて
        </button>
        {CATEGORIES.map(([value, label]) => (
          <button type="button" key={value} className="mini-btn" aria-pressed={category === value}
            onClick={() => { setCategory(value); setNotice(''); }}>
            {label}
          </button>
        ))}
      </div>
      {editReason && <p>{editReason}</p>}
      {synthReason && <p>{synthReason}</p>}
      {fxReason && <p>{fxReason}</p>}
      {entries.some((entry) => entry.kind === 'fx') && <p>音づくり FX を適用すると、今の効果が置き換わります。</p>}
      <p role="status">
        {notice || (entries.length ? `${entries.length} 件のプリセット` : '一致するプリセットがありません。検索語やカテゴリを変えてください。')}
      </p>
      {entries.length > 0 && (
        <ul className="preset-browser__results" aria-label="プリセットの検索結果">
          {entries.map((entry) => (
            <li key={entry.id}>
              <strong>{entry.label}</strong>
              <p>{entry.description}</p>
              <div className="preset-browser__actions">
                {entry.kind === 'synth' && (
                  <button type="button" className="mini-btn" disabled={previewBlocked || typeof AudioContext !== 'function'}
                    aria-label={`${entry.label}を試聴 (C4)`} onClick={() => audition(entry.id)}>
                    試聴 (C4)
                  </button>
                )}
                <button type="button" className="mini-btn"
                  disabled={Boolean(editReason ?? (entry.kind === 'synth' ? synthReason : fxReason))}
                  aria-label={`${entry.label}を適用`} onClick={() => apply(entry)}>
                  適用
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
