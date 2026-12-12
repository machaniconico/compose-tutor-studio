import './quickTarget.css';

const WAIT_MS = 2000;
const HIGHLIGHT_MS = 1600;
const FOCUSABLE = 'summary, button, select, input, textarea, [tabindex="0"]';

let cancelPending: (() => void) | null = null;

/** 対象を開いて見える位置へ送り、一時的に強調してフォーカスする。 */
export function revealQuickTarget(
  element: HTMLElement,
  options: Readonly<{ focus?: HTMLElement | null; block?: ScrollLogicalPosition }> = {},
): void {
  if (element instanceof HTMLDetailsElement) element.open = true;
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  element.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: options.block ?? 'nearest' });
  element.classList.add('is-quick-highlighted');
  window.setTimeout(() => element.classList.remove('is-quick-highlighted'), HIGHLIGHT_MS);

  let target =
    options.focus ??
    element.querySelector<HTMLElement>('[data-quick-focus]') ??
    element.querySelector<HTMLElement>(FOCUSABLE);
  if (!target) {
    element.tabIndex = -1;
    target = element;
  }
  target.focus({ preventScroll: true });
}

/**
 * Scroll to, highlight and focus `[data-quick-target=key]`, waiting for lazily
 * mounted panels. The first look is deferred so it runs after the closing
 * dialog has restored focus to its trigger.
 */
export function focusQuickTarget(key: string): void {
  cancelPending?.();
  const selector = `[data-quick-target="${key}"]`;
  let observer: MutationObserver | null = null;

  const tryReveal = (): boolean => {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element || element.closest('[hidden]')) return false;
    stop();
    revealQuickTarget(element);
    return true;
  };
  const start = window.setTimeout(() => {
    if (tryReveal()) return;
    observer = new MutationObserver(() => void tryReveal());
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }, 0);
  const giveUp = window.setTimeout(() => stop(), WAIT_MS);
  function stop(): void {
    window.clearTimeout(start);
    window.clearTimeout(giveUp);
    observer?.disconnect();
    cancelPending = null;
  }
  cancelPending = stop;
}
