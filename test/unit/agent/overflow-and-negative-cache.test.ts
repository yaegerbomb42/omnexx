import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { budgetSchema } from '../../../src/config/schema.js';
import { runAgentLoop, type LoopDeps } from '../../../src/agent/loop.js';
import { inferPromptIntent } from '../../../src/core/hamiltonian.js';
import type { CycleSummary } from '../../../src/agent/compaction.js';
import { ProviderError } from '../../../src/errors.js';
import type { OmnexxEvent } from '../../../src/core/events.js';
import type { Message } from '../../../src/providers/types.js';
import type { Tool } from '../../../src/tools/types.js';
import { ScriptedProvider, type ScriptedTurn } from '../../support/scripted-provider.js';
import { FakeClock } from '../../support/clock.js';
import { toolContext } from '../../support/tool-context.js';
import { makeRepo } from '../../support/harness.js';

function zeroPrice(): LoopDeps['models'][number]['price'] {
  return {
    id: 'm',
    input: 0,
    output: 0,
    cache_write_5m: 0,
    cache_write_1h: 0,
    cache_read: 0,
  };
}

async function baseDeps(repo: string, provider: ScriptedProvider): Promise<LoopDeps> {
  const toolCtx = await toolContext(repo);
  return {
    provider,
    models: [{ provider: 'scripted', alias: 'm', id: 'm', price: zeroPrice() }],
    tools: [],
    toolCtx,
    budget: budgetSchema.parse({}),
    maxTokens: 1_000,
    clock: new FakeClock(),
    events: toolCtx.events,
    spentUsd: () => 0,
    onUsage: () => Promise.resolve(),
    control: () => Promise.resolve('continue'),
  };
}

describe('Round 1 Loop Optimizations: Window Clamping, Overflow-400 Recovery, Negative Cache', () => {
  it('clamps clearAt and compactAt to contextWindow fractions even when config thresholds are huge', async () => {
    const repo = await makeRepo();
    const bigBlob = 'a'.repeat(4_000);
    const script: NonNullable<ScriptedTurn['tools']>[] = [
      [{ name: 'read', input: { id: '1' } }],
      [{ name: 'read', input: { id: '2' } }],
      [{ name: 'read', input: { id: '3' } }],
    ];
    let step = 0;
    const provider = new ScriptedProvider(() => {
      const next = script[step++];
      return next ? { tools: next } : { text: 'finished' };
    });
    const readTool: Tool = {
      name: 'read',
      description: 'read stub',
      schema: z.strictObject({ id: z.string() }),
      readOnly: true,
      concurrent: true,
      run: async ({ id }: { id: string }) => ({ content: `file-${id}:${bigBlob}` }),
    };
    const summary: CycleSummary = {
      done: ['read files'],
      inProgress: 'finishing',
      filesTouched: [],
      nextStep: 'wrap up',
    };
    const summarize = vi.fn(async () => summary);

    const events: OmnexxEvent[] = [];
    const deps = await baseDeps(repo, provider);
    deps.events.onEvent((e) => events.push(e));
    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [readTool],
        contextWindow: 2_000,
        compaction: {
          settings: {
            clearAt: 100_000,
            keepToolResults: 4,
            compactAt: 100_000,
            keepTurns: 1,
          },
          summarize,
        },
      },
    );

    expect(res.finalText).toBe('finished');
    expect(summarize).toHaveBeenCalled();
    expect(events.some((e) => e.type === 'context.compacted')).toBe(true);
  });

  it('folds history once on a context-overflow 400 and retries with a shorter prompt', async () => {
    const repo = await makeRepo();
    const bigBlob = 'b'.repeat(2_000);
    let threwOverflow = false;
    const provider = new ScriptedProvider(({ turn }) => {
      if (threwOverflow) return { text: 'recovered' };
      if (turn === 0) return { tools: [{ name: 'read', input: { id: '1' } }] };
      if (turn === 1) return { tools: [{ name: 'read', input: { id: '2' } }] };
      if (turn === 2) {
        threwOverflow = true;
        return {
          error: new ProviderError("This model's maximum context length is 8192 tokens", {
            retryable: false,
            status: 400,
          }),
        };
      }
      return { text: 'recovered' };
    });
    const readTool: Tool = {
      name: 'read',
      description: 'read stub',
      schema: z.strictObject({ id: z.string() }),
      readOnly: true,
      concurrent: true,
      run: async ({ id }: { id: string }) => ({ content: `chunk-${id}:${bigBlob}` }),
    };

    const deps = await baseDeps(repo, provider);
    const events: OmnexxEvent[] = [];
    deps.events.onEvent((e) => events.push(e));
    const msgCounts: number[] = [];
    const origComplete = provider.complete.bind(provider);
    provider.complete = async (req) => {
      msgCounts.push(req.messages.length);
      return origComplete(req);
    };

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [readTool],
      },
    );

    expect(res.finalText).toBe('recovered');
    const recovered = events.filter((e) => e.type === 'context.overflow_recovered');
    expect(recovered).toHaveLength(1);
    expect(Number(recovered[0]?.afterTokens)).toBeLessThan(Number(recovered[0]?.beforeTokens));
    expect(provider.requests).toHaveLength(4);
    expect(msgCounts[3]).toBeLessThan(msgCounts[2]!);
  });

  it('short-circuits identical failing deterministic calls until a mutation succeeds', async () => {
    const repo = await makeRepo();
    let readAttempts = 0;
    const script: NonNullable<ScriptedTurn['tools']>[] = [
      [{ name: 'read', input: { path: 'missing.ts' } }],
      [{ name: 'read', input: { path: 'missing.ts' } }],
      [{ name: 'str_replace', input: { id: 'fix' } }],
      [{ name: 'read', input: { path: 'missing.ts' } }],
    ];
    const provider = new ScriptedProvider(({ turn }) =>
      script[turn] ? { tools: script[turn] } : { text: 'done' },
    );
    const readTool: Tool = {
      name: 'read',
      description: 'read stub',
      schema: z.strictObject({ path: z.string() }),
      readOnly: true,
      concurrent: true,
      run: async () => {
        readAttempts++;
        return { content: 'ENOENT: missing.ts', isError: true };
      },
    };
    const editTool: Tool = {
      name: 'str_replace',
      description: 'edit stub',
      schema: z.strictObject({ id: z.string() }),
      readOnly: false,
      concurrent: false,
      run: async () => ({ content: 'patched' }),
    };

    const deps = await baseDeps(repo, provider);
    const events: OmnexxEvent[] = [];
    deps.events.onEvent((e) => events.push(e));

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [readTool, editTool],
      },
    );

    expect(res.finalText).toBe('done');
    expect(readAttempts).toBe(2);
    const blocked = events.filter((e) => e.type === 'tool.short_circuit_repeat_error');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.tool).toBe('read');

    const serialized = JSON.stringify(res.messages);
    expect(serialized).toContain('[blocked: identical read call already failed');
    expect(serialized).toContain('"isError":true');
  });

  it('injects Slot 11 stall_pivot after 2 consecutive stalls and clears it once an edit succeeds', async () => {
    const repo = await makeRepo();
    let step = 0;
    const provider = new ScriptedProvider(() => {
      if (step === 0) {
        step++;
        return { tools: [{ name: 'read', input: { path: 'a.ts' } }] };
      }
      if (step === 1) {
        step++;
        return { tools: [{ name: 'read', input: { path: 'b.ts' } }] };
      }
      if (step === 2) {
        step++;
        return { tools: [{ name: 'read', input: { path: 'c.ts' } }] };
      }
      if (step === 3) {
        step++;
        return { tools: [{ name: 'str_replace', input: { id: 'fix' } }] };
      }
      step++;
      return { text: 'fixed' };
    });
    const readTool: Tool = {
      name: 'read',
      description: 'read stub',
      schema: z.strictObject({ path: z.string() }),
      readOnly: true,
      concurrent: true,
      run: async ({ path }: { path: string }) => ({ content: `file:${path}` }),
    };
    const editTool: Tool = {
      name: 'str_replace',
      description: 'edit stub',
      schema: z.strictObject({ id: z.string() }),
      readOnly: false,
      concurrent: false,
      run: async () => ({ content: 'applied' }),
    };

    const deps = await baseDeps(repo, provider);
    const msgsPerCall: Message[][] = [];
    const origComplete = provider.complete.bind(provider);
    provider.complete = async (req) => {
      msgsPerCall.push(req.messages.map((m) => ({ ...m })));
      return origComplete(req);
    };
    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [readTool, editTool],
      },
    );

    expect(res.finalText).toBe('fixed');
    expect(provider.requests).toHaveLength(5);
    expect(JSON.stringify(msgsPerCall[2])).not.toContain('[harness:stall_pivot]');
    expect(JSON.stringify(msgsPerCall[3]!.at(-1))).toContain('[harness:stall_pivot]');
    expect(JSON.stringify(msgsPerCall[4]!.at(-1))).not.toContain('[harness:stall_pivot]');
  });

  it('does not treat Turn 1 batched read orientation as a stall or emit BATCH_HINT', async () => {
    const repo = await makeRepo();
    let step = 0;
    const provider = new ScriptedProvider(() => {
      if (step === 0) {
        step++;
        return {
          tools: [
            {
              name: 'read',
              input: { files: [{ path: 'a.ts' }, { path: 'b.ts' }] },
            },
          ],
        };
      }
      step++;
      return { text: 'oriented cleanly' };
    });
    const readTool: Tool = {
      name: 'read',
      description: 'batched read stub',
      schema: z.strictObject({ files: z.array(z.strictObject({ path: z.string() })) }),
      readOnly: true,
      concurrent: true,
      run: async ({ files }: { files: { path: string }[] }) => ({
        content: files.map((f) => f.path).join(','),
      }),
    };

    const deps = await baseDeps(repo, provider);
    const events: OmnexxEvent[] = [];
    deps.events.onEvent((e) => events.push(e));

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [readTool],
        hamiltonian: {
          weights: inferPromptIntent('fix typo quickly'),
          failingChecks: 1,
          openTasks: 1,
          microModels: deps.models,
          plannerModels: deps.models,
        },
      },
    );

    expect(res.finalText).toBe('oriented cleanly');
    expect(events.some((e) => e.type === 'loop.batch_hint')).toBe(false);
    const hSteps = events.filter((e) => e.type === 'hamiltonian.step');
    expect(hSteps).toHaveLength(2);
    expect(hSteps[1]?.stalls).toBe(0);
    expect(hSteps[1]?.action).toBe('micro_patch');
  });

  it('treats clean empty bash grep/rg exit-1 searches as non-stalls while counting real errors', async () => {
    const repo = await makeRepo();
    let step = 0;
    const provider = new ScriptedProvider(() => {
      if (step === 0) {
        step++;
        return {
          tools: [{ name: 'bash', input: { command: 'rg "oldSymbol" src/' } }],
        };
      }
      if (step === 1) {
        step++;
        return {
          tools: [{ name: 'bash', input: { command: 'npm test' } }],
        };
      }
      step++;
      return { text: 'done' };
    });
    const bashTool: Tool = {
      name: 'bash',
      description: 'bash stub',
      schema: z.strictObject({ command: z.string() }),
      readOnly: false,
      concurrent: false,
      run: async ({ command }: { command: string }) => {
        if (command.startsWith('rg ')) {
          return { isError: true, content: '[exit 1, 5ms, log cmd-1-1]\n' };
        }
        return { isError: true, content: '[exit 1, 20ms, log cmd-2-1]\nFAIL src/a.test.ts' };
      },
    };

    const deps = await baseDeps(repo, provider);
    const events: OmnexxEvent[] = [];
    deps.events.onEvent((e) => events.push(e));

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [bashTool],
        hamiltonian: {
          weights: inferPromptIntent('fix typo quickly'),
          failingChecks: 1,
          openTasks: 1,
          microModels: deps.models,
          plannerModels: deps.models,
        },
      },
    );

    expect(res.finalText).toBe('done');
    const hSteps = events.filter((e) => e.type === 'hamiltonian.step');
    expect(hSteps).toHaveLength(3);
    expect(hSteps[1]?.stalls).toBe(0);
    expect(hSteps[2]?.stalls).toBe(1);
  });

  it('short-circuits clean passing bash verification across reads until a mutation runs and locks toolChoice=none on 2 consecutive loops', async () => {
    const repo = await makeRepo();
    let step = 0;
    let bashRuns = 0;
    const provider = new ScriptedProvider(() => {
      const s = step++;
      if (s === 0)
        return { tools: [{ name: 'bash', input: { command: 'node test/paginate.test.mjs' } }] };
      if (s === 1) return { tools: [{ name: 'read', input: { id: 'a' } }] };
      if (s === 2)
        return { tools: [{ name: 'bash', input: { command: 'node test/paginate.test.mjs' } }] };
      if (s === 3) return { tools: [{ name: 'edit', input: { path: 'a.ts' } }] };
      if (s === 4)
        return { tools: [{ name: 'bash', input: { command: 'node test/paginate.test.mjs' } }] };
      if (s === 5)
        return { tools: [{ name: 'bash', input: { command: 'node test/paginate.test.mjs' } }] };
      if (s === 6)
        return { tools: [{ name: 'bash', input: { command: 'node test/paginate.test.mjs' } }] };
      return { text: 'concluded' };
    });
    const bashTool: Tool = {
      name: 'bash',
      description: 'bash stub',
      schema: z.strictObject({ command: z.string() }),
      readOnly: false,
      concurrent: false,
      run: async () => {
        bashRuns += 1;
        return { content: `[exit 0, 5ms, log cmd-${bashRuns}]\nok` };
      },
    };
    const readTool: Tool = {
      name: 'read',
      description: 'read stub',
      schema: z.strictObject({ id: z.string() }),
      readOnly: true,
      concurrent: true,
      run: async () => ({ content: 'file body' }),
    };
    const editTool: Tool = {
      name: 'edit',
      description: 'edit stub',
      schema: z.strictObject({ path: z.string() }),
      readOnly: false,
      concurrent: false,
      run: async () => ({ content: 'edited' }),
    };

    const deps = await baseDeps(repo, provider);
    const events: OmnexxEvent[] = [];
    deps.events.onEvent((e) => events.push(e));
    const toolChoices: unknown[] = [];
    const origComplete = provider.complete.bind(provider);
    provider.complete = async (req) => {
      toolChoices.push(req.toolChoice);
      return origComplete(req);
    };

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      { ...deps, tools: [bashTool, readTool, editTool] },
    );

    expect(res.finalText).toBe('concluded');
    expect(bashRuns).toBe(2);
    expect(events.filter((e) => e.type === 'tool.short_circuit_clean_verify')).toHaveLength(3);
    expect(toolChoices[6]).toBeUndefined();
    expect(toolChoices[7]).toEqual({ type: 'none' });
  });

  it('does not treat a clean Turn-2 todo bookkeeping turn as a Hamiltonian stall', async () => {
    const repo = await makeRepo();
    let step = 0;
    const provider = new ScriptedProvider(() => {
      const s = step++;
      if (s === 0) return { tools: [{ name: 'read', input: { id: 'a' } }] };
      if (s === 1)
        return { tools: [{ name: 'todo', input: { items: [{ text: 'x', status: 'done' }] } }] };
      return { text: 'all set' };
    });
    const readTool: Tool = {
      name: 'read',
      description: 'read stub',
      schema: z.strictObject({ id: z.string() }),
      readOnly: true,
      concurrent: true,
      run: async () => ({ content: 'src' }),
    };
    const todoTool: Tool = {
      name: 'todo',
      description: 'todo stub',
      schema: z.strictObject({
        items: z.array(z.strictObject({ text: z.string(), status: z.string() })),
      }),
      readOnly: true,
      concurrent: false,
      run: async () => ({ content: 'updated' }),
    };

    const deps = await baseDeps(repo, provider);
    const events: OmnexxEvent[] = [];
    deps.events.onEvent((e) => events.push(e));

    const res = await runAgentLoop(
      {
        system: [{ text: 'sys' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        ...deps,
        tools: [readTool, todoTool],
        hamiltonian: {
          weights: inferPromptIntent('fix typo quickly'),
          failingChecks: 1,
          openTasks: 1,
          microModels: deps.models,
          plannerModels: deps.models,
        },
      },
    );

    expect(res.finalText).toBe('all set');
    const hSteps = events.filter((e) => e.type === 'hamiltonian.step');
    expect(hSteps).toHaveLength(3);
    expect(hSteps.every((h) => h.stalls === 0 && h.action === 'micro_patch')).toBe(true);
  });
});
