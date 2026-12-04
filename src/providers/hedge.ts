/**
 * Tail-latency speculative request hedging for low-cost pooled inference routes.
 *
 * Launches the secondary route only when the primary attempt exceeds `delayMs` (or fails early
 * with a failover-eligible error), resolves with whichever finishes first, and aborts the slower
 * controller with zero leaked timers or unhandled rejections.
 */

export const DEFAULT_HEDGE_DELAY_MS = 2_000;
/** Higher hedge grace once the sticky model holds >=3k cached prompt tokens (avoid spurious cold misses). */
export const WARM_HEDGE_DELAY_MS = 18_000;
/** Never speculatively hedge paid frontier models whose input price exceeds $1/MTok. */
export const MAX_HEDGE_INPUT_PRICE_PER_M = 1.0;

export interface HedgeModelSpec {
  provider: string;
  id: string;
  price: { input: number };
}

export interface HedgeOutcome<M, R> {
  model: M;
  response: R;
  winner: 'primary' | 'hedge';
  hedged: boolean;
  elapsedMs: number;
}

/** Whether hedging is economical and valid between two candidate models on this turn. */
export function canHedgePair(
  primary: HedgeModelSpec | undefined,
  backup: HedgeModelSpec | undefined,
  delayMs: number,
): boolean {
  if (!primary || !backup || delayMs <= 0) return false;
  if (`${primary.provider}:${primary.id}` === `${backup.provider}:${backup.id}`) return false;
  return (
    primary.price.input <= MAX_HEDGE_INPUT_PRICE_PER_M &&
    backup.price.input <= MAX_HEDGE_INPUT_PRICE_PER_M
  );
}

/**
 * Race `primary` against delayed `backup`. If `primary` settles before `delayMs`, `backup` is
 * never invoked. On winner completion, the loser's AbortController is aborted cleanly.
 */
export async function completeWithHedge<M extends HedgeModelSpec, R>(opts: {
  primary: M;
  backup: M;
  delayMs: number;
  signal?: AbortSignal;
  canFailover?: (err: unknown) => boolean;
  onAttemptError?: (model: M, err: unknown) => void;
  run: (model: M, signal: AbortSignal) => Promise<R>;
  now?: () => number;
}): Promise<HedgeOutcome<M, R>> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const primaryCtl = new AbortController();
  const backupCtl = new AbortController();

  const onParentAbort = (): void => {
    primaryCtl.abort();
    backupCtl.abort();
  };
  if (opts.signal?.aborted) {
    onParentAbort();
  } else {
    opts.signal?.addEventListener('abort', onParentAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let hedgeStarted = false;
  let settled = false;

  return new Promise<HedgeOutcome<M, R>>((resolve, reject) => {
    let primaryDone = false;
    let backupDone = false;
    let primaryErr: unknown;
    let backupErr: unknown;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      opts.signal?.removeEventListener('abort', onParentAbort);
    };

    const toErr = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

    const failIfAllDone = (): void => {
      if (settled) return;
      if (primaryDone && (!hedgeStarted || backupDone)) {
        settled = true;
        cleanup();
        reject(toErr(primaryErr ?? backupErr ?? new Error('hedged call failed')));
      }
    };

    const launchHedge = (): void => {
      if (settled || hedgeStarted || opts.signal?.aborted) return;
      hedgeStarted = true;
      void opts
        .run(opts.backup, backupCtl.signal)
        .then((response) => {
          backupDone = true;
          if (settled) return;
          settled = true;
          primaryCtl.abort();
          cleanup();
          resolve({
            model: opts.backup,
            response,
            winner: 'hedge',
            hedged: true,
            elapsedMs: now() - startedAt,
          });
        })
        .catch((err: unknown) => {
          backupDone = true;
          backupErr = err;
          if (!backupCtl.signal.aborted) opts.onAttemptError?.(opts.backup, err);
          failIfAllDone();
        });
    };

    timer = setTimeout(launchHedge, opts.delayMs);
    if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }

    void opts
      .run(opts.primary, primaryCtl.signal)
      .then((response) => {
        primaryDone = true;
        if (settled) return;
        settled = true;
        backupCtl.abort();
        cleanup();
        resolve({
          model: opts.primary,
          response,
          winner: 'primary',
          hedged: hedgeStarted,
          elapsedMs: now() - startedAt,
        });
      })
      .catch((err: unknown) => {
        primaryDone = true;
        primaryErr = err;
        if (!primaryCtl.signal.aborted) opts.onAttemptError?.(opts.primary, err);
        const allowFailover = opts.canFailover ? opts.canFailover(err) : true;
        if (!allowFailover && !settled) {
          settled = true;
          backupCtl.abort();
          cleanup();
          reject(toErr(err));
          return;
        }
        // Trigger hedge immediately rather than waiting out the remaining delay.
        if (!hedgeStarted && !settled && !opts.signal?.aborted) {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          launchHedge();
        }
        failIfAllDone();
      });
  });
}
