import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Fingerprint-keyed replay for read-only orientation tools (outline, read_symbol).
 * A result replays only while every file it depended on keeps the same stat
 * fingerprint (size + mtime + ctime + inode); any edit changes the fingerprint
 * and the next call re-executes. Fingerprints are taken before the read they
 * guard, so a file changed mid-read stores a stale fingerprint and the next
 * call misses — the cache can waste a re-execution, never serve stale content.
 */

export interface StatFingerprint {
  fingerprint: string;
  size: number;
}

/** Stat fingerprint of one file; undefined when missing or not a regular file. */
export async function statFingerprint(abs: string): Promise<StatFingerprint | undefined> {
  // Bigint stat for nanosecond mtime/ctime: millisecond floats can collide
  // on a same-size edit landing in the same tick.
  const s = await stat(abs, { bigint: true }).catch(() => undefined);
  if (!s?.isFile()) return undefined;
  return {
    fingerprint: `${String(s.size)}:${String(s.mtimeNs)}:${String(s.ctimeNs)}:${String(s.ino)}`,
    size: Number(s.size),
  };
}

/** Fingerprint string of one file; undefined when missing or not a regular file. */
export async function fileFingerprint(abs: string): Promise<string | undefined> {
  return (await statFingerprint(abs))?.fingerprint;
}

/**
 * One signature for a set of files under `root`: sha256 over sorted
 * `rel\0fingerprint` lines (missing files marked, so deletions invalidate too).
 * Costs one stat per file — the cheap alternative to re-reading the set.
 */
export async function treeSignature(root: string, relFiles: readonly string[]): Promise<string> {
  const sorted = [...relFiles].sort();
  const fps = await Promise.all(sorted.map((f) => fileFingerprint(join(root, f))));
  const hash = createHash('sha256');
  sorted.forEach((f, i) => hash.update(`${f}\0${fps[i] ?? 'missing'}\n`));
  return hash.digest('hex');
}

export interface ReplayStats {
  hits: number;
  misses: number;
  stores: number;
  evictions: number;
  entries: number;
  weight: number;
}

interface Entry<T> {
  signature: string;
  value: T;
  weight: number;
}

/**
 * Bounded LRU cache keyed by request, validated by fingerprint signature.
 * A signature mismatch is a miss and drops the stale entry. Entries heavier
 * than the whole budget are never stored. Failures are the caller's to keep
 * out: only store successful results.
 */
export class FingerprintCache<T> {
  readonly #entries = new Map<string, Entry<T>>();
  #weight = 0;
  #hits = 0;
  #misses = 0;
  #stores = 0;
  #evictions = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxWeight: number,
    private readonly weightOf: (value: T) => number,
  ) {}

  get(key: string, signature: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) {
      this.#misses++;
      return undefined;
    }
    if (entry.signature !== signature) {
      this.#drop(key, entry);
      this.#misses++;
      return undefined;
    }
    // LRU touch: re-insert as most recent.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    this.#hits++;
    return entry.value;
  }

  set(key: string, signature: string, value: T): void {
    const weight = this.weightOf(value);
    if (weight > this.maxWeight) return;
    const prior = this.#entries.get(key);
    if (prior) this.#drop(key, prior);
    this.#entries.set(key, { signature, value, weight });
    this.#weight += weight;
    this.#stores++;
    while (this.#entries.size > this.maxEntries || this.#weight > this.maxWeight) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      const entry = this.#entries.get(oldest);
      if (!entry) break;
      this.#drop(oldest, entry);
      this.#evictions++;
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#weight = 0;
    this.#hits = 0;
    this.#misses = 0;
    this.#stores = 0;
    this.#evictions = 0;
  }

  stats(): ReplayStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      stores: this.#stores,
      evictions: this.#evictions,
      entries: this.#entries.size,
      weight: this.#weight,
    };
  }

  #drop(key: string, entry: Entry<T>): void {
    this.#entries.delete(key);
    this.#weight -= entry.weight;
  }
}
