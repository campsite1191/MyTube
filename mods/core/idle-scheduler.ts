type IdleWindow = {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/**
 * Schedules non-critical initialization work after the initial frame/tick so
 * startup rendering and critical Innertube hooks run without contention.
 */
export function schedulePostFirstPaint(task: () => void): void {
  if (typeof window === 'undefined') {
    task();
    return;
  }

  const idleWindow = window as unknown as IdleWindow;
  if (typeof idleWindow.requestIdleCallback === 'function') {
    idleWindow.requestIdleCallback(task, { timeout: 1000 });
    return;
  }

  setTimeout(task, 0);
}

/**
 * Schedules non-critical work for idle time: `requestIdleCallback` with a
 * 1s timeout backstop where available, `setTimeout(0)` otherwise. Returns a
 * cancel function; aborting `signal` also cancels pending work. Runs
 * synchronously when there is no window (non-DOM test environments).
 */
export function scheduleIdleWork(task: () => void, signal?: AbortSignal): () => void {
  if (signal?.aborted) return () => {};
  let cancelled = false;
  let idleHandle: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    signal?.removeEventListener('abort', cancel);
    const idleWindow = typeof window !== 'undefined' ? (window as unknown as IdleWindow) : undefined;
    if (idleHandle !== null && typeof idleWindow?.cancelIdleCallback === 'function') {
      idleWindow.cancelIdleCallback(idleHandle);
    }
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
    }
  };

  const run = (): void => {
    signal?.removeEventListener('abort', cancel);
    if (!cancelled) task();
  };

  if (typeof window === 'undefined') {
    run();
    return cancel;
  }
  const idleWindow = window as unknown as IdleWindow;
  if (typeof idleWindow.requestIdleCallback === 'function') {
    idleHandle = idleWindow.requestIdleCallback(run, { timeout: 1000 });
  } else {
    timeoutHandle = setTimeout(run, 0);
  }
  signal?.addEventListener('abort', cancel, { once: true });
  return cancel;
}

/**
 * Resolves once the DOM has a root/body ready (immediately in non-DOM test
 * environments or when `document.readyState !== 'loading'`).
 */
export function waitForDomReady(): Promise<void> {
  if (typeof document === 'undefined' || document.readyState !== 'loading') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}

/**
 * Installs idempotent `<link rel="preconnect">` hints for external addon origins
 * matching each origin's socket-pool credential mode (`anonymous = true` for CORS
 * `fetch()`, `anonymous = false` for `no-cors` CSS/image loads).
 */
export function preconnectOrigins(
  origins: readonly string[],
  anonymous = true,
  targetDocument: Document | undefined = typeof document !== 'undefined' ? document : undefined
): void {
  const head = targetDocument?.head;
  if (!targetDocument || !head) return;
  const modeSelector = anonymous ? '[crossorigin="anonymous"]' : ':not([crossorigin])';

  for (const origin of origins) {
    if (!origin) continue;
    const existing =
      typeof targetDocument.querySelector === 'function'
        ? targetDocument.querySelector(`link[rel="preconnect"][href="${origin}"]${modeSelector}`)
        : null;
    if (existing) continue;

    const link = targetDocument.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    if (anonymous) {
      link.crossOrigin = 'anonymous';
    }
    head.appendChild(link);
  }
}
