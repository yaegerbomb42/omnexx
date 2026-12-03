/**
 * Per-call turn timeout for the daemon's model calls.
 *
 * A hung provider request must never wedge a daemon turn: `turnTimeoutSignal`
 * derives a signal that fires when EITHER the parent (breaker/daemon) signal
 * aborts OR the timeout elapses, and that derived signal is what reaches
 * `provider.complete` — so the HTTP request is actually cancelled, not merely
 * raced and abandoned (the old `Promise.race` timeout left the request in
 * flight, billing, while the daemon failed over and paid twice).
 *
 * Timeout semantics: a timeout is NON-FAILOVER within the turn. A route that
 * hangs for the full timeout is deeply broken; the caller settles the
 * abandoned attempt's estimated cost (the provider may still bill it) and
 * surfaces a {@link TurnTimeoutError} as a turn error. The next turn retries
 * the chain fresh, and the circuit breaker bounds repeated hangs.
 */
import { ProviderError } from '../errors.js';

/**
 * Default per-call timeout for daemon model calls (executor turns + planner
 * attempts). The wiring layer overrides it from
 * `[autonomous.circuit_breakers] turn_timeout_sec` once that config field
 * lands; until then this constant keeps hung calls bounded in production.
 */
export const DEFAULT_TURN_TIMEOUT_MS = 300_000;

/** A provider call that exceeded its turn timeout and was aborted. */
export class TurnTimeoutError extends ProviderError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`daemon turn timed out after ${timeoutMs}ms`, { retryable: true });
    this.name = 'TurnTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export interface TurnTimeout {
  /** Signal to pass to `provider.complete`: parent abort OR timeout. */
  signal: AbortSignal;
  /** True when the timeout (not the parent) fired. */
  timedOut(): boolean;
  /** Clear the timer. Call when the provider call settles. */
  dispose(): void;
}

/**
 * Derive a per-call signal from `parent` plus a `timeoutMs` deadline.
 * `timeoutMs <= 0` disables the timeout (parent passes through unchanged).
 * `parent` may be undefined (planner without a daemon signal): the timeout
 * alone bounds the call.
 */
export function turnTimeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): TurnTimeout {
  if (timeoutMs <= 0) {
    return {
      signal: parent ?? new AbortController().signal,
      timedOut: () => false,
      dispose: () => undefined,
    };
  }
  const ctl = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    ctl.abort(new TurnTimeoutError(timeoutMs));
  }, timeoutMs);
  // The daemon loop keeps the process alive; the deadline timer must not.
  timer.unref();
  const signal = parent ? AbortSignal.any([parent, ctl.signal]) : ctl.signal;
  return {
    signal,
    timedOut: () => fired,
    dispose: () => {
      clearTimeout(timer);
    },
  };
}
