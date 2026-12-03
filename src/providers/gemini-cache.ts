/**
 * Google Gemini Context Caching API Integration (Step 2.6).
 *
 * Implements context caching for Google Gemini models via `/v1beta/cachedContents`.
 *
 * Key behaviors:
 * 1. Requires minimum context size: 32,768 tokens (GEMINI_MIN_CACHE_TOKENS).
 * 2. Caches the stable system prefix, the tool declarations, and the stable
 *    message prefix (through the last cache breakpoint), keyed by SHA-256 digest.
 * 3. Reuse is delta-based: an entry covering an earlier prefix of the same
 *    conversation is reused and only the uncovered tail is sent, until the
 *    tail grows past RECREATE_DELTA_TOKENS and a fuller entry replaces it.
 * 4. Default TTL: 300 seconds (5 minutes). Reuses existing active caches before expiry.
 * 5. Graceful degradation: If the cache API returns 400, 404, or fails, degrades cleanly
 *    to standard un-cached requests without failing the agent cycle.
 */

import { createHash } from 'node:crypto';
import { estimateTokens } from '../core/tokens.js';
import { compareCodeUnits, stableJsonStringify } from './cache-pinning.js';
import { sanitizeGeminiSchema, toGeminiTools } from './gemini-schema.js';
import type { SystemBlock, ToolSpec } from './types.js';

export const GEMINI_MIN_CACHE_TOKENS = 32_768;
export const DEFAULT_GEMINI_CACHE_TTL_SECONDS = 300;
/** Uncovered tail size at which a fuller cache entry replaces the reused one. */
export const GEMINI_RECREATE_DELTA_TOKENS = 16_384;

export interface GeminiCacheEntry {
  name: string;
  model: string;
  /** Digest of model + stable system + tools (the entry's identity). */
  hash: string;
  /** Digest of the message prefix stored in the entry. */
  contentsHash: string;
  /** How many leading contents the entry covers. */
  prefixCount: number;
  tokenCount: number;
  expiresAt: number;
}

export interface GeminiCacheOptions {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  defaultTtlSeconds?: number;
}

/**
 * Structural view of a Gemini content turn (gemini.ts owns the precise part
 * types). The cache stores a prefix of these turns verbatim.
 */
export interface GeminiCacheContent {
  role?: string;
  parts?: readonly unknown[];
}

function hashContents(contents: readonly GeminiCacheContent[]): string {
  return createHash('sha256').update(stableJsonStringify(contents)).digest('hex');
}

/**
 * Deterministic SHA-256 digest of a cache entry's identity: model, stable
 * system blocks, and tool declarations (sorted by name, schemas sanitized and
 * key-sorted — the same bytes the cache stores). Volatile system blocks never
 * enter the digest: they are not cached. The stored message prefix is digested
 * separately (see {@link GeminiCacheEntry.contentsHash}) so an entry can be
 * reused for a longer prefix of the same conversation.
 */
export function computeGeminiCacheKey(
  model: string,
  system: readonly SystemBlock[],
  tools: readonly ToolSpec[],
): string {
  const hash = createHash('sha256');
  hash.update(model);
  for (const block of system) {
    if (!block.volatile) {
      hash.update(block.text);
    }
  }
  const sorted = [...tools].sort((a, b) => compareCodeUnits(a.name, b.name));
  for (const tool of sorted) {
    hash.update(tool.name);
    hash.update(tool.description);
    hash.update(stableJsonStringify(sanitizeGeminiSchema(tool.inputSchema)));
  }
  return hash.digest('hex');
}

/** Rough token estimate of cacheable contents, for the 32k gate and delta sizing. */
export function estimateGeminiContentsTokens(
  contents: readonly GeminiCacheContent[],
): number {
  let tokens = 0;
  for (const c of contents) {
    for (const p of c.parts ?? []) {
      if (p === null || typeof p !== 'object') continue;
      const part = p as Record<string, unknown>;
      if (typeof part.text === 'string') tokens += estimateTokens(part.text);
      else if (part.inlineData) tokens += 1_500;
      else tokens += estimateTokens(stableJsonStringify(part)) + 8;
    }
  }
  return tokens;
}

/**
 * Manages Google Gemini cachedContents lifecycle.
 */
export class GeminiCacheManager {
  private readonly caches = new Map<string, GeminiCacheEntry>();
  private readonly defaultTtl: number;

  constructor(private readonly opts: GeminiCacheOptions = {}) {
    this.defaultTtl = opts.defaultTtlSeconds ?? DEFAULT_GEMINI_CACHE_TTL_SECONDS;
  }

  /**
   * Look up an existing unexpired cache entry by identity digest.
   */
  get(hash: string): GeminiCacheEntry | undefined {
    const entry = this.caches.get(hash);
    if (!entry) return undefined;
    // Buffer 10s before expiry to avoid racing server-side eviction
    if (Date.now() >= entry.expiresAt - 10_000) {
      this.caches.delete(hash);
      return undefined;
    }
    return entry;
  }

  /**
   * Invalidate a cache entry (e.g. if the API returns 404 Not Found on usage).
   */
  invalidate(hashOrName: string): void {
    for (const [key, entry] of this.caches.entries()) {
      if (key === hashOrName || entry.name === hashOrName) {
        this.caches.delete(key);
      }
    }
  }

  /**
   * Resolve a cache entry for this request's stable prefix.
   *
   * `contents` is the request's cacheable message prefix (through the last
   * breakpoint). An existing entry whose stored prefix is a prefix of it is
   * reused while the uncovered tail stays under the recreate threshold; the
   * caller sends only `contents.slice(covered)` (plus newer turns). Otherwise
   * a new entry storing the full prefix replaces it.
   *
   * Degrades cleanly by returning undefined if the prefix is below 32k tokens,
   * if no API key is available, or if the server returns an error.
   */
  async getOrCreateCache(params: {
    model: string;
    system: readonly SystemBlock[];
    tools: readonly ToolSpec[];
    /** Stable message prefix to store in the cache (through the last breakpoint). */
    contents?: readonly GeminiCacheContent[];
    estimatedTokens: number;
    timeoutMs?: number;
  }): Promise<{ entry: GeminiCacheEntry; covered: number } | undefined> {
    const contents = params.contents ?? [];
    const hash = computeGeminiCacheKey(params.model, params.system, params.tools);
    const existing = this.get(hash);
    let matched: GeminiCacheEntry | undefined;
    if (existing && existing.prefixCount <= contents.length) {
      const coveredHash = hashContents(contents.slice(0, existing.prefixCount));
      if (coveredHash === existing.contentsHash) {
        matched = existing;
        const deltaTokens = estimateGeminiContentsTokens(contents.slice(existing.prefixCount));
        if (deltaTokens <= GEMINI_RECREATE_DELTA_TOKENS)
          return { entry: existing, covered: existing.prefixCount };
      }
    }
    // A matched entry stays usable if creating a fuller one fails below.
    const fallback = matched
      ? { entry: matched, covered: matched.prefixCount }
      : undefined;

    // Only context >= 32,768 tokens qualifies for Gemini context caching
    if (params.estimatedTokens < GEMINI_MIN_CACHE_TOKENS) {
      return fallback;
    }

    const apiKey = this.opts.apiKey;
    if (!apiKey) {
      return fallback;
    }

    const base = (this.opts.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(
      /\/+$/,
      '',
    );
    const url = `${base}/v1beta/cachedContents`;

    const nonVolatileSystem = params.system.filter((b) => !b.volatile);
    const toolsPayload = toGeminiTools(params.tools);

    const normalizedModel = params.model.startsWith('models/')
      ? params.model
      : `models/${params.model}`;

    const body = {
      model: normalizedModel,
      systemInstruction: nonVolatileSystem.length
        ? { parts: nonVolatileSystem.map((b) => ({ text: b.text })) }
        : undefined,
      tools: toolsPayload.length ? toolsPayload : undefined,
      contents: contents.length ? contents : undefined,
      ttl: `${String(this.defaultTtl)}s`,
    };

    try {
      const fetchFn = this.opts.fetch ?? fetch;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: stableJsonStringify(body),
        signal: AbortSignal.timeout(params.timeoutMs ?? 5_000),
      });

      if (!res.ok) {
        // Degrade cleanly on 400/404 or any API rejection
        return fallback;
      }

      const data = (await res.json()) as {
        name?: string;
        expireTime?: string;
        usageMetadata?: { totalTokenCount?: number };
      };

      if (!data.name) {
        return fallback;
      }

      const expiresAt = data.expireTime
        ? new Date(data.expireTime).getTime()
        : Date.now() + this.defaultTtl * 1000;

      const entry: GeminiCacheEntry = {
        name: data.name,
        model: normalizedModel,
        hash,
        contentsHash: hashContents(contents),
        prefixCount: contents.length,
        tokenCount: data.usageMetadata?.totalTokenCount ?? params.estimatedTokens,
        expiresAt,
      };

      this.caches.set(hash, entry);
      return { entry, covered: entry.prefixCount };
    } catch {
      // Degrade cleanly on network/timeout/parse errors
      return fallback;
    }
  }

  /** Current active cache count. */
  get size(): number {
    return this.caches.size;
  }

  /** Clears all cached entries. */
  clear(): void {
    this.caches.clear();
  }
}
