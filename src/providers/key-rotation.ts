import { ProviderError } from '../errors.js';
import type { CompletionRequest, CompletionResponse, Provider } from './types.js';

/** Per-key failures: 429 is a temporary limit; 401/403 mean this key is bad (revoked, no access). */
const isRateLimit = (s: number | undefined): boolean => s === 429;
const isKeyRejected = (s: number | undefined): boolean => s === 401 || s === 403;

/**
 * One endpoint, several keys (free tiers rate-limit per key). Calls stay on the current key;
 * a 429 moves to the next key and retries at once. A 401/403 also moves on, and that key is
 * benched for the rest of the process (a revoked key in the pool must not stall a run). Only
 * when every key failed this way does the error reach the retry and failover logic: 429 when
 * any key was merely rate-limited, otherwise the auth error.
 */
const RATE_LIMIT_COOLDOWN_MS = 60_000;

export function withKeyRotation(
  clients: readonly Provider[],
  onRotate?: (from: number, to: number) => void,
  onKeyRejected?: (index: number, status: number) => void,
  cooldownMs = RATE_LIMIT_COOLDOWN_MS,
): Provider {
  const first = clients[0];
  if (!first) throw new Error('withKeyRotation needs at least one client');
  if (clients.length === 1) return first;
  let current = 0;
  const benched = new Set<number>();
  const cooledUntil = new Array<number>(clients.length).fill(0);
  return {
    name: first.name,
    async complete(req: CompletionRequest): Promise<CompletionResponse> {
      const now = Date.now();
      let lastErr: unknown;
      let lastLimit: unknown;
      const anyNotCooled = cooledUntil.some((t, idx) => !benched.has(idx) && t <= now);
      for (let tried = 0; tried < clients.length; tried++) {
        const i = (current + tried) % clients.length;
        // Benched keys are skipped while any other key is still usable.
        if (benched.has(i) && benched.size < clients.length) continue;
        // Skip recently rate-limited keys while at least one healthy uncooled key remains.
        if (anyNotCooled && (cooledUntil[i] ?? 0) > now) continue;
        try {
          const res = await (clients[i] as Provider).complete(req);
          cooledUntil[i] = 0;
          if (i !== current) {
            onRotate?.(current, i);
            current = i;
          }
          return res;
        } catch (err) {
          if (!(err instanceof ProviderError) || req.signal?.aborted) throw err;
          if (isKeyRejected(err.status)) {
            if (!benched.has(i)) {
              benched.add(i);
              onKeyRejected?.(i, err.status ?? 0);
            }
            lastErr = err;
            continue;
          }
          if (!isRateLimit(err.status)) throw err;
          cooledUntil[i] = Date.now() + cooldownMs;
          lastLimit = err;
        }
      }
      throw lastLimit ?? lastErr;
    },
  };
}
