/**
 * Lightweight, zero-dependency API key pool rotator for high-throughput
 * stateless micro-execution (e.g. 14 Groq keys, 15 Mistral keys).
 */

export interface KeyEntry {
  key: string;
  cooldownUntilMs: number;
  failures: number;
}

export class ProviderKeyPool {
  private readonly entries: KeyEntry[];
  private cursor = 0;

  constructor(keys: readonly string[]) {
    const unique = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
    this.entries = unique.map((key) => ({ key, cooldownUntilMs: 0, failures: 0 }));
  }

  get size(): number {
    return this.entries.length;
  }

  /**
   * Pick the next available key not in cooldown, advancing round-robin cursor.
   * Returns undefined if the pool is empty or all keys are cooling down.
   */
  next(nowMs = Date.now()): string | undefined {
    const n = this.entries.length;
    if (n === 0) return undefined;
    for (let i = 0; i < n; i++) {
      const idx = (this.cursor + i) % n;
      const entry = this.entries[idx]!;
      if (entry.cooldownUntilMs <= nowMs) {
        this.cursor = (idx + 1) % n;
        return entry.key;
      }
    }
    return undefined;
  }

  /** Mark a key as rate-limited (429) or failing, placing it in cooldown. */
  markRateLimited(key: string, cooldownMs = 60_000, nowMs = Date.now()): void {
    const entry = this.entries.find((e) => e.key === key);
    if (!entry) return;
    entry.failures += 1;
    entry.cooldownUntilMs = nowMs + cooldownMs;
  }

  /** Reset failure count on a successful request. */
  markSuccess(key: string): void {
    const entry = this.entries.find((e) => e.key === key);
    if (!entry) return;
    entry.failures = 0;
    entry.cooldownUntilMs = 0;
  }
}

/**
 * Parse indexed or comma-separated keys for a provider from env-style records
 * (e.g. GROQ_API_KEY, GROQ_API_KEY_1..14, or GROQ_API_KEYS=k1,k2).
 */
export function loadKeysFromEnvMap(
  env: Readonly<Record<string, string | undefined>>,
  prefix: string,
): string[] {
  const keys: string[] = [];
  const base = env[`${prefix}_API_KEY`];
  if (base) keys.push(base);

  const list = env[`${prefix}_API_KEYS`];
  if (list) {
    for (const part of list.split(',')) {
      if (part.trim()) keys.push(part.trim());
    }
  }

  for (const [k, v] of Object.entries(env)) {
    if (v && k.startsWith(`${prefix}_API_KEY_`)) {
      keys.push(v);
    }
  }
  return [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
}
