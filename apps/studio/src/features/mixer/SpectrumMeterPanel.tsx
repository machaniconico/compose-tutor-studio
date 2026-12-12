import { useMemo } from 'react';
import {
  aggregateSpectrumBands,
  measureRealtimeMeter,
  type SpectrumBand,
} from '../../audio/metering';

export type SpectrumMeterPanelProps = Readonly<{
  fftDb: ArrayLike<number>;
  timeDomainSamples: ArrayLike<number>;
  sampleRate?: number;
}>;

/**
 * Beginner-friendly 7-band musical spectrum analyzer & momentary LUFS/Peak meter.
 * Designed to be lazy-loaded via DeferredFeature so initial JS load stays lean.
 */
export function SpectrumMeterPanel({
  fftDb,
  timeDomainSamples,
  sampleRate = 48_000,
}: SpectrumMeterPanelProps) {
  const bands: SpectrumBand[] = useMemo(
    () => aggregateSpectrumBands(fftDb, sampleRate),
    [fftDb, sampleRate],
  );
  const meter = useMemo(
    () => measureRealtimeMeter(timeDomainSamples),
    [timeDomainSamples],
  );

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
    </section>
  );
}

export default SpectrumMeterPanel;
