import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from 'react';
import { getActiveFeatureHint } from '../common/featureHints';

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 6;

type TransportPopoverProps = {
  /** Accessible name of the popover panel. */
  label: string;
  triggerLabel: string;
  triggerTitle?: string;
  /** Defaults to the compact ▾ used next to the loop toggle. */
  triggerClassName?: string;
  triggerContent?: ReactNode;
  /** Changing this value closes the popover (e.g. the density mode). */
  resetKey?: string;
  /** `close` returns focus to the trigger; call it before opening a dialog. */
  children: (close: () => void) => ReactNode;
};

/**
 * Small non-modal popover for secondary transport settings.
 * Escape and outside clicks close it, and focus returns to the trigger.
 */
export function TransportPopover({
  label,
  triggerLabel,
  triggerTitle,
  triggerClassName = 'transport-bar__loop-more',
  triggerContent = <span aria-hidden="true">▾</span>,
  resetKey,
  children,
}: TransportPopoverProps) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback((): void => {
    triggerRef.current?.focus({ preventScroll: true });
    setOpen(false);
  }, []);

  useEffect(() => setOpen(false), [resetKey]);

  // `position: fixed` so that the horizontally scrolling mobile header never clips the panel.
  useLayoutEffect(() => {
    if (!open) return;
    const place = (): void => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const anchor = trigger.getBoundingClientRect();
      const maxLeft = window.innerWidth - panel.offsetWidth - VIEWPORT_MARGIN;
      panel.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(anchor.left, maxLeft))}px`;
      panel.style.top = `${anchor.bottom + TRIGGER_GAP}px`;
    };
    place();
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)');
    (first ?? panel)?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // A feature hint opened from inside the panel is portalled to <body>.
    const isInside = (target: Node): boolean =>
      rootRef.current?.contains(target) === true
      || (target instanceof Element && target.closest('.feature-hint__panel') !== null);
    const onKeyDown = (event: KeyboardEvent): void => {
      // The hint owns the first Escape; the next one closes this popover.
      if (event.key !== 'Escape' || getActiveFeatureHint() !== null) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !isInside(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, close]);

  // Tabbing out of the popover closes it without pulling focus back.
  const onBlur = (event: FocusEvent<HTMLSpanElement>): void => {
    const next = event.relatedTarget;
    if (!open || !(next instanceof Element)) return;
    if (rootRef.current?.contains(next) || next.closest('.feature-hint__panel')) return;
    setOpen(false);
  };

  return (
    <span ref={rootRef} className="transport-popover__root" onBlur={onBlur}>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={triggerLabel}
        title={triggerTitle ?? triggerLabel}
        onClick={() => setOpen((value) => !value)}
      >
        {triggerContent}
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          className="transport-popover"
          role="dialog"
          aria-label={label}
          tabIndex={-1}
        >
          {children(close)}
        </div>
      ) : null}
    </span>
  );
}
