import { describe, expect, it } from 'vitest';
import { budgetSchema } from '../../../src/config/schema.js';
import { runAgentLoop } from '../../../src/agent/loop.js';
import type { OmnexxEvent } from '../../../src/core/events.js';
import { ProviderError } from '../../../src/errors.js';
import { canHedgePair, completeWithHedge } from '../../../src/providers/hedge.js';
import type {
  CompletionRequest,
  CompletionResponse,
  Provider,
} from '../../../src/providers/types.js';
import { FakeClock } from '../../support/clock.js';
import { makeRepo } from '../../support/harness.js';
import { toolContext } from '../../support/tool-context.js';

const cheapModel = (provider: string, id: string) => ({
  provider,
  alias: id,
  id,
  price: {
    id,
    input: 0.05,
    output: 0.08,
    cache_write_5m: 0,
    cache_write_1h: 0,
    cache_read: 0.005,
  },
});

const frontierModel = (provider: string, id: string) => ({
  provider,
  alias: id,
  id,
  price: {
    id,
    input: 15,
    output: 75,
    cache_write_5m: 18.75,
    cache_write_1h: 30,
    cache_read: 1.5,
  },
});

describe('speculative pool tail-latency hedging', () => {
  it('gates hedging strictly to pairs within the low-cost threshold', () => {
    expect(canHedgePair(cheapModel('groq', 'g1'), cheapModel('mistral', 'm1'), 2000)).toBe(true);
    expect(canHedgePair(frontierModel('anthropic', 'opus'), cheapModel('groq', 'g1'), 2000)).toBe(
      false,
    );
    expect(canHedgePair(cheapModel('groq', 'g1'), cheapModel('groq', 'g1'), 2000)).toBe(false);
    expect(canHedgePair(cheapModel('groq', 'g1'), cheapModel('mistral', 'm1'), 0)).toBe(false);
  });

  it('never invokes backup when primary responds before delayMs', async () => {
    let calls = 0;
    const out = await completeWithHedge({
      primary: cheapModel('groq', 'fast'),
      backup: cheapModel('mistral', 'backup'),
      delayMs: 200,
      run: (m) => {
        calls++;
        return Promise.resolve(`ok:${m.id}`);
      },
    });
    expect(calls).toBe(1);
    expect(out.hedged).toBe(false);
    expect(out.winner).toBe('primary');
    expect(out.response).toBe('ok:fast');
  });

  it('launches backup past delayMs, returns fast winner, and aborts the slow loser', async () => {
    let primaryAborted = false;
    const out = await completeWithHedge({
      primary: cheapModel('groq', 'slow'),
      backup: cheapModel('mistral', 'fast-backup'),
      delayMs: 15,
      run: (m, signal) =>
        new Promise<string>((resolve, reject) => {
          if (m.id === 'slow') {
            const t = setTimeout(() => resolve('slow-done'), 300);
            signal.addEventListener(
              'abort',
              () => {
                primaryAborted = true;
                clearTimeout(t);
                reject(new ProviderError('aborted', { retryable: false }));
              },
              { once: true },
            );
          } else {
            setTimeout(() => resolve('backup-won'), 5);
          }
        }),
    });
    expect(out.hedged).toBe(true);
    expect(out.winner).toBe('hedge');
    expect(out.response).toBe('backup-won');
    expect(primaryAborted).toBe(true);
  });

  it('triggers backup immediately on retryable primary error without waiting out delayMs', async () => {
    const start = Date.now();
    const out = await completeWithHedge({
      primary: cheapModel('groq', 'flaky'),
      backup: cheapModel('mistral', 'steady'),
      delayMs: 5_000,
      run: (m) => {
        if (m.id === 'flaky') {
          return Promise.reject(
            new ProviderError('429 rate limited', { retryable: true, status: 429 }),
          );
        }
        return Promise.resolve('recovered');
      },
    });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(out.hedged).toBe(true);
    expect(out.winner).toBe('hedge');
    expect(out.response).toBe('recovered');
  });

  it('races cheap pooled models end-to-end inside runAgentLoop and emits provider.hedged', async () => {
    const repo = await makeRepo();
    const toolCtx = await toolContext(repo);
    const events: OmnexxEvent[] = [];
    toolCtx.events.onEvent((e) => events.push(e));
    let abortedSlow = false;
    const usedUsage: string[] = [];

    const racingProvider: Provider = {
      name: 'racing',
      complete: (req: CompletionRequest): Promise<CompletionResponse> =>
        new Promise((resolve, reject) => {
          if (req.route === 'groq') {
            const timer = setTimeout(
              () =>
                resolve({
                  model: req.model,
                  stopReason: 'end_turn',
                  content: [{ type: 'text', text: 'slow-win' }],
                  usage: {
                    uncached: 10,
                    cacheWrite5m: 0,
                    cacheWrite1h: 0,
                    cacheRead: 0,
                    output: 5,
                  },
                }),
              300,
            );
            req.signal?.addEventListener(
              'abort',
              () => {
                abortedSlow = true;
                clearTimeout(timer);
                reject(new ProviderError('aborted', { retryable: false }));
              },
              { once: true },
            );
            return;
          }
          setTimeout(
            () =>
              resolve({
                model: req.model,
                stopReason: 'end_turn',
                content: [{ type: 'text', text: 'hedge-fast-win' }],
                usage: { uncached: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 5 },
              }),
            5,
          );
        }),
    };

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        provider: racingProvider,
        models: [cheapModel('groq', 'g1'), cheapModel('mistral', 'm1')],
        tools: [],
        toolCtx,
        budget: budgetSchema.parse({}),
        maxTokens: 256,
        clock: new FakeClock(),
        events: toolCtx.events,
        hedgeDelayMs: 15,
        spentUsd: () => 0,
        onUsage: (_u, _usd, model, providerName) => {
          usedUsage.push(`${providerName}:${model}`);
          return Promise.resolve();
        },
        control: () => Promise.resolve('continue'),
      },
    );

    expect(res.finalText).toBe('hedge-fast-win');
    expect(abortedSlow).toBe(true);
    expect(usedUsage).toEqual(['mistral:m1']);
    const hedged = events.filter((e) => e.type === 'provider.hedged');
    expect(hedged).toHaveLength(1);
    expect(hedged[0]?.winner).toBe('hedge');
    expect(hedged[0]?.winnerModel).toBe('mistral:m1');
  });

  it('cools primary provider when primary throws 401 inside a winning hedge race', async () => {
    const repo = await makeRepo();
    const toolCtx = await toolContext(repo);
    const events: OmnexxEvent[] = [];
    toolCtx.events.onEvent((e) => events.push(e));
    const cooled: { provider: string; ms: number }[] = [];

    const authFailProvider: Provider = {
      name: 'auth-fail',
      complete: (req: CompletionRequest): Promise<CompletionResponse> => {
        if (req.route === 'ollama') {
          return Promise.reject(
            new ProviderError('ollama error 401: Unauthorized', { retryable: false, status: 401 }),
          );
        }
        return Promise.resolve({
          model: req.model,
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'nvidia-ok' }],
          usage: { uncached: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 5 },
        });
      },
    };

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        provider: authFailProvider,
        models: [cheapModel('ollama', 'bad-auth'), cheapModel('nvidia', 'good')],
        tools: [],
        toolCtx,
        budget: budgetSchema.parse({}),
        maxTokens: 256,
        clock: new FakeClock(),
        events: toolCtx.events,
        hedgeDelayMs: 500,
        coolProvider: (providerName, ms) => {
          cooled.push({ provider: providerName, ms });
        },
        spentUsd: () => 0,
        onUsage: () => Promise.resolve(),
        control: () => Promise.resolve('continue'),
      },
    );

    expect(res.finalText).toBe('nvidia-ok');
    expect(cooled).toEqual([{ provider: 'ollama', ms: 30 * 60_000 }]);
    expect(events.some((e) => e.type === 'provider.failover' && e.provider === 'ollama')).toBe(
      true,
    );
  });

  it('keeps warm hedge winner sticky at order[0], prefers cross-provider backup, and uses WARM_HEDGE_DELAY_MS', async () => {
    const repo = await makeRepo();
    const toolCtx = await toolContext(repo);
    const turnCalls: string[] = [];
    let abortedTurn1Primary = false;
    let step = 0;

    const provider: Provider = {
      name: 'sticky-hedge',
      complete: (req: CompletionRequest): Promise<CompletionResponse> => {
        const key = `${req.route ?? 'default'}:${req.model}`;
        turnCalls.push(key);
        if (step === 0 && req.model === 'slow-a') {
          return new Promise((resolve, reject) => {
            const t = setTimeout(
              () =>
                resolve({
                  model: req.model,
                  stopReason: 'end_turn',
                  content: [{ type: 'text', text: 'slow-fallback' }],
                  usage: {
                    uncached: 4_000,
                    cacheWrite5m: 0,
                    cacheWrite1h: 0,
                    cacheRead: 0,
                    output: 10,
                  },
                }),
              400,
            );
            req.signal?.addEventListener(
              'abort',
              () => {
                abortedTurn1Primary = true;
                clearTimeout(t);
                reject(new ProviderError('aborted', { retryable: false }));
              },
              { once: true },
            );
          });
        }
        if (step === 0 && req.model === 'fast-b') {
          return new Promise((resolve) => {
            setTimeout(() => {
              step++;
              resolve({
                model: req.model,
                stopReason: 'tool_use',
                content: [{ type: 'tool_use', id: 't1', name: 'noop', input: {} }],
                usage: {
                  uncached: 4_000,
                  cacheWrite5m: 0,
                  cacheWrite1h: 0,
                  cacheRead: 0,
                  output: 10,
                },
              });
            }, 5);
          });
        }
        // Turn 2: sticky primary 'mistral:fast-b' has lastPreviousPrompt >= 3000, so waiting
        // 40ms with default hedgeDelayMs=25ms tests both sticky affinity AND WARM_HEDGE_DELAY_MS (6000ms)
        return new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                model: req.model,
                stopReason: 'end_turn',
                content: [{ type: 'text', text: `done-by-${key}` }],
                usage: {
                  uncached: 100,
                  cacheWrite5m: 0,
                  cacheWrite1h: 0,
                  cacheRead: 3_900,
                  output: 5,
                },
              }),
            40,
          );
        });
      },
    };

    const noopTool = {
      name: 'noop',
      description: 'noop stub',
      schema: {
        parse: (x: unknown) => x,
        safeParse: (x: unknown) => ({ success: true as const, data: x }),
      } as never,
      readOnly: true,
      concurrent: true,
      run: async () => ({ content: 'ok' }),
    };

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        provider,
        // Same-provider sibling 'slow-b' appears before cross-provider 'fast-b': cross-provider must win hedge selection.
        models: [
          cheapModel('nvidia', 'slow-a'),
          cheapModel('nvidia', 'slow-b'),
          cheapModel('mistral', 'fast-b'),
        ],
        tools: [noopTool],
        toolCtx,
        budget: budgetSchema.parse({}),
        maxTokens: 256,
        clock: new FakeClock(),
        events: toolCtx.events,
        hedgeDelayMs: 25,
        spentUsd: () => 0,
        onUsage: () => Promise.resolve(),
        control: () => Promise.resolve('continue'),
      },
    );

    expect(abortedTurn1Primary).toBe(true);
    // Turn 1 dialed nvidia:slow-a + mistral:fast-b (NOT nvidia:slow-b);
    // Turn 2 kept mistral:fast-b sticky as primary and did NOT launch a redundant hedge within 40ms.
    expect(turnCalls).toEqual(['nvidia:slow-a', 'mistral:fast-b', 'mistral:fast-b']);
    expect(res.finalText).toBe('done-by-mistral:fast-b');
  });
});
