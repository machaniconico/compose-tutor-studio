import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { placeTooltip, type TipPlacement } from './Term';
import {
  closeFeatureHint,
  findFeatureHint,
  getActiveFeatureHint,
  getFeatureHintsSnapshot,
  isFeatureHintSeen,
  markFeatureHintSeen,
  openFeatureHint,
  subscribeActiveFeatureHint,
  subscribeFeatureHints,
} from './featureHints';
import './featureHint.css';

// 静的描画(renderToStaticMarkup)では常に「何も開いていない」。
const getNoActiveFeatureHint = () => null;
const getNoSeenSnapshot = () => '';

/**
 * 特定機能の小さな `?` ヒント。クリックまたは Enter で開閉する非モーダルのポップアップ。
 * `autoShowOnce` のヒントは、未既読なら最初の表示時に一度だけ自動で開く。
 * 画面操作はブロックせず、Escape・外クリック・×で閉じる。同時に開くのはアプリ全体で 1 件まで。
 */
export function FeatureHint({ id }: { id: string }) {
  const entry = findFeatureHint(id);
  const owner = useId();
  const panelId = useId();
  const titleId = useId();
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<TipPlacement | null>(null);
  const active = useSyncExternalStore(subscribeActiveFeatureHint, getActiveFeatureHint, getNoActiveFeatureHint);
  useSyncExternalStore(subscribeFeatureHints, getFeatureHintsSnapshot, getNoSeenSnapshot);
  const open = entry !== undefined && active?.owner === owner;
  const needsAck = entry?.autoShowOnce === true && !isFeatureHintSeen(id);
  const autoShowOnce = entry?.autoShowOnce === true;

  // 初回自動表示。別のヒントが開いていれば邪魔しない。フォーカスは奪わない。
  useEffect(() => {
    if (autoShowOnce && !isFeatureHintSeen(id)) openFeatureHint(id, owner, { auto: true });
  }, [autoShowOnce, id, owner]);

  // 手動で開いたときだけフォーカスをパネルへ移し、キーボードでも ×・「わかった」へ届くようにする。
  // 位置が決まって visibility: hidden が外れた後に 1 回だけ移す(hidden 中の focus は無効なため)。
  const pendingManualFocusRef = useRef(false);
  useLayoutEffect(() => {
    if (!open) {
      pendingManualFocusRef.current = false;
      return;
    }
    if (placement !== null && pendingManualFocusRef.current) {
      pendingManualFocusRef.current = false;
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [open, placement]);

  // 画面から消えるときは、開いたままの状態を残さない。
  useEffect(() => () => closeFeatureHint(owner), [owner]);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    const place = () => {
      const btn = btnRef.current;
      const panel = panelRef.current;
      if (!btn || !panel) return;
      const a = btn.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      const pos = placeTooltip(
        { left: a.left, top: a.top, width: a.width, height: a.height },
        { width: p.width, height: p.height },
        { width: window.innerWidth, height: window.innerHeight },
      );
      // 上下どちらにも収まらない時も、画面内に収める。
      const top = Math.max(8, Math.min(pos.top, window.innerHeight - 8 - p.height));
      setPlacement({ ...pos, top });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      const focusInside = panelRef.current?.contains(document.activeElement) ?? false;
      closeFeatureHint(owner);
      if (focusInside) btnRef.current?.focus();
    };
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (btnRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      closeFeatureHint(owner);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, owner]);

  if (!entry) return null;

  const close = () => {
    closeFeatureHint(owner);
    btnRef.current?.focus();
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="feature-hint__btn"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${entry.title}のヒントを表示`}
        onClick={() => {
          if (open) {
            closeFeatureHint(owner);
          } else {
            pendingManualFocusRef.current = true;
            openFeatureHint(id, owner);
          }
        }}
      >
        ?
      </button>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              id={panelId}
              role="region"
              tabIndex={-1}
              aria-labelledby={titleId}
              className={placement?.above ? 'feature-hint__panel is-above' : 'feature-hint__panel'}
              style={
                placement
                  ? { left: placement.left, top: placement.top }
                  : { left: 0, top: 0, visibility: 'hidden' }
              }
            >
              <div className="feature-hint__head">
                <strong id={titleId}>{entry.title}</strong>
                <button
                  type="button"
                  className="feature-hint__close"
                  aria-label="ヒントを閉じる"
                  onClick={close}
                >
                  ×
                </button>
              </div>
              <p>{entry.summary}</p>
              <p>{entry.whenToUse}</p>
              {entry.tip ? <p className="feature-hint__tip">{entry.tip}</p> : null}
              {needsAck ? (
                <button
                  type="button"
                  className="feature-hint__ack"
                  onClick={() => {
                    markFeatureHintSeen(id);
                    close();
                  }}
                >
                  わかった（今後は表示しない）
                </button>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
