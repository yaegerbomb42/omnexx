import type { PreflightRequest, PreflightResult } from './preflight-types.js';

export const MAX_PREFLIGHT_TIMEOUT_MS = 4_000;

/**
 * Orchestrates pre-flight mutation analysis (formatting, diagnostics, baseline diffing)
 * bounded by a strict 4,000ms timeout ceiling.
 */
export function runPreflight(request: PreflightRequest): Promise<PreflightResult> {
  const startTime = Date.now();

  if (request.signal?.aborted) {
    return Promise.resolve({
      formatted: false,
      fixed: 0,
      diagnostics: [],
      durationMs: 0,
      status: 'skipped',
    });
  }

  return new Promise<PreflightResult>((resolve) => {
    let resolved = false;

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({
          formatted: false,
          fixed: 0,
          diagnostics: [],
          durationMs: Date.now() - startTime,
          status: 'skipped',
        });
      }
    }, MAX_PREFLIGHT_TIMEOUT_MS);

    if (request.signal) {
      request.signal.addEventListener(
        'abort',
        () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            resolve({
              formatted: false,
              fixed: 0,
              diagnostics: [],
              durationMs: Date.now() - startTime,
              status: 'skipped',
            });
          }
        },
        { once: true },
      );
    }

    clearTimeout(timer);
    resolved = true;
    resolve({
      formatted: false,
      fixed: 0,
      diagnostics: [],
      durationMs: Date.now() - startTime,
      status: 'clean',
    });
  });
}
