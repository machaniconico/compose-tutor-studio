// Fixed-position toast stack. Toasts originate from the tutorial bridge (lesson
// progress / completion) and the export/project menus (errors, confirmations).

import { useEffect, useRef } from 'react';
import { dismissToast, pauseToast, resumeToast, type Toast } from '../../state/tutorialBridgeStore';
import { useTutorialBridge } from './useTutorialBridge';

/** ホバー/フォーカスのどちらかが続く間は自動消去を止め、両方外れたら再開する。 */
function ToastItem({ t }: { t: Toast }) {
  const held = useRef({ hover: false, focus: false });
  // ホバー/フォーカス中にアンマウントされると leave/blur が来ないので、ここで必ず再開する。
  useEffect(() => {
    const h = held.current;
    return () => {
      if (h.hover || h.focus) {
        h.hover = false;
        h.focus = false;
        resumeToast(t.id);
      }
    };
  }, [t.id]);
  const set = (key: 'hover' | 'focus', on: boolean) => {
    const h = held.current;
    const was = h.hover || h.focus;
    h[key] = on;
    const now = h.hover || h.focus;
    if (now && !was) pauseToast(t.id);
    else if (!now && was) resumeToast(t.id);
  };
  return (
    <div
      className={`toast toast--${t.kind}`}
      role={t.kind === 'error' ? 'alert' : 'status'}
      aria-live={t.kind === 'error' ? 'assertive' : 'polite'}
      aria-atomic="true"
      onMouseEnter={() => set('hover', true)}
      onMouseLeave={() => set('hover', false)}
      onFocus={() => set('focus', true)}
      onBlur={() => set('focus', false)}
    >
      <span className="toast__msg">{t.message}</span>
      <button
        type="button"
        className="toast__close"
        aria-label="閉じる"
        onClick={() => dismissToast(t.id)}
      >
        ×
      </button>
    </div>
  );
}

/** Renders the live toast stack in the bottom-right corner. */
export function ToastStack() {
  const { toasts } = useTutorialBridge();
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" aria-label="お知らせ">
      {toasts.map((t) => (
        <ToastItem key={t.id} t={t} />
      ))}
    </div>
  );
}
