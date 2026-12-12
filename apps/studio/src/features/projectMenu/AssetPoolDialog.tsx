import { useMemo } from 'react';
import type { Project } from '@cts/project-model';
import { summarizeProjectAssets } from '../../platform/assetPool';

export type AssetPoolDialogProps = Readonly<{
  project: Project;
  onAudition?: (assetId: string) => void;
  onRemoveUnused?: () => void;
}>;

/**
 * Project Asset Pool Browser (lazy-loaded).
 * Shows every AudioAsset, its duration, usage count across clips/takes,
 * and allows auditioning or safely pruning unused assets.
 */
export function AssetPoolDialog({
  project,
  onAudition,
  onRemoveUnused,
}: AssetPoolDialogProps) {
  const summaries = useMemo(() => summarizeProjectAssets(project), [project]);
  const unusedCount = summaries.filter((s) => s.unused).length;

  return (
    <section className="asset-pool" aria-label="プロジェクト素材プール">
      <div className="asset-pool__header">
        <h3>素材プール ({summaries.length}件)</h3>
        {unusedCount > 0 && onRemoveUnused ? (
          <button type="button" onClick={onRemoveUnused}>
            未使用素材を整理 ({unusedCount}件)
          </button>
        ) : null}
      </div>
      {summaries.length === 0 ? (
        <p className="asset-pool__empty">
          まだオーディオ素材がありません。録音またはファイル読込で追加できます。
        </p>
      ) : (
        <ul className="asset-pool__list">
          {summaries.map((item) => {
            const label = item.asset.availability === 'ready'
              ? item.asset.originalName
              : `未解決素材 (${item.asset.id})`;
            return (
              <li key={item.asset.id} className="asset-pool__item">
                <span className="asset-pool__name">{label}</span>
                <span className="asset-pool__meta">
                  {item.durationSeconds.toFixed(1)}秒 / 使用中 {item.totalRefCount}箇所
                  {item.unused ? ' (未使用)' : ''}
                </span>
                {item.asset.availability === 'ready' && onAudition ? (
                  <button type="button" onClick={() => onAudition(item.asset.id)}>
                    試聴
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default AssetPoolDialog;
