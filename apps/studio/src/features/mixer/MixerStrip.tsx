import { freezeBlocked, trackFreezeStore } from './trackFreezeStore';
import {
  useSyncExternalStore,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  MIXER_PANEL_BOUNDS,
  PANEL_RESIZE_STEP,
} from '../common/usePanelLayout';
import { Term } from '../common/Term';
import { FeatureHint } from '../common/FeatureHint';
import {
  effectiveMasterTrackId, canFreeze, canSetSidechainSource, MAX_VCA_GROUPS, type VcaGroup,
  MAX_AUDIO_SENDS_PER_SOURCE,
  type EffectConfig,
  type Track,
} from '@cts/project-model';
import { useStore } from '../../state/store';
import {
  addTrackEffect,
  applyTrackChannelPreset,
  removeTrackEffect,
  updateTrackEffectParam,
} from '../../state/editorActions';
import {
  CHANNEL_PRESETS,
  findMatchingChannelPresetId,
  getChannelPreset,
  isChannelPresetId,
} from '../../audio/channelPresets';
import {
  INSERT_EFFECT_TYPES,
  compressorAttackToSeconds,
  compressorRatioToValue,
  compressorReleaseToSeconds,
  compressorThresholdToDb,
  eqGainToDb,
  isInsertEffectType,
  normalizeEffectConfig,
  DELAY_SYNC_DIVISIONS,
  resolveDelaySeconds,
  type InsertEffectType,
} from '../../audio/effects';
import {
  readMasterSpectrumSnapshot,
  readMeterLevel,
  SILENT_SPECTRUM,
  type MasterSpectrumSnapshot,
  type MeterLevel,
} from '../../audio/graph';
import { DeferredFeature, type DeferredFeatureLoader } from '../common/DeferredFeature';
import type { SpectrumMeterPanelProps } from './SpectrumMeterPanel';
import './mixerSpectrum.css';
import { accessibleTrackName } from '../tracklist/trackPresentation';
import {
  trackSilenceLabel,
  projectSilenceReasons,
  type TrackSilenceReason,
} from '../tracklist/trackAudibility';
import '../tracklist/trackAudibility.css';
import {
  addStudioVcaGroup, updateStudioVcaGroup, assignStudioTrackToVca, removeStudioVcaGroup,
  setStudioSidechain, type StudioMixerResult,
  addStudioAudioSend,
  addStudioReverbReturn,
  removeStudioAudioSend,
  setStudioTrackOutput,
  studioRoutingErrorMessage,
  updateStudioAudioSend,
  type StudioRoutingCommandResult,
} from '../../state/routingActions';
import { pushToast } from '../../state/tutorialBridgeStore';
import { useAutomationGesture } from '../automation/useAutomationGesture';
import { useRangeTransaction } from '../common/useRangeTransaction';

type EffectInfo = {
  label: string;
  addLabel: string;
  summary: string;
};

type ParamControl = {
  key: string;
  label: string;
  low: string;
  high: string;
};

const EFFECT_INFO: Record<InsertEffectType, EffectInfo> = {
  filter: {
    label: 'フィルター',
    addLabel: 'フィルターを追加',
    summary: '高い音をやわらかくします',
  },
  delay: {
    label: 'ディレイ',
    addLabel: 'やまびこを追加',
    summary: '音を少し遅らせて重ねます',
  },
  reverb: {
    label: 'リバーブ',
    addLabel: '響きを追加',
    summary: '部屋の残響のように広げます',
  },
  eq: {
    label: 'イコライザー',
    addLabel: 'イコライザーを追加',
    summary: '低音・中音・高音の明るさを調整します',
  },
  compressor: {
    label: 'コンプ',
    addLabel: 'コンプを追加',
    summary: '大きすぎる音をおさえて音量を揃えます',
  },
};

const PARAM_CONTROLS: Record<InsertEffectType, ParamControl[]> = {
  filter: [
    { key: 'cutoff', label: '明るさ', low: '丸い', high: '明るい' },
    { key: 'resonance', label: 'くせ', low: '自然', high: '強い' },
  ],
  delay: [
    { key: 'delayTime', label: '遅れ', low: '短い', high: '長い' },
    { key: 'feedback', label: 'くり返し', low: '少ない', high: '多い' },
    { key: 'mix', label: '混ぜる量', low: 'うすい', high: '濃い' },
  ],
  reverb: [
    { key: 'wet', label: '響き', low: '近い', high: '広い' },
    { key: 'decay', label: '余韻', low: '短い', high: '長い' },
  ],
  eq: [
    { key: 'lowGain', label: '低音', low: 'へらす', high: 'ふやす' },
    { key: 'midGain', label: '中音', low: 'へらす', high: 'ふやす' },
    { key: 'highGain', label: '高音', low: 'やわらかい', high: '明るい' },
  ],
  compressor: [
    { key: 'threshold', label: 'かかり始め', low: '小さい音から', high: '大きい音だけ' },
    { key: 'ratio', label: 'そろえる強さ', low: '自然', high: '強い' },
    { key: 'attack', label: '反応', low: '速い', high: 'ゆっくり' },
    { key: 'release', label: '戻り', low: '短い', high: '長い' },
  ],
};

// The Tauri window may be as short as 640 CSS pixels. At that height the full
// mixer can consume the piano-roll viewport, so start with it tucked away while
// keeping the choice reversible and keyboard accessible.
const COMPACT_MIXER_MEDIA_QUERY = '(min-width: 901px) and (max-height: 700px)';

function shouldStartWithExpandedMixer(): boolean {
  return !(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(COMPACT_MIXER_MEDIA_QUERY).matches
  );
}

/** Convert a linear gain (0..2) to an approximate dB label for display. */
function gainToDbLabel(gain: number): string {
  if (gain <= 0.0001) return '-∞';
  const db = 20 * Math.log10(gain);
  const rounded = Math.round(db * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

/** Pan label: L/C/R with magnitude. */
function panLabel(pan: number): string {
  if (Math.abs(pan) < 0.02) return 'C';
  const amount = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `L${amount}` : `R${amount}`;
}

function dbControlLabel(db: number): string {
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function formatEffectParam(type: InsertEffectType, key: string, value: number): string {
  if (type === 'eq') return dbControlLabel(eqGainToDb(value));
  if (type === 'compressor' && key === 'threshold') {
    return `${Math.round(compressorThresholdToDb(value))} dB`;
  }
  if (type === 'compressor' && key === 'ratio') {
    return `${compressorRatioToValue(value).toFixed(1)}:1`;
  }
  if (type === 'compressor' && key === 'attack') {
    return `${Math.round(compressorAttackToSeconds(value) * 1_000)} ms`;
  }
  if (type === 'compressor' && key === 'release') {
    return `${Math.round(compressorReleaseToSeconds(value) * 1_000)} ms`;
  }
  return `${Math.round(value * 100)}%`;
}

function meterDbLabel(level: number): string {
  if (level <= 0.0001) return '-∞ dB';
  const db = 20 * Math.log10(level);
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function useMeterLevel(trackId: string): MeterLevel {
  const [level, setLevel] = useState<MeterLevel>(() => readMeterLevel(trackId));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      setLevel(readMeterLevel(trackId));
      return;
    }

    let raf = 0;
    let mounted = true;
    const tick = () => {
      if (!mounted) return;
      // readMeterLevel returns a fresh object each frame; only re-render when the
      // value actually changed so an idle/silent mixer doesn't churn at 60fps.
      setLevel((prev) => {
        const next = readMeterLevel(trackId);
        if (prev.peak === next.peak && prev.rms === next.rms && prev.clipping === next.clipping) {
          return prev;
        }
        return next;
      });
      raf = window.requestAnimationFrame(tick);
    };

    raf = window.requestAnimationFrame(tick);
    return () => {
      mounted = false;
      window.cancelAnimationFrame(raf);
    };
  }, [trackId]);

  return level;
}

const loadSpectrumMeterPanel: DeferredFeatureLoader<SpectrumMeterPanelProps> = () =>
  import('./SpectrumMeterPanel').then((module) => ({ default: module.SpectrumMeterPanel }));

// 約16fps。60fpsで毎回 React を再描画しないための間引き。
const SPECTRUM_FRAME_MS = 60;

/** Poll the master analyser only while `active`; otherwise keep the last frame. */
function useMasterSpectrum(active: boolean): MasterSpectrumSnapshot {
  const [snapshot, setSnapshot] = useState(SILENT_SPECTRUM);

  useEffect(() => {
    if (!active || typeof window.requestAnimationFrame !== 'function') return;
    let raf = 0;
    let last = -Infinity;
    const tick = (now: number) => {
      if (now - last >= SPECTRUM_FRAME_MS) {
        last = now;
        setSnapshot(readMasterSpectrumSnapshot());
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [active]);

  return snapshot;
}

// 計測値の更新でミキサー全体が再描画されないように、フックはこの子に閉じ込める。
function MasterSpectrum({ expanded }: { expanded: boolean }) {
  const playing = useStore((s) => s.transport.phase !== 'stopped');
  const snapshot = useMasterSpectrum(expanded && playing);
  return (
    <DeferredFeature
      load={loadSpectrumMeterPanel}
      componentProps={snapshot}
      loadingLabel="周波数メーターを読み込み中…"
      errorLabel="周波数メーターを読み込めませんでした。アプリを再読み込みしてください。"
    />
  );
}

export type MixerStripProps = Readonly<{
  mixerHeight?: number | null;
  onResizeMixerHeight?: (height: number) => void;
  onStepMixerHeight?: (delta: number, fallbackCurrent?: number) => void;
  onResetMixerHeight?: () => void;
}>;

/**
 * Bottom mixer: one vertical channel strip per non-master track, plus a master
 * strip pinned at the right. Volume 0..2 (default 1) with a dB-ish label, pan
 * slider -1..1, and M/S toggles with active states.
 */
export function MixerStrip(props: MixerStripProps = {}) {
  const {
    mixerHeight = null,
    onResizeMixerHeight,
    onStepMixerHeight,
    onResetMixerHeight,
  } = props;
  const project = useStore((s) => s.project);
  const tracks = project.tracks;
  const silenceFor = projectSilenceReasons(project);
  const channels = tracks.filter((t) => t.type !== 'master');
  const buses = channels.filter((track) => track.type === 'bus');
  const masterId = effectiveMasterTrackId(project);
  const master = tracks.find((track) => track.id === masterId) ?? null;
  const contentId = useId();
  const manuallyToggled = useRef(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(shouldStartWithExpandedMixer);
  const spectrumId = useId();
  const spectrumOpen = useStore((s) => s.editor.spectrumOpen);
  const setSpectrumOpen = useStore((s) => s.setSpectrumOpen);
  const expandRequest = useStore((s) => s.editor.mixerExpandedRequest);

  const beginMixerResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!onResizeMixerHeight || event.button !== 0) return;
      event.preventDefault();
      const startY = event.clientY;
      const measuredHeight = sectionRef.current?.getBoundingClientRect().height;
      const startHeight =
        mixerHeight ??
        (measuredHeight && measuredHeight > 0 ? measuredHeight : MIXER_PANEL_BOUNDS.default);
      const target = event.currentTarget;
      const pointerId = event.pointerId;
      target.setPointerCapture?.(pointerId);
      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        onResizeMixerHeight(startHeight + (startY - moveEvent.clientY));
      };
      const onUp = () => {
        if (target.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [mixerHeight, onResizeMixerHeight],
  );

  const onMixerResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!onStepMixerHeight) return;
      const currentHeight = sectionRef.current?.getBoundingClientRect().height;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        onStepMixerHeight(PANEL_RESIZE_STEP, currentHeight);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        onStepMixerHeight(-PANEL_RESIZE_STEP, currentHeight);
      } else if (event.key === 'Home' && onResetMixerHeight) {
        event.preventDefault();
        onResetMixerHeight();
      }
    },
    [onResetMixerHeight, onStepMixerHeight],
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(COMPACT_MIXER_MEDIA_QUERY);
    const followViewportUntilManuallyToggled = () => {
      if (manuallyToggled.current) return;
      if (
        media.matches &&
        contentRef.current?.contains(document.activeElement)
      ) {
        toggleRef.current?.focus();
      }
      setExpanded(!media.matches);
    };

    followViewportUntilManuallyToggled();
    media.addEventListener('change', followViewportUntilManuallyToggled);
    return () => media.removeEventListener('change', followViewportUntilManuallyToggled);
  }, []);

  // 上の表示サイズ追従より後に置く(マウント直後の依頼が自動折りたたみに負けないように)。
  useEffect(() => {
    if (expandRequest === 0) return;
    manuallyToggled.current = true;
    setExpanded(true);
  }, [expandRequest]);

  const hasCustomHeight = expanded && mixerHeight !== null;
  const mixerStyle = hasCustomHeight
    ? ({ '--mixer-panel-height': `${mixerHeight}px` } as CSSProperties)
    : undefined;

  return (
    <section
      ref={sectionRef}
      className={`mixer-strip${expanded ? ' is-expanded' : ' is-collapsed'}${hasCustomHeight ? ' has-custom-height' : ''}`}
      style={mixerStyle}
      aria-label="ミキサー"
      data-lesson-target={expanded ? 'mixer' : undefined}
    >
      {expanded && onResizeMixerHeight ? (
        <div
          className="mixer-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label="ミキサーの高さを調整"
          aria-valuemin={MIXER_PANEL_BOUNDS.min}
          aria-valuemax={MIXER_PANEL_BOUNDS.max}
          aria-valuenow={mixerHeight ?? MIXER_PANEL_BOUNDS.default}
          tabIndex={0}
          title="上下ドラッグで高さを調整（ダブルクリックでリセット）"
          onPointerDown={beginMixerResize}
          onDoubleClick={onResetMixerHeight}
          onKeyDown={onMixerResizerKeyDown}
        />
      ) : null}
      <div className="mixer-strip__toggle-rail">
        <button
          type="button"
          className={`mini-btn mixer-strip__spectrum-toggle${spectrumOpen ? ' is-active' : ''}`}
          aria-pressed={spectrumOpen}
          aria-controls={spectrumId}
          onClick={() => {
            // 折りたたみ中に押した場合は、閉じずに「開いて見せる」。
            if (!expanded) {
              manuallyToggled.current = true;
              setExpanded(true);
              setSpectrumOpen(true);
              return;
            }
            setSpectrumOpen(!spectrumOpen);
          }}
        >
          周波数メーター
        </button>
        <button
          ref={toggleRef}
          type="button"
          className="mixer-strip__toggle"
          aria-controls={contentId}
          aria-expanded={expanded}
          data-lesson-opens={!expanded ? 'mixer' : undefined}
          aria-label={expanded ? 'ミキサーをたたむ' : 'ミキサーを開く'}
          onClick={() => {
            manuallyToggled.current = true;
            setExpanded((current) => !current);
          }}
        >
          <span aria-hidden="true">{expanded ? 'たたむ ▾' : 'ミキサーを開く ▴'}</span>
        </button>
      </div>

      <div
        ref={contentRef}
        className="mixer-strip__content"
        id={contentId}
        hidden={!expanded}
      >
        <div className="mixer-strip__row">
          {channels.map((track) => (
            <ChannelStrip
              key={track.id}
              track={track}
              accessibleName={accessibleTrackName(tracks, track)}
              buses={buses}
              silenceReason={silenceFor(track)}
            />
          ))}
        </div>
        <GroupRow groups={project.vcaGroups} />
        {master ? (
          <div className="mixer-strip__master">
            <ChannelStrip
              track={master}
              accessibleName={accessibleTrackName(tracks, master)}
              buses={buses}
              silenceReason={null}
              isMaster
            />
          </div>
        ) : null}
        <div
          id={spectrumId}
          className="mixer-strip__spectrum"
          data-quick-target="spectrum-meter"
          hidden={!spectrumOpen}
        >
          {spectrumOpen ? <MasterSpectrum expanded={expanded} /> : null}
        </div>
      </div>
    </section>
  );
}

function ChannelStrip(props: {
  track: Track;
  accessibleName: string;
  buses: readonly Track[];
  silenceReason: TrackSilenceReason;
  isMaster?: boolean;
}) {
  const { track, accessibleName, buses, silenceReason, isMaster = false } = props;
  const silenceLabel = trackSilenceLabel(silenceReason);
  const isSelected = useStore((s) => s.editor.selectedTrackId === track.id);
  const meter = useMeterLevel(track.id);
  const setTrackVolume = useStore((s) => s.setTrackVolume);
  const setTrackPan = useStore((s) => s.setTrackPan);
  const toggleMute = useStore((s) => s.toggleMute);
  const toggleSolo = useStore((s) => s.toggleSolo);
  const volumeGesture = useAutomationGesture({
    trackId: track.id,
    targetType: 'track-volume',
    scalarValue: track.volume,
    followReadAutomation: isMaster,
    setScalar: (value) => setTrackVolume(track.id, value),
  });
  const panGesture = useAutomationGesture({
    trackId: track.id,
    targetType: 'track-pan',
    scalarValue: track.pan,
    setScalar: (value) => setTrackPan(track.id, value),
  });
  const {
    displayValue: displayedVolume,
    ...volumeGestureProps
  } = volumeGesture;
  const {
    displayValue: displayedPan,
    ...panGestureProps
  } = panGesture;
  const automationDescriptionId = `mixer-automation-${encodeURIComponent(track.id)}`;

  return (
    <div
      className={`mix-ch${isSelected ? ' is-selected' : ''}${isMaster ? ' is-master' : ''}${silenceReason ? ' is-silenced' : ''}`}
      data-silence={silenceReason ?? undefined}
      style={{ '--track-accent': track.color ?? 'var(--accent)' } as CSSProperties}
    >
      <div className="mix-ch__head">
        <span
          className="mix-ch__dot"
          style={{ background: track.color ?? 'var(--accent)' }}
          aria-hidden="true"
        />
        <span className="mix-ch__name" title={track.name}>
          {isMaster ? 'マスター' : `${track.name}${track.type === 'bus' ? '（Bus）' : ''}`}
        </span>
      </div>
      {silenceLabel ? (
        <div className="mix-ch__silence">
          <span className={`track-silence-badge is-${silenceReason}`}>
            {silenceLabel}
          </span>
        </div>
      ) : null}

      <div className="mix-ch__fader">
        <div className="mix-ch__fader-stage">
          <div className="mix-ch__db-scale" aria-hidden="true">
            <span>+6</span>
            <span>0</span>
            <span>-6</span>
            <span>-12</span>
            <span>-∞</span>
          </div>
          <input
            data-lesson-focus
            className="mix-ch__volume"
            type="range"
            min={0}
            max={2}
            step={0.01}
            value={displayedVolume}
            aria-label={`${accessibleName} 音量`}
            aria-describedby={automationDescriptionId}
            title="上下ドラッグで音量調整（ダブルクリックで既定値へ戻す）"
            onDoubleClick={() => setTrackVolume(track.id, isMaster ? 1 : 0.8)}
            {...volumeGestureProps}
          />
          <LevelMeter level={meter} trackName={isMaster ? 'マスター' : accessibleName} />
        </div>
        <span className="mix-ch__db">{gainToDbLabel(displayedVolume)}</span>
      </div>

      {!isMaster ? (
        <div className="mix-ch__pan">
          <input
            type="range"
            min={-1}
            max={1}
            step={0.01}
            value={displayedPan}
            aria-label={`${accessibleName} パン`}
            aria-describedby={automationDescriptionId}
            title="ダブルクリックで中央へ戻す"
            onDoubleClick={() => setTrackPan(track.id, 0)}
            {...panGestureProps}
          />
          <span className="mix-ch__pan-label">
            <Term id="pan" focusable={false}>{panLabel(track.pan)}</Term>
          </span>
        </div>
      ) : null}

      <span
        id={automationDescriptionId}
        className="visually-hidden"
      >
        {accessibleName}、トラックID {track.id}。
        {isMaster ? 'Master出力音量。' : ''}
        Touch、Latch、Writeの記録中はキーボードで調整できます。ドラッグするには再生を止めてください。
      </span>

      {!isMaster ? (
        <div className="mix-ch__buttons">
          <button
            type="button"
            className={`mini-btn${track.mute ? ' is-active is-mute' : ''}`}
            aria-pressed={track.mute}
            aria-label={`${accessibleName} ミュート`}
            onClick={() => toggleMute(track.id)}
            title="ミュート"
          >
            M
          </button>
          <button
            type="button"
            className={`mini-btn${track.solo ? ' is-active is-solo' : ''}`}
            aria-pressed={track.solo}
            aria-label={`${accessibleName} ソロ`}
            onClick={() => toggleSolo(track.id)}
            title="ソロ"
          >
            S
          </button>
        </div>
      ) : null}

      {!isMaster ? (
        <MixerControls track={track} name={accessibleName} />
      ) : null}
      {!isMaster ? (
        <RoutingControls track={track} accessibleName={accessibleName} buses={buses} />
      ) : null}

      {!isMaster ? <EffectRack track={track} accessibleName={accessibleName} /> : null}
    </div>
  );
}

function GroupRow({ groups }: { groups: VcaGroup[] }) {
  const blocked = useStore(freezeBlocked);
  function add() {
    let n = 1;
    while (groups.some(g => g.name === '音量グループ' + n)) n++;
    reportRoutingResult(addStudioVcaGroup('音量グループ' + n));
  }
  return <div className="mixer-strip__row" role="group" aria-label="音量グループ">
    <div className="mix-ch__routing-field mixer-group">
      <button type="button" className="mini-btn" disabled={blocked || groups.length >= MAX_VCA_GROUPS}
        onClick={add}>音量グループを追加</button>
      <span>複数のトラックの音量をまとめて調整できます。</span>
    </div>
    {groups.map(group => <GroupStrip key={group.id} group={group} blocked={blocked} />)}
  </div>;
}

function GroupStrip({ group, blocked }: { group: VcaGroup; blocked: boolean }) {
  const range = useRangeTransaction(group.id);
  const { id, name, gain, mute } = group;
  return <div className="mix-ch mixer-group">
    <span className="mix-ch__name" title={name}>{name}</span>
    <label className="mix-ch__routing-field">音量 {gainToDbLabel(gain)}
      <input type="range" min={0} max={2} step={0.01} value={gain} disabled={blocked}
        aria-label={name + ' 音量'} {...range.props}
        onChange={range.guard((e, token) => reportRoutingResult(updateStudioVcaGroup(id, { gain: e.currentTarget.valueAsNumber }, token)))} />
    </label>
    <div className="mix-ch__buttons">
      <button type="button" className={mute ? 'mini-btn is-active' : 'mini-btn'} disabled={blocked}
        aria-label={name + ' ミュート'} aria-pressed={mute}
        onClick={() => reportRoutingResult(updateStudioVcaGroup(id, { mute: !mute }))}>ミュート</button>
      <button type="button" className="mini-btn" disabled={blocked} aria-label={name + ' 削除'}
        onClick={() => reportRoutingResult(removeStudioVcaGroup(id))}>削除</button>
    </div>
  </div>;
}

function MixerControls({ track, name }: { track: Track; name: string }) {
  const project = useStore(s => s.project);
  const blocked = useStore(freezeBlocked);
  const id = useId();
  const config = project.sidechains.find(r => r.targetTrackId === track.id);
  const group = project.vcaGroups.find(g => g.memberTrackIds.includes(track.id));
  const range = useRangeTransaction(track.id);
  const change = (patch: Parameters<typeof setStudioSidechain>[1], token?: object) =>
    reportRoutingResult(setStudioSidechain(track.id, patch, token));
  const freeze = trackFreezeStore;
  useSyncExternalStore(freeze.subscribe, freeze.getSnapshot, freeze.getSnapshot);
  const status = freeze.getTrackFreezeStatus(project, track.id);
  const frozen = status === 'active';
  const pending = status === 'pending';
  const repair = status === 'stale' || status === 'needs-render';
  const action = repair ? '再フリーズ' : 'フリーズ';
  return (
    <>
      <label className="mix-ch__routing-field mixer-membership">音量グループ
        <select disabled={blocked} aria-label={name + ' 音量グループ'} value={group?.id ?? ''}
          onChange={e => reportRoutingResult(assignStudioTrackToVca(track.id, e.target.value || null))}>
          <option value="">なし</option>
          {project.vcaGroups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>
      <details className="mix-ch__sidechain">
        <summary>サイドチェイン</summary>
        <div className="mix-ch__routing-field">
          <label htmlFor={id}>音量を下げるきっかけ</label>
          <select id={id} aria-label={`${name} 音量を下げるきっかけ（サイドチェイン）`} value={config?.sourceTrackId ?? ''}
            disabled={blocked} onChange={e => change(e.target.value ? { sourceTrackId: e.target.value } : null)}>
            <option value="">なし</option>
            {project.tracks.filter(t => canSetSidechainSource(project, track.id, t.id))
              .map(t => <option key={t.id} value={t.id}>{accessibleTrackName(project.tracks, t)}</option>)}
          </select>
          {config && <>
            <label><input type="checkbox" checked={config.enabled} disabled={blocked}
              aria-label={name + ' サイドチェイン 有効'} onChange={e => change({ enabled: e.target.checked })} />有効</label>
            <label>深さ {Math.round(config.amount * 100)}%
              <input type="range" aria-label={`${name} サイドチェイン 深さ`} min={0} max={100}
                value={Math.round(config.amount * 100)}
                disabled={blocked} {...range.props}
                onChange={range.guard((e, token) => change({ amount: +e.target.value / 100 }, token))} />
            </label>
            <label>戻り {Math.round(config.releaseSeconds * 1000)}ms
              <input type="range" aria-label={`${name} サイドチェイン 戻り`} min={30} max={600}
                value={Math.round(config.releaseSeconds * 1000)}
                disabled={blocked} {...range.props}
                onChange={range.guard((e, token) => change({ releaseSeconds: +e.target.value / 1000 }, token))} />
            </label>
          </>}
        </div>
      </details>
      {canFreeze(track) && <>
        <button type="button" className="mini-btn" disabled={blocked || pending}
          aria-label={name + ' ' + action} aria-pressed={frozen} aria-busy={pending}
          onClick={() => {
            if (frozen) freeze.unfreezeTrack(track.id);
            else void freeze.freezeTrack(project, track.id);
          }}>{pending ? '処理中…' : action}</button>
        {frozen && <span className="mix-ch__routing-title">フリーズ中（編集すると自動解除）</span>}
        {repair && <>
          <span className="mix-ch__routing-title">{status === 'stale' ? '編集内容が変わりました' : '再レンダーが必要'}</span>
          <button type="button" className="mini-btn" aria-label={name + ' フリーズ解除'} disabled={blocked}
            onClick={() => freeze.unfreezeTrack(track.id)}>解除</button>
        </>}
      </>}
    </>
  );
}

function reportRoutingResult(
  result: StudioRoutingCommandResult | StudioMixerResult,
  successMessage = '',
): boolean {
  if (!result.ok) {
    pushToast(studioRoutingErrorMessage(result.code), 'error');
    return false;
  }
  if (result.changed && (successMessage.length > 0 || result.playbackStopped)) {
    pushToast(
      `${successMessage}${result.playbackStopped ? ' 再生を停止し、位置を保持しました。' : ''}`.trim(),
      'info',
    );
  }
  return true;
}

function RoutingControls(props: {
  track: Track;
  accessibleName: string;
  buses: readonly Track[];
}) {
  const { track, accessibleName, buses } = props;
  const rangeTransaction = useRangeTransaction(track.id);
  const routing = useStore((state) => state.project.audioRouting);
  const output = routing.outputs.find((route) => route.sourceTrackId === track.id);
  const sends = routing.sends.filter((send) => send.sourceTrackId === track.id);
  const mainBusId = output?.destination.type === 'bus' ? output.destination.trackId : null;
  const sendTargets = new Set(sends.map((send) => send.targetBusId));
  const availableNewTargets = buses.filter(
    (bus) => bus.id !== track.id && bus.id !== mainBusId && !sendTargets.has(bus.id),
  );
  const canAddSend = sends.length < MAX_AUDIO_SENDS_PER_SOURCE;
  const outputValue = output?.destination.type === 'bus'
    ? `bus:${output.destination.trackId}`
    : 'master';

  return (
    <details className="mix-ch__routing">
      <summary>経路</summary>
      <label className="mix-ch__routing-field">
        <span>出力</span>
        <select
          aria-label={`${accessibleName} 出力先`}
          value={outputValue}
          onChange={(event) => {
            const value = event.currentTarget.value;
            const result = value === 'master'
              ? setStudioTrackOutput(track.id, { type: 'master' })
              : setStudioTrackOutput(track.id, {
                  type: 'bus',
                  trackId: value.slice('bus:'.length),
                });
            reportRoutingResult(result, `${track.name}の出力先を変更しました。`);
          }}
        >
          <option value="master">マスター</option>
          {buses.filter((bus) => bus.id !== track.id).map((bus) => (
            <option key={bus.id} value={`bus:${bus.id}`}>
              {accessibleTrackName(buses, bus)}
            </option>
          ))}
        </select>
      </label>

      <div className="mix-ch__sends" aria-label={`${accessibleName} センド`}>
        <span className="mix-ch__routing-title">
          <Term id="send">センド</Term>
          <FeatureHint id="mixerRouting" />
        </span>
        {sends.length === 0 ? <small>追加したバスへ音を分けて送れます。</small> : null}
        {sends.map((send) => {
          const otherTargets = new Set(
            sends.filter((candidate) => candidate.id !== send.id).map((candidate) => candidate.targetBusId),
          );
          const targetBus = buses.find((bus) => bus.id === send.targetBusId);
          const targetName = targetBus ? accessibleTrackName(buses, targetBus) : 'バス';
          const sendAccessibleName = `${accessibleName} ${targetName}へのセンド`;
          return (
            <div className="mix-ch__send" key={send.id}>
              <label>
                <span className="visually-hidden">{sendAccessibleName}の送り先</span>
                <select
                  aria-label={`${sendAccessibleName}の送り先`}
                  value={send.targetBusId}
                  onChange={(event) => {
                    reportRoutingResult(
                      updateStudioAudioSend(send.id, { targetBusId: event.currentTarget.value }),
                      `${track.name}のセンド先を変更しました。`,
                    );
                  }}
                >
                  {buses
                    .filter((bus) =>
                      bus.id !== track.id &&
                      bus.id !== mainBusId &&
                      !otherTargets.has(bus.id))
                    .map((bus) => (
                      <option key={bus.id} value={bus.id}>{accessibleTrackName(buses, bus)}</option>
                    ))}
                </select>
              </label>
              <label className="mix-ch__send-enabled">
                <input
                  type="checkbox"
                  aria-label={`${sendAccessibleName}を有効にする`}
                  checked={send.enabled}
                  onChange={(event) => {
                    reportRoutingResult(
                      updateStudioAudioSend(send.id, { enabled: event.currentTarget.checked }),
                      '',
                    );
                  }}
                />
                有効
              </label>
              <label>
                <span className="visually-hidden">{sendAccessibleName}の位置</span>
                <select
                  aria-label={`${sendAccessibleName}の位置`}
                  value={send.position}
                  onChange={(event) => {
                    const position = event.currentTarget.value === 'pre-fader'
                      ? 'pre-fader'
                      : 'post-fader';
                    reportRoutingResult(
                      updateStudioAudioSend(send.id, { position }),
                      `${track.name}のセンド位置を変更しました。`,
                    );
                  }}
                >
                  <option value="post-fader">フェーダー後</option>
                  <option value="pre-fader">フェーダー前</option>
                </select>
              </label>
              <label className="mix-ch__send-gain">
                <span>量 {gainToDbLabel(send.gain)}</span>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.01}
                  value={send.gain}
                  aria-label={`${sendAccessibleName}の送り量`}
                  {...rangeTransaction.props}
                  onChange={rangeTransaction.guard((event) => {
                    reportRoutingResult(
                      updateStudioAudioSend(send.id, { gain: Number(event.currentTarget.value) }),
                      '',
                    );
                  })}
                />
              </label>
              <button
                type="button"
                className="mix-ch__send-remove"
                aria-label={`${sendAccessibleName}を削除`}
                onClick={() => {
                  reportRoutingResult(
                    removeStudioAudioSend(send.id),
                    `${track.name}のセンドを削除しました。`,
                  );
                }}
              >
                削除
              </button>
            </div>
          );
        })}
        {canAddSend && availableNewTargets.length > 0 ? (
          <label className="mix-ch__routing-field">
            <span className="visually-hidden">{accessibleName} センドを追加</span>
            <select
              aria-label={`${accessibleName} センドを追加`}
              value=""
              onChange={(event) => {
                const targetBusId = event.currentTarget.value;
                if (targetBusId.length === 0) return;
                reportRoutingResult(
                  addStudioAudioSend(track.id, targetBusId),
                  `${track.name}にセンドを追加しました。`,
                );
              }}
            >
              <option value="">センドを追加…</option>
              {availableNewTargets.map((bus) => (
                <option key={bus.id} value={bus.id}>{accessibleTrackName(buses, bus)}</option>
              ))}
            </select>
          </label>
        ) : null}
        {!canAddSend ? (
          <small>1つのトラックから追加できるセンドは最大{MAX_AUDIO_SENDS_PER_SOURCE}件です。</small>
        ) : null}
        {track.type !== 'bus' ? (
          <div className="mix-ch__reverb-return">
            <button
              type="button"
              className="mini-btn"
              aria-label={`${accessibleName} リバーブ用リターンを追加`}
              onClick={() => {
                const result = addStudioReverbReturn(track.id);
                reportRoutingResult(
                  result,
                  `${track.name}からリバーブ用リターンへ送りました。送る量は、センドのつまみで調整できます。`,
                );
                if (result.ok && !result.changed) {
                  pushToast(`${track.name}はリバーブ用リターンへのセンドはすでにあります。`, 'info');
                }
              }}
            >
              リバーブ用リターンを追加
            </button>
            <small>
              リターンは、いくつものトラックの音を少しずつ集めて、リバーブなどの効果をまとめてかけるための専用バスです。
            </small>
          </div>
        ) : null}
        <small>フェーダー前は音量・効果の前、フェーダー後は音量・効果・パンの後から送ります。</small>
      </div>
    </details>
  );
}

function LevelMeter(props: { level: MeterLevel; trackName: string }) {
  const { level, trackName } = props;
  const [latchedClip, setLatchedClip] = useState(false);
  const clipWarning = latchedClip || level.clipping;
  const rmsPercent = Math.min(100, Math.max(0, level.rms * 100));
  const peakPercent = Math.min(100, Math.max(0, level.peak * 100));
  const fillColor = level.clipping ? '#dc2626' : '#22c55e';
  const label = `${trackName} レベル RMS ${meterDbLabel(level.rms)} / Peak ${meterDbLabel(level.peak)}`;

  useEffect(() => {
    if (level.clipping) setLatchedClip(true);
  }, [level.clipping]);

  return (
    <div className="mix-ch__meter-col">
      <button
        type="button"
        className={`mix-ch__clip-lamp${clipWarning ? ' is-clipped' : ''}`}
        title={clipWarning ? 'クリップ警告（クリックで解除）' : 'クリップ状態'}
        aria-label={`${trackName} クリップ警告を解除`}
        disabled={!clipWarning}
        onClick={() => setLatchedClip(false)}
      />
      <div
        className="mix-ch__meter-bar"
        role="meter"
        aria-label={label}
        aria-valuemin={-60}
        aria-valuemax={0}
        aria-valuenow={Math.max(-60, Math.min(0, Math.round(20 * Math.log10(level.rms || 0.0001))))}
      >
        <span
          aria-hidden="true"
          className="mix-ch__meter-rms"
          style={{
            height: `${rmsPercent}%`,
            background: fillColor,
          }}
        />
        <span
          aria-hidden="true"
          className="mix-ch__meter-peak"
          style={{
            bottom: `${peakPercent}%`,
            background: level.clipping ? '#ef4444' : '#f59e0b',
          }}
        />
      </div>
      {level.clipping ? (
        <span role="alert" className="visually-hidden">
          音が大きすぎます
        </span>
      ) : null}
    </div>
  );
}

function EffectRack({ track, accessibleName }: { track: Track; accessibleName: string }) {
  const matchedPresetId = findMatchingChannelPresetId(track.effects);
  const matchedPreset =
    matchedPresetId && matchedPresetId !== 'flat-reset'
      ? getChannelPreset(matchedPresetId)
      : null;

  return (
    <div
      className="mix-ch__effects"
      aria-label={`${accessibleName} エフェクト`}
    >
      <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
        <span>音づくり</span>
        <select
          value=""
          aria-label={`${accessibleName} エフェクト追加`}
          onChange={(e) => {
            const type = e.target.value;
            if (isInsertEffectType(type)) addTrackEffect(track.id, type);
          }}
        >
          <option value="">追加する効果</option>
          {INSERT_EFFECT_TYPES.map((type) => (
            <option key={type} value={type}>
              {EFFECT_INFO[type].addLabel}
            </option>
          ))}
        </select>
        <select
          value={matchedPresetId && matchedPresetId !== 'flat-reset' ? matchedPresetId : ''}
          aria-label={`${accessibleName} 音づくりプリセット`}
          onChange={(e) => {
            const presetId = e.target.value;
            if (!isChannelPresetId(presetId)) return;
            const result = applyTrackChannelPreset(track.id, presetId);
            if (result.ok) {
              const message =
                presetId === 'flat-reset'
                  ? `「${result.trackName}」のエフェクトをリセットしました（元に戻すで取り消せます）。`
                  : `「${result.trackName}」に「${result.preset.label}」を適用しました（元に戻すで取り消せます）。`;
              pushToast(message, 'success');
            }
          }}
        >
          <option value="">プリセットから選ぶ…</option>
          {CHANNEL_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </select>
        {matchedPreset ? (
          <span style={{ color: 'var(--muted)', fontSize: 11, lineHeight: 1.35 }}>
            {matchedPreset.description}
          </span>
        ) : null}
      </div>

      {track.effects.length > 0 ? (
        <div style={{ display: 'grid', gap: 8 }}>
          {track.effects.map((effect, index) => (
            <EffectEditor
              key={effect.id}
              trackId={track.id}
              trackName={accessibleName}
              effect={effect}
              ordinal={
                track.effects
                  .slice(0, index + 1)
                  .filter((candidate) => candidate.type === effect.type).length
              }
            />
          ))}
        </div>
      ) : (
        <span style={{ color: 'var(--muted)', fontSize: 12 }}>効果なし</span>
      )}
    </div>
  );
}

function EffectEditor(props: {
  trackId: string;
  trackName: string;
  effect: EffectConfig;
  ordinal: number;
}) {
  const { trackId, trackName, effect, ordinal } = props;
  const syncId = useId();
  const bpm = useStore((state) => state.project.bpm);
  const rangeTransaction = useRangeTransaction(`${trackId}:${effect.id}`);

  if (!isInsertEffectType(effect.type)) {
    const effectLabel = `${trackName} 未対応の効果 ${ordinal}`;
    return (
      <div
        role="group"
        aria-label={effectLabel}
        style={{ display: 'grid', gap: 6, fontSize: 12 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <strong>未対応の効果</strong>
          <button
            type="button"
            className="mini-btn"
            aria-label={`${effectLabel}を削除`}
            onClick={() => removeTrackEffect(trackId, effect.id)}
            title="この効果を削除"
          >
            削除
          </button>
        </div>
        <span style={{ color: 'var(--muted)' }}>この効果はまだ調整できません。</span>
      </div>
    );
  }

  const normalized = normalizeEffectConfig(effect);
  const sync = effect.type === 'delay' ? normalized.params.tempoSync ?? 0 : 0;
  const info = EFFECT_INFO[effect.type];
  const effectLabel = `${trackName} ${info.label} ${ordinal}`;

  return (
    <div
      role="group"
      aria-label={effectLabel}
      style={{ display: 'grid', gap: 6, fontSize: 12 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <strong>{info.label} {ordinal}</strong>
        <button
          type="button"
          className="mini-btn"
          aria-label={`${effectLabel}を削除`}
          onClick={() => removeTrackEffect(trackId, effect.id)}
          title={`${info.label}を削除`}
        >
          削除
        </button>
      </div>
      <span style={{ color: 'var(--muted)' }}>{info.summary}</span>

      {effect.type === 'delay' && (
        <>
          <label htmlFor={syncId}>テンポ同期</label>
          <select
            id={syncId}
            aria-label={`${effectLabel} テンポ同期`}
            value={sync}
            onChange={(event) =>
              updateTrackEffectParam(trackId, effect.id, 'tempoSync', Number(event.target.value))}
          >
            {DELAY_SYNC_DIVISIONS.map(({ index, label }) => (
              <option key={index} value={index}>{label}</option>
            ))}
          </select>
        </>
      )}
      {PARAM_CONTROLS[effect.type].map((control) => {
        const synced = control.key === 'delayTime' && sync > 0;
        const value = normalized.params[control.key] ?? 0;
        return (
          <label key={control.key} style={{ display: 'grid', gap: 3 }}>
            <span>
              {control.label} {synced
                ? `${DELAY_SYNC_DIVISIONS[sync]!.label}（${Math.round(resolveDelaySeconds(normalized.params, bpm) * 1000)} ms）`
                : formatEffectParam(effect.type, control.key, value)}
            </span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={value}
              disabled={synced}
              aria-label={`${effectLabel} ${control.label}`}
              {...rangeTransaction.props}
              onChange={rangeTransaction.guard((e) =>
                updateTrackEffectParam(trackId, effect.id, control.key, Number(e.target.value)))}
            />
            <span
              aria-hidden="true"
              style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--muted)' }}
            >
              <span>{control.low}</span>
              <span>{control.high}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}
