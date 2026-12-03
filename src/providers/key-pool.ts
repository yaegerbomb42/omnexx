import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Lightweight, zero-dependency API key pool rotator for high-throughput
 * micro-execution (e.g. 14 Groq keys, 15 Mistral keys, 7 Nvidia keys).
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
      const entry = this.entries[idx];
      if (entry && entry.cooldownUntilMs <= nowMs) {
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

/**
 * Parse a `keys.env` file (`export KEY=VAL` or `KEY=VAL` lines) into an env map,
 * without overwriting keys already present in `baseEnv`.
 */
export async function loadKeysEnvIntoMap(
  configHome: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Promise<Record<string, string | undefined>> {
  const merged: Record<string, string | undefined> = { ...baseEnv };
  try {
    const raw = await readFile(join(configHome, 'keys.env'), 'utf8');
    for (const [k, v] of Object.entries(parseKeysEnv(raw))) {
      if (k && !merged[k] && v) merged[k] = v;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return merged;
}

/** The keys file next to the user config: `~/.config/omnexx/keys.env`. */
export const KEYS_ENV_FILE = 'keys.env';

/**
 * Parse a dotenv-style keys file: `NAME=value` lines, optional `export `, optional single or
 * double quotes, `#` comments and blank lines. Lines that aren't an env assignment are skipped.
 */
export function parseKeysEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let value = m[2] ?? '';
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2] ?? '';
    else value = value.replace(/\s+#.*$/, '');
    if (m[1]) out[m[1]] = value;
  }
  return out;
}

/**
 * The env var *names* holding a provider's keys, in rotation order: `PREFIX_API_KEY`, then
 * `PREFIX_API_KEY_1..n` numerically. Only set, non-empty ones count. Names (never values) are
 * what an endpoint's `api_key_envs` stores.
 */
export function keyEnvNames(
  env: Readonly<Record<string, string | undefined>>,
  prefix: string,
): string[] {
  const base = `${prefix}_API_KEY`;
  const numbered = Object.keys(env)
    .map((k) => ({ k, n: new RegExp(`^${base}_(\\d+)$`).exec(k)?.[1] }))
    .filter((e): e is { k: string; n: string } => e.n !== undefined)
    .sort((a, b) => Number(a.n) - Number(b.n))
    .map((e) => e.k);
  return [base, ...numbered].filter((k) => Boolean(env[k]?.trim()));
}

/** A pool over every key `loadKeysFromEnvMap` finds for `prefix`. */
export function poolFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  prefix: string,
): ProviderKeyPool {
  return new ProviderKeyPool(loadKeysFromEnvMap(env, prefix));
}
