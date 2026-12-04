import { describe, expect, it, vi } from 'vitest';
import { computePrefixHash } from '../../../src/agent/context.js';
import { AnthropicProvider } from '../../../src/providers/anthropic.js';
import {
  cacheKeyFor,
  pinPrefix,
  prefixHash,
  stableJsonStringify,
} from '../../../src/providers/cache-pinning.js';
import {
  ANTHROPIC_MAX_BREAKPOINTS,
  injectPromptCaching,
  type CacheableMessage,
} from '../../../src/providers/cache-headers.js';
import { GeminiProvider } from '../../../src/providers/gemini.js';
import { toChatMessages } from '../../../src/providers/openai-compat.js';
import { ResponsesProvider } from '../../../src/providers/responses.js';
import { CacheMeter } from '../../../src/telemetry/cache-meter.js';
import type { CompletionRequest, SystemBlock, ToolSpec } from '../../../src/providers/types.js';

describe('Subsystem 3 Audit: Provider Wire Protocols, Dual-Breakpoints & KV-Cache Pinning', () => {
  describe('1. Prefix Cache Stability (Level 0 & Level 1)', () => {
    const baseTools: ToolSpec[] = [
      {
        name: 'edit',
        description: 'Edit a file',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      {
        name: 'bash',
        description: 'Run a shell command',
        inputSchema: {
          type: 'object',
          properties: { command: { type: 'string' }, timeout: { type: 'number' } },
          required: ['command'],
        },
      },
    ];

    const baseSystem: SystemBlock[] = [
      { text: 'Core identity: Lead Orchestrator', volatile: false },
      { text: 'Repository map and structural overview', volatile: false },
      { text: 'Clock: 2026-11-08T18:00:00Z (Turn 1)', volatile: true },
    ];

    it('volatile clock ticks do NOT mutate the prefix hash', () => {
      const hash1 = prefixHash({ system: baseSystem, tools: baseTools });

      const advancedClockSystem: SystemBlock[] = [
        { text: 'Core identity: Lead Orchestrator', volatile: false },
        { text: 'Repository map and structural overview', volatile: false },
        { text: 'Clock: 2026-11-08T18:05:42Z (Turn 2, 5m later)', volatile: true },
      ];

      const hash2 = prefixHash({ system: advancedClockSystem, tools: baseTools });
      expect(hash1).toBe(hash2);
    });

    it('computePrefixHash in context.ts is unaffected by volatile block changes', () => {
      const hash1 = computePrefixHash(baseTools, baseSystem, 'anchor-plan-v1');

      const mutatedClockSystem: SystemBlock[] = [
        { text: 'Core identity: Lead Orchestrator', volatile: false },
        { text: 'Repository map and structural overview', volatile: false },
        { text: 'Clock: 2026-11-08T18:10:00Z (Turn 3)', volatile: true },
      ];

      const hash2 = computePrefixHash(baseTools, mutatedClockSystem, 'anchor-plan-v1');
      expect(hash1).toBe(hash2);
    });

    it('tool inputSchema key order differences yield identical prefix hashes', () => {
      const toolsOrderA: ToolSpec[] = [
        {
          name: 'tool_test',
          description: 'test',
          inputSchema: { b: 2, a: 1, nested: { z: 9, y: 8 } },
        },
      ];

      const toolsOrderB: ToolSpec[] = [
        {
          name: 'tool_test',
          description: 'test',
          inputSchema: { a: 1, b: 2, nested: { y: 8, z: 9 } },
        },
      ];

      const hashA = prefixHash({ system: baseSystem, tools: toolsOrderA });
      const hashB = prefixHash({ system: baseSystem, tools: toolsOrderB });
      expect(hashA).toBe(hashB);
    });

    it('pinPrefix positions all stable blocks before volatile blocks and sets cacheBreakpoint on last stable', () => {
      const mixed: SystemBlock[] = [
        { text: 'volatile 1', volatile: true },
        { text: 'stable 1', volatile: false },
        { text: 'volatile 2', volatile: true },
        { text: 'stable 2', volatile: false },
      ];

      const pinned = pinPrefix(mixed);
      expect(pinned.length).toBe(4);
      expect(pinned[0]?.text).toBe('stable 1');
      expect(pinned[0]?.volatile).toBe(false);
      expect(pinned[1]?.text).toBe('stable 2');
      expect(pinned[1]?.cacheBreakpoint).toBe(true);
      expect(pinned[2]?.text).toBe('volatile 1');
      expect(pinned[2]?.volatile).toBe(true);
      expect(pinned[3]?.text).toBe('volatile 2');
      expect(pinned[3]?.volatile).toBe(true);
    });

    it('pinPrefix marks the last stable block even when nothing is volatile', () => {
      // A single-block system (a helper subagent's) must still get its breakpoint.
      const pinned = pinPrefix([{ text: 'Helper system prompt', volatile: false }]);
      expect(pinned).toHaveLength(1);
      expect(pinned[0]?.cacheBreakpoint).toBe(true);

      const multi = pinPrefix([
        { text: 'stable 1', volatile: false },
        { text: 'stable 2', volatile: false },
      ]);
      expect(multi[0]?.cacheBreakpoint).toBeUndefined();
      expect(multi[1]?.cacheBreakpoint).toBe(true);
    });

    it('cacheKeyFor produces a stable shard key for the session across turns', () => {
      const key1 = cacheKeyFor('run-1234', 'abcdef0123456789extra');
      const key2 = cacheKeyFor('run-1234', 'abcdef0123456789diff');
      expect(key1).toBe('omnexx-run-1234-abcdef0123456789');
      expect(key2).toBe('omnexx-run-1234-abcdef0123456789');
    });
  });

  describe('2. Anthropic Max-4 Breakpoint Budget Compliance', () => {
    it('AnthropicProvider.buildParams strictly adheres to max 4 cache_control breakpoints', () => {
      const provider = new AnthropicProvider({
        apiKey: 'sk-ant-test-key-12345',
        cacheTtl: '5m',
        timeoutMs: 10_000,
      });

      const req: CompletionRequest = {
        model: 'claude-3-7-sonnet-20250219',
        maxTokens: 4096,
        system: [
          { text: 'Stable system instruction 1', volatile: false },
          { text: 'Stable system instruction 2', volatile: false },
          { text: 'Volatile turn clock', volatile: true },
        ],
        tools: [
          { name: 't1', description: 'tool 1', inputSchema: {} },
          { name: 't2', description: 'tool 2', inputSchema: {} },
        ],
        // Request 10 message breakpoints
        messageBreakpoints: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        messages: Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: [{ type: 'text', text: `Message content turn ${i}` }],
        })),
      };

      const params = provider.buildParams(req);

      // Count breakpoints
      let count = 0;
      for (const t of params.tools ?? []) {
        if ('cache_control' in t && t.cache_control) count++;
      }
      if (Array.isArray(params.system)) {
        for (const s of params.system) {
          if ('cache_control' in s && s.cache_control) count++;
        }
      }
      for (const m of params.messages) {
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if ('cache_control' in b && b.cache_control) count++;
          }
        }
      }

      expect(count).toBeLessThanOrEqual(ANTHROPIC_MAX_BREAKPOINTS);
      expect(count).toBe(4);
    });

    it('injectPromptCaching caps injected breakpoints at 4 across long message sequences', () => {
      const messages: CacheableMessage[] = [
        { role: 'system', content: 'System block 1' },
        { role: 'system', content: 'System block 2' },
        ...Array.from({ length: 15 }, (_, i) => ({
          role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
          content: `Turn line ${i}`,
        })),
      ];

      const injected = injectPromptCaching(messages, 'anthropic');
      let annotated = 0;
      for (const m of injected) {
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            const blockWithCache = b as { cache_control?: unknown };
            if (blockWithCache.cache_control) annotated++;
          }
        }
      }

      expect(annotated).toBeLessThanOrEqual(4);
    });
  });

  describe('3. OpenAI / DeepSeek Deterministic JSON Key Ordering', () => {
    it('stableJsonStringify deeply sorts object keys alphabetically', () => {
      const unsorted = {
        zeta: 'last',
        alpha: 1,
        nested: {
          zebra: 100,
          apple: 200,
          list: [{ y: 2, x: 1 }],
        },
      };

      const serialized = stableJsonStringify(unsorted);
      expect(serialized).toBe(
        '{"alpha":1,"nested":{"apple":200,"list":[{"x":1,"y":2}],"zebra":100},"zeta":"last"}',
      );
    });

    it('toChatMessages formats assistant tool calls with deterministic sorted JSON arguments', () => {
      const req: CompletionRequest = {
        model: 'gpt-4o',
        maxTokens: 4096,
        messageBreakpoints: [],
        system: [{ text: 'System instruction', volatile: false }],
        tools: [],
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_123',
                name: 'edit_file',
                input: { path: 'src/app.ts', content: 'export const x = 1;', mode: 'write' },
              },
            ],
          },
        ],
      };

      const chatMessages = toChatMessages(req);
      const assistantMsg = chatMessages.find((m) => m.role === 'assistant');
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg?.tool_calls?.[0]?.function.name).toBe('edit_file');

      const rawArgs = assistantMsg?.tool_calls?.[0]?.function.arguments ?? '';
      // Keys must be alphabetical: content, mode, path
      expect(rawArgs).toBe('{"content":"export const x = 1;","mode":"write","path":"src/app.ts"}');
    });
  });

  describe('4. CacheMeter Telemetry & Token Parsing', () => {
    it('computes accurate hit ratio and dollar savings across turns', () => {
      const meter = new CacheMeter();

      meter.recordTurn(CacheMeter.fromAnthropic(10_000, 8_000));
      meter.recordTurn(CacheMeter.fromOpenAI(10_000, 8_500));
      meter.recordTurn(CacheMeter.fromDeepSeek(10_000, 7_500, 7_500));

      expect(meter.turns).toBe(3);
      expect(meter.promptTotal).toBe(30_000);
      expect(meter.cachedTotal).toBe(24_000);

      const ratio = meter.getTurnRatio();
      expect(ratio).toBeCloseTo(0.8, 2);

      const stats = meter.getSessionStats();
      expect(stats.overallHitRatio).toBeCloseTo(0.8, 2);
      expect(stats.estimatedDollarSavings).toBeGreaterThan(0);
    });

    it('returns zero ratio safely when promptTotal is 0', () => {
      const meter = new CacheMeter();
      expect(meter.getTurnRatio()).toBe(0);
      expect(meter.getSessionStats().overallHitRatio).toBe(0);
    });
  });

  describe('5. Responses Wire Determinism & Cache Telemetry', () => {
    const tools: ToolSpec[] = [
      { name: 'zeta', description: 'z', inputSchema: { type: 'object', b: 2, a: 1 } },
      { name: 'alpha', description: 'a', inputSchema: { type: 'object' } },
    ];
    const systemAt = (clock: string): SystemBlock[] => [
      { text: 'Stable core', volatile: false },
      { text: clock, volatile: true },
      { text: 'Stable codemap', volatile: false },
    ];
    const reqAt = (clock: string, toolOrder: ToolSpec[]): CompletionRequest => ({
      model: 'gpt-5',
      maxTokens: 100,
      messageBreakpoints: [0],
      promptCacheKey: 'omnexx-run-1',
      system: systemAt(clock),
      tools: toolOrder,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'do it' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c1', name: 'alpha', input: { z: 1, a: 2 } }],
        },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'c1', content: 'done' }] },
      ],
    });

    function captureBodies(responses: unknown[]): { bodies: string[]; fetchFn: typeof fetch } {
      const bodies: string[] = [];
      let i = 0;
      const fetchFn = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        bodies.push(init?.body as string);
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(responses[Math.min(i++, responses.length - 1)]),
        });
      }) as unknown as typeof fetch;
      return { bodies, fetchFn };
    }

    it('volatile clock changes leave system item and tools byte-identical', async () => {
      const { bodies, fetchFn } = captureBodies([
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      await p.complete(reqAt('Clock: T1', tools));
      await p.complete(reqAt('Clock: T2', [...tools].reverse()));

      const b1 = JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>;
      const b2 = JSON.parse(bodies[1] ?? '{}') as Record<string, unknown>;
      const input1 = b1.input as Record<string, unknown>[];
      const input2 = b2.input as Record<string, unknown>[];

      // System item: stable blocks only, identical across clock ticks.
      expect(input1[0]).toEqual({ role: 'system', content: 'Stable core\n\nStable codemap' });
      expect(input2[0]).toEqual(input1[0]);
      // Tools: sorted by name regardless of input order, byte-identical.
      expect(JSON.stringify(b1.tools)).toBe(JSON.stringify(b2.tools));
      expect((b1.tools as { name: string }[]).map((t) => t.name)).toEqual(['alpha', 'zeta']);
      // Volatile clock rides the first user item.
      const firstUser = input1.find((it) => it.role === 'user');
      expect(JSON.stringify(firstUser)).toContain('Clock: T1');
      expect(JSON.stringify(input2.find((it) => it.role === 'user'))).toContain('Clock: T2');
      // Cache routing key is sent.
      expect(b1.prompt_cache_key).toBe('omnexx-run-1');
    });

    it('emits top-level function_call/function_call_output items with sorted arguments', async () => {
      const { bodies, fetchFn } = captureBodies([
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      await p.complete(reqAt('Clock: T1', tools));
      const input = (JSON.parse(bodies[0] ?? '{}') as { input: Record<string, unknown>[] }).input;
      const call = input.find((it) => it.type === 'function_call');
      expect(call).toMatchObject({ call_id: 'c1', name: 'alpha', arguments: '{"a":2,"z":1}' });
      const output = input.find((it) => it.type === 'function_call_output');
      expect(output).toMatchObject({ call_id: 'c1', output: 'done' });
      // Not nested inside message content.
      for (const it of input) {
        if (Array.isArray(it.content))
          for (const part of it.content as Record<string, unknown>[])
            expect(part.type).not.toBe('function_call');
      }
    });

    it('parses cached tokens into cacheRead and maps message items', async () => {
      const { fetchFn } = captureBodies([
        {
          model: 'gpt-5',
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }],
          usage: {
            input_tokens: 1000,
            output_tokens: 5,
            input_tokens_details: { cached_tokens: 800 },
          },
        },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      const res = await p.complete(reqAt('Clock: T1', tools));
      expect(res.content).toEqual([{ type: 'text', text: 'hello' }]);
      expect(res.usage).toMatchObject({ uncached: 200, cacheRead: 800, output: 5 });
    });

    it('maps toolChoice none and named-function choices', async () => {
      const { bodies, fetchFn } = captureBodies([
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      await p.complete({ ...reqAt('Clock: T1', tools), toolChoice: { type: 'none' } });
      await p.complete({
        ...reqAt('Clock: T1', tools),
        toolChoice: { type: 'tool', name: 'alpha' },
      });
      expect((JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>).tool_choice).toBe('none');
      expect((JSON.parse(bodies[1] ?? '{}') as Record<string, unknown>).tool_choice).toEqual({
        type: 'function',
        name: 'alpha',
      });
    });

    it('is stateless: store:false, encrypted reasoning requested, captured and replayed', async () => {
      const { bodies, fetchFn } = captureBodies([
        {
          model: 'gpt-5',
          status: 'completed',
          output: [
            {
              type: 'reasoning',
              id: 'rs_1',
              summary: [{ type: 'summary_text', text: 'thinking' }],
              encrypted_content: 'enc-abc',
            },
            { type: 'function_call', call_id: 'c9', name: 'alpha', arguments: '{}' },
          ],
          usage: {},
        },
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      const res = await p.complete(reqAt('Clock: T1', tools));
      expect(res.reasoning).toBe('thinking');
      expect(res.content[0]).toMatchObject({ type: 'opaque', provider: 'responses' });

      const b1 = JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>;
      expect(b1.store).toBe(false);
      expect(b1.include).toEqual(['reasoning.encrypted_content']);

      await p.complete({
        ...reqAt('Clock: T2', tools),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'do it' }] },
          { role: 'assistant', content: res.content },
          { role: 'user', content: [{ type: 'tool_result', toolUseId: 'c9', content: 'ok' }] },
        ],
      });
      const input = (JSON.parse(bodies[1] ?? '{}') as { input: Record<string, unknown>[] }).input;
      const reasoningIdx = input.findIndex((it) => it.type === 'reasoning');
      const callIdx = input.findIndex((it) => it.type === 'function_call');
      expect(reasoningIdx).toBeGreaterThan(-1);
      // Replay carries the encrypted state, not a server-side id reference.
      expect(input[reasoningIdx]).toEqual({
        type: 'reasoning',
        encrypted_content: 'enc-abc',
        summary: [{ type: 'summary_text', text: 'thinking' }],
      });
      expect(reasoningIdx).toBeLessThan(callIdx);
    });

    it('drops id-only reasoning from older history instead of sending a dangling reference', async () => {
      const { bodies, fetchFn } = captureBodies([
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      await p.complete({
        ...reqAt('Clock: T1', tools),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'do it' }] },
          {
            role: 'assistant',
            content: [
              {
                type: 'opaque',
                provider: 'responses',
                block: {
                  type: 'reasoning',
                  id: 'rs_old',
                  summary: [{ type: 'summary_text', text: 'thinking' }],
                },
              },
              { type: 'tool_use', id: 'c9', name: 'alpha', input: {} },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', toolUseId: 'c9', content: 'ok' }] },
        ],
      });
      const input = (JSON.parse(bodies[0] ?? '{}') as { input: Record<string, unknown>[] }).input;
      expect(input.some((it) => it.type === 'reasoning')).toBe(false);
      expect(input.some((it) => it.type === 'function_call')).toBe(true);
    });

    it('captures encrypted reasoning even when the item carries no id', async () => {
      const { bodies, fetchFn } = captureBodies([
        {
          model: 'gpt-5',
          status: 'completed',
          output: [
            { type: 'reasoning', summary: [], encrypted_content: 'enc-noid' },
            { type: 'function_call', call_id: 'c9', name: 'alpha', arguments: '{}' },
          ],
          usage: {},
        },
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);
      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });
      const res = await p.complete(reqAt('Clock: T1', tools));
      expect(res.content[0]).toMatchObject({ type: 'opaque', provider: 'responses' });
      await p.complete({
        ...reqAt('Clock: T2', tools),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'do it' }] },
          { role: 'assistant', content: res.content },
          { role: 'user', content: [{ type: 'tool_result', toolUseId: 'c9', content: 'ok' }] },
        ],
      });
      const input = (JSON.parse(bodies[1] ?? '{}') as { input: Record<string, unknown>[] }).input;
      expect(input.find((it) => it.type === 'reasoning')).toEqual({
        type: 'reasoning',
        encrypted_content: 'enc-noid',
      });
    });
  });

  describe('6. Gemini Wire Determinism, Schema Subset & Thought Signatures', () => {
    const gtools: ToolSpec[] = [
      {
        name: 'zeta',
        description: 'z',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            u: { type: ['string', 'null'] },
            c: { const: 'x' },
            r: {
              type: 'object',
              propertyNames: { type: 'string' },
              additionalProperties: { type: 'number' },
            },
            o: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            f: { type: 'string', format: 'uuid' },
            n: { type: 'integer', enum: [1, 2] },
          },
        },
      },
      { name: 'alpha', description: 'a', inputSchema: { type: 'object' } },
    ];
    const greq = (clock: string): CompletionRequest => ({
      model: 'gemini-2.0-flash',
      maxTokens: 100,
      messageBreakpoints: [0],
      system: [
        { text: 'Stable core', volatile: false },
        { text: clock, volatile: true },
      ],
      tools: gtools,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });

    function captureBodies(responses: unknown[]): { bodies: string[]; fetchFn: typeof fetch } {
      const bodies: string[] = [];
      let i = 0;
      const fetchFn = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        bodies.push(init?.body as string);
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(responses[Math.min(i++, responses.length - 1)]),
        });
      }) as unknown as typeof fetch;
      return { bodies, fetchFn };
    }
    const okResponse = {
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 },
    };

    it('stable system_instruction and sorted declarations are clock-independent', async () => {
      const { bodies, fetchFn } = captureBodies([okResponse]);
      const p = new GeminiProvider({ apiKey: 'k', timeoutMs: 5000, fetch: fetchFn });
      await p.complete(greq('Clock: T1'));
      await p.complete({ ...greq('Clock: T2'), tools: [...gtools].reverse() });

      const b1 = JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>;
      const b2 = JSON.parse(bodies[1] ?? '{}') as Record<string, unknown>;
      expect(b1.system_instruction).toEqual({ parts: [{ text: 'Stable core' }] });
      expect(b2.system_instruction).toEqual(b1.system_instruction);
      expect(JSON.stringify(b1.tools)).toBe(JSON.stringify(b2.tools));
      const decls = (b1.tools as { functionDeclarations: { name: string }[] }[])[0]
        ?.functionDeclarations;
      expect(decls?.map((d) => d.name)).toEqual(['alpha', 'zeta']);
      // Volatile clock rides the first user content, ahead of the message text.
      const contents = b1.contents as { parts: { text?: string }[] }[];
      expect(contents[0]?.parts.map((pt) => pt.text)).toEqual(['Clock: T1', 'hi']);
    });

    it('rewrites schemas into the Gemini OpenAPI subset', async () => {
      const { bodies, fetchFn } = captureBodies([okResponse]);
      const p = new GeminiProvider({ apiKey: 'k', timeoutMs: 5000, fetch: fetchFn });
      await p.complete(greq('Clock: T1'));
      const body = bodies[0] ?? '';
      expect(body).not.toContain('additionalProperties');
      expect(body).not.toContain('propertyNames');
      expect(body).not.toContain('oneOf');
      expect(body).not.toContain('uuid');

      const decls = (
        JSON.parse(body) as {
          tools: {
            functionDeclarations: { name: string; parameters: Record<string, unknown> }[];
          }[];
        }
      ).tools[0]?.functionDeclarations;
      const zeta = decls?.find((d) => d.name === 'zeta');
      const props = zeta?.parameters.properties as Record<string, Record<string, unknown>>;
      expect(props.u).toMatchObject({ type: 'string', nullable: true });
      expect(props.c).toMatchObject({ type: 'string', enum: ['x'] });
      // Record schemas widen to a free-form object (propertyNames/additionalProperties dropped).
      expect(props.r).toMatchObject({ type: 'object' });
      expect(props.o?.anyOf).toHaveLength(2);
      expect(props.f).toMatchObject({ type: 'string' });
      expect(props.f?.format).toBeUndefined();
      expect(props.n?.anyOf).toEqual([
        { type: 'integer', minimum: 1, maximum: 1 },
        { type: 'integer', minimum: 2, maximum: 2 },
      ]);
    });

    it('maps toolChoice to toolConfig modes', async () => {
      const { bodies, fetchFn } = captureBodies([okResponse]);
      const p = new GeminiProvider({ apiKey: 'k', timeoutMs: 5000, fetch: fetchFn });
      await p.complete({ ...greq('Clock: T1'), toolChoice: { type: 'none' } });
      await p.complete({ ...greq('Clock: T1'), toolChoice: { type: 'tool', name: 'alpha' } });
      expect((JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>).toolConfig).toEqual({
        functionCallingConfig: { mode: 'NONE' },
      });
      expect((JSON.parse(bodies[1] ?? '{}') as Record<string, unknown>).toolConfig).toEqual({
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['alpha'] },
      });
    });

    it('round-trips thoughtSignatures on functionCall parts and keeps call ids unique', async () => {
      const { bodies, fetchFn } = captureBodies([
        {
          candidates: [
            {
              content: {
                parts: [
                  { text: 'reasoning...', thought: true, thoughtSignature: 'sig-thought' },
                  { functionCall: { name: 'alpha', args: { x: 1 } }, thoughtSignature: 'sig-call' },
                ],
              },
              finishReason: 'TOOL_CALL',
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 },
        },
        okResponse,
      ]);
      const p = new GeminiProvider({ apiKey: 'k', timeoutMs: 5000, fetch: fetchFn });
      const first = await p.complete({
        ...greq('Clock: T1'),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_0', name: 'alpha', input: {} }],
          },
          { role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_0', content: 'ok' }] },
        ],
      });
      expect(first.reasoning).toBe('reasoning...');
      const call = first.content.find((b) => b.type === 'tool_use');
      // Seeded past the history's existing call_0, so ids never collide across turns.
      expect(call).toMatchObject({ id: 'call_1', name: 'alpha' });

      await p.complete({
        ...greq('Clock: T2'),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', content: first.content },
          {
            role: 'user',
            content: [{ type: 'tool_result', toolUseId: 'call_1', content: 'done' }],
          },
        ],
      });
      const body = JSON.parse(bodies[1] ?? '{}') as {
        contents: { role?: string; parts?: Record<string, unknown>[] }[];
      };
      const modelTurn = body.contents.find((c) => c.role === 'model');
      expect(modelTurn?.parts?.[0]).toMatchObject({
        thought: true,
        thoughtSignature: 'sig-thought',
      });
      expect(modelTurn?.parts?.[1]).toMatchObject({ thoughtSignature: 'sig-call' });
      expect(modelTurn?.parts?.[1]?.functionCall).toMatchObject({ name: 'alpha' });
      const resultTurn = body.contents.at(-1);
      expect(resultTurn?.parts?.[0]?.functionResponse).toMatchObject({ name: 'alpha' });
    });
  });

  describe('7. Responses Stateless Reasoning Replay (main)', () => {
    function captureBodies(responses: Record<string, unknown>[]) {
      const bodies: string[] = [];
      let idx = 0;
      const fetchFn: typeof fetch = (_url, init) => {
        bodies.push(typeof init?.body === 'string' ? init.body : '');
        const payload = responses[idx++] ?? {
          model: 'gpt-5',
          status: 'completed',
          output: [],
          usage: {},
        };
        return Promise.resolve(
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      };
      return { bodies, fetchFn };
    }

    const reqAt = (clockText: string): CompletionRequest => ({
      model: 'gpt-5',
      system: [
        { text: 'static', volatile: false },
        { text: clockText, volatile: true },
      ],
      tools: [{ name: 'alpha', description: 'a', inputSchema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'do it' }] }],
      maxTokens: 100,
      messageBreakpoints: [],
    });

    it('replays encrypted reasoning with store:false and drops id-only reasoning blocks', async () => {
      const { bodies, fetchFn } = captureBodies([
        {
          model: 'gpt-5',
          status: 'completed',
          output: [
            {
              type: 'reasoning',
              id: 'rs_1',
              summary: [{ type: 'summary_text', text: 'thinking' }],
              encrypted_content: 'enc-abc',
            },
            { type: 'function_call', call_id: 'c9', name: 'alpha', arguments: '{}' },
          ],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 80 },
            output_tokens: 12,
          },
        },
        { model: 'gpt-5', status: 'completed', output: [], usage: {} },
      ]);

      const p = new ResponsesProvider({
        name: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        timeoutMs: 5000,
        fetch: fetchFn,
      });

      const res = await p.complete(reqAt('Clock: T1'));
      expect(res.reasoning).toBe('thinking');
      expect(res.usage).toEqual({
        uncached: 20,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRead: 80,
        output: 12,
      });

      const b1 = JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>;
      expect(b1.store).toBe(false);
      expect(b1.include).toEqual(['reasoning.encrypted_content']);

      await p.complete({
        ...reqAt('Clock: T2'),
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'do it' }] },
          {
            role: 'assistant',
            content: [
              ...res.content,
              {
                type: 'opaque',
                provider: 'responses',
                block: {
                  type: 'reasoning',
                  id: 'rs_dangling',
                  summary: [{ type: 'summary_text', text: 'old' }],
                },
              },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', toolUseId: 'c9', content: 'ok' }] },
        ],
      });

      const input = (JSON.parse(bodies[1] ?? '{}') as { input: Record<string, unknown>[] }).input;
      const reasoningItems = input.filter((it) => it.type === 'reasoning');
      expect(reasoningItems).toEqual([
        {
          type: 'reasoning',
          encrypted_content: 'enc-abc',
          summary: [{ type: 'summary_text', text: 'thinking' }],
        },
      ]);
      expect(input.some((it) => it.type === 'function_call_output')).toBe(true);
    });
  });
});
