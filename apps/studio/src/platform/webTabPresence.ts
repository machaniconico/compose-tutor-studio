export const WEB_TAB_PRESENCE_LOCK_NAME = 'cts.web-tab.v1.presence';
let registered = false;

export function registerWebTabPresence(locks?: LockManager | null): void {
  if (registered) return;
  try {
    if (locks === undefined) locks = globalThis.navigator?.locks;
    if (typeof locks?.query !== 'function') return;
    registered = true;
    // The browser releases this shared lock when the document goes away.
    void locks.request(WEB_TAB_PRESENCE_LOCK_NAME, { mode: 'shared' },
      () => new Promise<void>(() => {})).catch(() => undefined);
  } catch {
    // Web Locks may be inaccessible in restricted browsing contexts.
  }
}

export function __resetWebTabPresenceForTest(): void {
  registered = false;
}
