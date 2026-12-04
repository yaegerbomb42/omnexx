import { describe, expect, it, vi } from 'vitest';
import {
  computeGeminiCacheKey,
  DEFAULT_GEMINI_CACHE_TTL_SECONDS,
  GEMINI_MIN_CACHE_TOKENS,
  GeminiCacheManager,
} from '../../../src/providers/gemini-cache.js';
import { GeminiProvider } from '../../../src/providers/gemini.js';
import type { CompletionRequest, SystemBlock, ToolSpec } from '../../../src/providers/types.js';

describe('Step 2.6: Google Gemini Context Caching API Integration', () => {
  it('computes deterministic SHA-256 ignoring volatile system blocks', () => {
    const system1: SystemBlock[] = [
      { text: 'You are an expert system.' },
      { text: 'Session ID: 12345 (Turn 1)', volatile: true },
    ];
    const system2: SystemBlock[] = [
      { text: 'You are an expert system.' },
      { text: 'Session ID: 99999 (Turn 42)', volatile: true },
    ];
    const tools: ToolSpec[] = [
      { name: 'read_file', description: 'reads', inputSchema: { type: 'object' } },
    ];

    const key1 = computeGeminiCacheKey('models/gemini-2.0-flash', system1, tools);
    const key2 = computeGeminiCacheKey('models/gemini-2.0-flash', system2, tools);

    expect(key1).toBe(key2);
    expect(key1.length).toBe(64); // SHA-256 hex
  });

  it('cache key is independent of tool order and schema key order', () => {
    const system: SystemBlock[] = [{ text: 'You are an expert system.' }];
    const toolsA: ToolSpec[] = [
      { name: 'zeta', description: 'z', inputSchema: { type: 'object', b: 2, a: 1 } },
      { name: 'alpha', description: 'a', inputSchema: { type: 'object' } },
    ];
    const toolsB: ToolSpec[] = [
      { name: 'alpha', description: 'a', inputSchema: { type: 'object' } },
      { name: 'zeta', description: 'z', inputSchema: { a: 1, type: 'object', b: 2 } },
    ];
    expect(computeGeminiCacheKey('m', system, toolsA)).toBe(
      computeGeminiCacheKey('m', system, toolsB),
    );
  });

  it('cache key hashes the sanitized schema (additionalProperties is invisible)', () => {
    const system: SystemBlock[] = [{ text: 'You are an expert system.' }];
    const strict: ToolSpec[] = [
      {
        name: 'read',
        description: 'r',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ];
    const plain: ToolSpec[] = [
      { name: 'read', description: 'r', inputSchema: { type: 'object', properties: {} } },
    ];
    expect(computeGeminiCacheKey('m', system, strict)).toBe(
      computeGeminiCacheKey('m', system, plain),
    );
  });

  it('skips caching and degrades cleanly when context is below 32k tokens', async () => {
    const fetchMock = vi.fn();
    const manager = new GeminiCacheManager({
      apiKey: 'test-key',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const cache = await manager.getOrCreateCache({
      model: 'models/gemini-2.0-flash',
      system: [{ text: 'Small system prompt' }],
      tools: [],
      estimatedTokens: 5_000, // < 32,768
    });

    expect(cache).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(manager.size).toBe(0);
  });

  it('creates and reuses cachedContents for context >= 32,768 tokens', async () => {
    let callCount = 0;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      callCount++;
      expect(url).toContain('/v1beta/cachedContents');
      const body = JSON.parse(init?.body as string) as { ttl?: string; model?: string };
      expect(body.ttl).toBe(`${String(DEFAULT_GEMINI_CACHE_TTL_SECONDS)}s`);
      expect(body.model).toBe('models/gemini-2.0-flash');

      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            name: 'cachedContents/cache_hash_123',
            expireTime: new Date(Date.now() + 300_000).toISOString(),
            usageMetadata: { totalTokenCount: 35_000 },
          }),
      });
    });

    const manager = new GeminiCacheManager({
      apiKey: 'test-key',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const system: SystemBlock[] = [{ text: 'Large codebase context... '.repeat(1000) }];
    const tools: ToolSpec[] = [{ name: 'read_file', description: 'read', inputSchema: {} }];

    // First call: creates cache
    const first = await manager.getOrCreateCache({
      model: 'gemini-2.0-flash',
      system,
      tools,
      estimatedTokens: GEMINI_MIN_CACHE_TOKENS + 1000,
    });

    expect(first).toBeDefined();
    expect(first?.entry.name).toBe('cachedContents/cache_hash_123');
    expect(first?.covered).toBe(0);
    expect(callCount).toBe(1);
    expect(manager.size).toBe(1);

    // Second call with same system & tools: cache hit in memory, no fetch
    const second = await manager.getOrCreateCache({
      model: 'gemini-2.0-flash',
      system,
      tools,
      estimatedTokens: GEMINI_MIN_CACHE_TOKENS + 1000,
    });

    expect(second?.entry).toBe(first?.entry);
    expect(callCount).toBe(1); // Reused without calling API again!
  });

  it('reuses an entry for a longer prefix of the same conversation (delta reuse)', async () => {
    let callCount = 0;
    const fetchMock = vi.fn().mockImplementation(() => {
      callCount++;
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            name: `cachedContents/cache_${callCount}`,
            expireTime: new Date(Date.now() + 300_000).toISOString(),
            usageMetadata: { totalTokenCount: 40_000 },
          }),
      });
    });
    const manager = new GeminiCacheManager({
      apiKey: 'test-key',
      fetch: fetchMock as unknown as typeof fetch,
    });
    const system: SystemBlock[] = [{ text: 'Large codebase context... '.repeat(1000) }];
    const turn = (role: string, text: string) => ({ role, parts: [{ text }] });
    const prefix = [turn('user', 'q1'), turn('model', 'a1')];

    const first = await manager.getOrCreateCache({
      model: 'gemini-2.0-flash',
      system,
      tools: [],
      contents: prefix,
      estimatedTokens: GEMINI_MIN_CACHE_TOKENS + 1000,
    });
    expect(first?.covered).toBe(2);
    expect(callCount).toBe(1);

    // The conversation grew by one exchange: the stored prefix still matches,
    // so the entry is reused and only the tail needs sending.
    const grown = [...prefix, turn('user', 'q2'), turn('model', 'a2')];
    const second = await manager.getOrCreateCache({
      model: 'gemini-2.0-flash',
      system,
      tools: [],
      contents: grown,
      estimatedTokens: GEMINI_MIN_CACHE_TOKENS + 2000,
    });
    expect(second?.entry).toBe(first?.entry);
    expect(second?.covered).toBe(2);
    expect(callCount).toBe(1);

    // A different conversation (prefix mismatch) recreates instead of reusing.
    const other = [turn('user', 'different'), turn('model', 'a1')];
    const third = await manager.getOrCreateCache({
      model: 'gemini-2.0-flash',
      system,
      tools: [],
      contents: other,
      estimatedTokens: GEMINI_MIN_CACHE_TOKENS + 1000,
    });
    expect(third?.entry).not.toBe(first?.entry);
    expect(third?.covered).toBe(2);
    expect(callCount).toBe(2);
  });

  it('integrates with GeminiProvider to pass cachedContent and map cachedContentTokenCount to cacheRead', async () => {
    const cacheMock = {
      name: 'cachedContents/cache_999',
      model: 'models/gemini-2.0-flash',
      hash: 'abc',
      contentsHash: 'def',
      prefixCount: 0,
      tokenCount: 40_000,
      expiresAt: Date.now() + 300_000,
    };

    const manager = new GeminiCacheManager({ apiKey: 'fake-key' });
    vi.spyOn(manager, 'getOrCreateCache').mockResolvedValue({ entry: cacheMock, covered: 0 });

    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as {
        cachedContent?: string;
        system_instruction?: unknown;
        contents?: { role?: string; parts?: { text?: string }[] }[];
      };
      expect(body.cachedContent).toBe('cachedContents/cache_999');
      // system_instruction and tools are omitted because they live in the cache
      expect(body.system_instruction).toBeUndefined();
      // …but the volatile clock block is NOT in the cache, so it must still be
      // sent, riding the first user content.
      expect(body.contents?.[0]?.parts?.[0]?.text).toBe('Clock: turn 7');

      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            candidates: [{ content: { parts: [{ text: 'Answer' }] }, finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 42_000,
              cachedContentTokenCount: 40_000,
              candidatesTokenCount: 150,
            },
          }),
      });
    });

    const provider = new GeminiProvider({
      apiKey: 'fake-key',
      timeoutMs: 5000,
      fetch: fetchMock as typeof fetch,
      cacheManager: manager,
    });

    const req: CompletionRequest = {
      model: 'gemini-2.0-flash',
      system: [{ text: 'x'.repeat(150_000) }, { text: 'Clock: turn 7', volatile: true }],
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      maxTokens: 1000,
      messageBreakpoints: [],
    };

    const res = await provider.complete(req);

    expect(res.content[0]).toEqual({ type: 'text', text: 'Answer' });
    expect(res.usage.cacheRead).toBe(40_000);
    expect(res.usage.uncached).toBe(2_000); // 42,000 - 40,000
    expect(res.usage.output).toBe(150);
  });

  it('caches the message prefix through the last breakpoint and sends only the tail', async () => {
    const manager = new GeminiCacheManager({ apiKey: 'fake-key' });
    const entry = {
      name: 'cachedContents/cache_prefix',
      model: 'models/gemini-2.0-flash',
      hash: 'abc',
      contentsHash: 'def',
      prefixCount: 2,
      tokenCount: 45_000,
      expiresAt: Date.now() + 300_000,
    };
    const spy = vi.spyOn(manager, 'getOrCreateCache').mockResolvedValue({ entry, covered: 2 });

    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as {
        cachedContent?: string;
        contents?: { role?: string; parts?: { text?: string }[] }[];
      };
      expect(body.cachedContent).toBe('cachedContents/cache_prefix');
      // Only the post-prefix turn is sent; the volatile clock rides it.
      expect(body.contents).toHaveLength(1);
      expect(body.contents?.[0]?.parts?.map((p) => p.text)).toEqual(['Clock: turn 9', 'q2']);
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            candidates: [{ content: { parts: [{ text: 'Answer' }] }, finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 45_100,
              cachedContentTokenCount: 45_000,
              candidatesTokenCount: 10,
            },
          }),
      });
    });

    const provider = new GeminiProvider({
      apiKey: 'fake-key',
      timeoutMs: 5000,
      fetch: fetchMock as typeof fetch,
      cacheManager: manager,
    });
    const req: CompletionRequest = {
      model: 'gemini-2.0-flash',
      system: [{ text: 'Stable system' }, { text: 'Clock: turn 9', volatile: true }],
      tools: [],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q1' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'a1 '.repeat(40_000) }] },
        { role: 'user', content: [{ type: 'text', text: 'q2' }] },
      ],
      maxTokens: 1000,
      messageBreakpoints: [0, 2],
    };
    const res = await provider.complete(req);
    expect(res.usage.cacheRead).toBe(45_000);

    // The prefix offered to the cache ends at the model turn (index 1), and its
    // size estimate clears the 32k gate on message tokens alone.
    const params = spy.mock.calls[0]?.[0];
    expect(params?.contents).toHaveLength(2);
    expect(params?.contents?.[1]?.role).toBe('model');
    expect(params?.estimatedTokens).toBeGreaterThanOrEqual(GEMINI_MIN_CACHE_TOKENS);
  });
});
