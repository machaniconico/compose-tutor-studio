import { useEffect, useMemo, useRef, useState } from 'react';
import {
  aggregateSpectrumBands,
  createMasteringMeterState,
  evaluateMasteringTarget,
  MASTERING_TARGETS,
  updateMasteringMeter,
  type MasteringTargetId,
  measureRealtimeMeter,
  type SpectrumBand,
} from '../../audio/metering';

export type SpectrumMeterPanelProps = Readonly<{
  fftDb: ArrayLike<number>;
  timeDomainSamples: ArrayLike<number>;
  sampleRate?: number;
  deltaMs?: number;
}>;

/**
 * Beginner-friendly 7-band musical spectrum analyzer & momentary LUFS/Peak meter.
 * Designed to be lazy-loaded via DeferredFeature so initial JS load stays lean.
 */
export function SpectrumMeterPanel({
  fftDb,
  timeDomainSamples,
  sampleRate = 48_000,
  deltaMs = timeDomainSamples.length / sampleRate * 1_000,
}: SpectrumMeterPanelProps) {
  const bands: SpectrumBand[] = useMemo(
    () => aggregateSpectrumBands(fftDb, sampleRate),
    [fftDb, sampleRate],
  );
  const meter = useMemo(
    () => measureRealtimeMeter(timeDomainSamples),
    [timeDomainSamples],
  );

  const [mastering, setMastering] = useState(createMasteringMeterState);
  const [targetId, setTargetId] = useState<MasteringTargetId>('streaming');
  const lastFrame = useRef<{ samples: ArrayLike<number>; deltaMs: number } | null>(null);
  useEffect(() => {
    if (lastFrame.current?.samples === timeDomainSamples && lastFrame.current.deltaMs === deltaMs) return;
    lastFrame.current = { samples: timeDomainSamples, deltaMs };
    setMastering((state) => updateMasteringMeter(state, timeDomainSamples, deltaMs));
  }, [timeDomainSamples, deltaMs]);

  const target = MASTERING_TARGETS[targetId];
  const { deltaLufs, peakExceeded, advice } = evaluateMasteringTarget(mastering, targetId);

  const lufsLabel = Number.isFinite(meter.momentaryLufs)
    ? `${meter.momentaryLufs.toFixed(1)} LUFS`
    : '— LUFS';
  const peakLabel = Number.isFinite(meter.peakDb)
    ? `${meter.peakDb.toFixed(1)} dBTP`
    : '— dBTP';

  return (
    <section className="meter-panel" aria-label="スペクトラム・ラウドネスメーター">
      <div className="meter-panel__header">
        <span className="meter-panel__metric" data-testid="meter-lufs">
          ラウドネス: {lufsLabel}
        </span>
        <span
          className={`meter-panel__metric${meter.clipping ? ' is-clipping' : ''}`}
          data-testid="meter-peak"
        >
          ピーク: {peakLabel}
          {meter.clipping ? ' (音割れ注意)' : ''}
        </span>
      </div>
      <div className="meter-panel__bars" role="list" aria-label="周波数帯域バランス">
        {bands.map((band) => (
          <div
            key={band.label}
            className="meter-panel__band"
            role="listitem"
            title={`${band.label} (${band.minHz}–${band.maxHz} Hz): ${band.hint}`}
          >
            <div className="meter-panel__bar-track">
              <div
                className="meter-panel__bar-fill"
                style={{ height: `${Math.round(band.level * 100)}%` }}
              />
            </div>
            <span className="meter-panel__band-label">{band.label}</span>
          </div>
        ))}
      </div>
      <section className="mastering-meter" aria-label="マスタリングメーター">
        <h3>マスタリングメーター</h3>
        <dl className="mastering-meter__readings">
          <dt title="直近3秒間の音の大きさ">Short-term LUFS</dt>
          <dd data-testid="meter-short-term">{formatReading(mastering.shortTermLufs, 'LUFS')}</dd>
          <dt title="計測開始からの平均的な音の大きさ">Integrated LUFS</dt>
          <dd data-testid="meter-integrated">{formatReading(mastering.integratedLufs, 'LUFS')}</dd>
          <dt title="計測開始からの最も高いピーク">Peak Hold</dt>
          <dd data-testid="meter-peak-hold">{formatReading(mastering.peakHoldDb, 'dBFS')}</dd>
          <dt title="瞬間のピークと平均レベルの差">ダイナミクス (dB)</dt>
          <dd data-testid="meter-crest-factor">{formatReading(mastering.crestFactorDb, 'dB')}</dd>
        </dl>
        <label>
          目標ラウドネス基準
          <select
            aria-label="目標ラウドネス基準"
            value={targetId}
            onChange={(event) => setTargetId(event.currentTarget.value as MasteringTargetId)}
          >
            {Object.entries(MASTERING_TARGETS).map(([id, option]) => (
              <option key={id} value={id}>{option.label} ({option.lufs.toFixed(1)} LUFS)</option>
            ))}
          </select>
        </label>
        <p className="mastering-meter__target">
          ピーク目標 {target.peakDbTp.toFixed(1)} dBTP
          {deltaLufs !== null && ` / 目標との差 ${deltaLufs >= 0 ? '+' : ''}${deltaLufs.toFixed(1)} LUFS`}
        </p>
        <p className={peakExceeded ? 'is-clipping' : undefined}>{advice}</p>
        <small>画面表示中の抜き取り計測による概算です。ピークの比較にはサンプル値を使います。</small>
        <button type="button" className="mini-btn" onClick={() => setMastering(createMasteringMeterState())}>
          計測をリセット
        </button>
      </section>
    </section>
  );
}

function formatReading(value: number | null, unit: string): string {
  return value === null ? '未計測' : `${value.toFixed(1)} ${unit}`;
}

export default SpectrumMeterPanel;
