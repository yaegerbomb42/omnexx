/**
 * ToolEpoch routing on the non-kernel (lazy refresh) path: Slot 0 stays byte-stable
 * across a mid-run activation, the activated tool rides the terminal directive and the
 * call_capability proxy, a compaction fold resets the epoch, and forced summaries lock
 * toolChoice instead of stripping the tools.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { budgetSchema } from '../../../src/config/schema.js';
import { runAgentLoop, type LoopDeps } from '../../../src/agent/loop.js';
import { toolSpec } from '../../../src/tools/registry.js';
import type { Tool } from '../../../src/tools/types.js';
import { ScriptedProvider, call, say, type Script } from '../../support/scripted-provider.js';
import { FakeClock } from '../../support/clock.js';
import { toolContext } from '../../support/tool-context.js';
import { makeRepo } from '../../support/harness.js';

const price = { id: 'm', input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 };

const read: Tool = {
  name: 'read',
  description: 'Read a file',
  schema: z.object({ path: z.string() }),
  readOnly: true,
  run: (i: { path: string }) => Promise.resolve({ content: `contents of ${i.path}` }),
};

async function drive(
  script: Script,
  tools: Tool[],
  extra: Partial<LoopDeps> = {},
  firstText = 'go',
) {
  const provider = new ScriptedProvider(script);
  const repo = await makeRepo();
  const toolCtx = await toolContext(repo);
  const deps: LoopDeps = {
    provider,
    models: [{ provider: 'scripted', alias: 'm', id: 'm', price }],
    tools,
    toolCtx,
    budget: budgetSchema.parse({}),
    maxTokens: 1_000,
    clock: new FakeClock(),
    events: toolCtx.events,
    spentUsd: () => 0,
    onUsage: () => Promise.resolve(),
    control: () => Promise.resolve('continue'),
    ...extra,
  };
  const res = await runAgentLoop(
    {
      system: [{ text: 's', cacheBreakpoint: true }],
      first: { role: 'user', content: [{ type: 'text', text: firstText }] },
      tools: tools.map(toolSpec),
    },
    deps,
  );
  return { provider, res };
}

const toolNames = (req: { tools: { name: string }[] }): string[] => req.tools.map((t) => t.name);

describe('non-kernel ToolEpoch routing', () => {
  it('keeps Slot 0 byte-stable across an activation; the extra rides the directive + proxy', async () => {
    const state = { active: false };
    const activate: Tool = {
      name: 'activate',
      description: 'Activate the extra tool group',
      schema: z.object({}),
      readOnly: true,
      run: () => {
        state.active = true;
        return Promise.resolve({ content: 'activated' });
      },
    };
    const extraTool: Tool = {
      name: 'extra_tool',
      description: 'An extra capability with a fairly long description to size its spec',
      schema: z.object({ q: z.string(), mode: z.enum(['fast', 'deep']).optional() }),
      readOnly: true,
      run: (i: { q: string }) => Promise.resolve({ content: `extra:${i.q}` }),
    };
    const mounted = (): Tool[] => (state.active ? [read, activate, extraTool] : [read, activate]);
    // A large first message keeps the suffix big enough that amortization alone would
    // never re-bake mid-epoch: any tools change would be the old refresh bug.
    const { provider, res } = await drive(
      ({ turn }) =>
        turn === 0
          ? call('activate', {})
          : turn === 1
            ? call('call_capability', { tool_name: 'extra_tool', arguments: { q: 'x' } })
            : say('done'),
      mounted(),
      {
        refreshTools: () => {
          const tools = mounted();
          return { tools, specs: tools.map(toolSpec) };
        },
      },
      `go ${'x'.repeat(40_000)}`,
    );

    expect(provider.requests).toHaveLength(3);
    const [r0, r1, r2] = provider.requests as [
      (typeof provider.requests)[number],
      (typeof provider.requests)[number],
      (typeof provider.requests)[number],
    ];
    // Frozen across the activation: the proxy is in Slot 0, the extra is not.
    expect(toolNames(r1)).toEqual(toolNames(r0));
    expect(toolNames(r2)).toEqual(toolNames(r0));
    expect(toolNames(r0)).toContain('call_capability');
    expect(toolNames(r0)).not.toContain('extra_tool');
    // The cached prefix (tools + system + the opening message) is identical; only the
    // trailing directive is new. (Stored requests share the loop's live messages array,
    // so compare the opening message rather than the first request's length.)
    const prefixOf = (r: typeof r0) => JSON.stringify([r.tools, r.system, r.messages.slice(0, 1)]);
    expect(prefixOf(r1)).toBe(prefixOf(r0));
    const directive = r1.messages.at(-1);
    const directiveText = directive?.content[0]?.type === 'text' ? directive.content[0].text : '';
    expect(directiveText).toContain('[kernel:mounted_capabilities]');
    expect(directiveText).toContain('extra_tool(');
    expect(directiveText).toContain('mode?:"fast"|"deep"');
    // The proxy executed the extra tool.
    const results = res.messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : [])),
    );
    expect(results).toContain('extra:x');
    // The result carries the exact prefix the last request sent (for review reuse).
    expect(res.prefix?.tools.map((t) => t.name)).toEqual(toolNames(r2));
    expect(res.prefix?.system).toEqual([{ text: 's', cacheBreakpoint: true }]);
  });

  it('resets the epoch at a compaction fold, re-baking the mounted set', async () => {
    const state = { active: false };
    const activate: Tool = {
      name: 'activate',
      description: 'Activate the extra tool group',
      schema: z.object({}),
      readOnly: true,
      run: () => {
        state.active = true;
        return Promise.resolve({ content: 'activated' });
      },
    };
    const big: Tool = {
      name: 'big',
      description: 'Return a large result',
      schema: z.object({}),
      readOnly: true,
      run: () => Promise.resolve({ content: 'y'.repeat(2_000) }),
    };
    const extraTool: Tool = {
      name: 'extra_tool',
      description: 'An extra capability',
      schema: z.object({ q: z.string() }),
      readOnly: true,
      run: (i: { q: string }) => Promise.resolve({ content: `extra:${i.q}` }),
    };
    const mounted = (): Tool[] =>
      state.active ? [read, activate, big, extraTool] : [read, activate, big];
    const { provider, res } = await drive(
      ({ turn }) =>
        turn === 0
          ? {
              tools: [
                { name: 'activate', input: {} },
                { name: 'big', input: {} },
              ],
            }
          : say('done'),
      mounted(),
      {
        refreshTools: () => {
          const tools = mounted();
          return { tools, specs: tools.map(toolSpec) };
        },
        compaction: {
          settings: {
            clearAt: 10,
            keepToolResults: 0,
            compactAt: 1_000_000,
            keepTurns: 2,
            minClearTokens: 1,
          },
        },
      },
    );

    expect(provider.requests).toHaveLength(2);
    const [r0, r1] = provider.requests as [
      (typeof provider.requests)[number],
      (typeof provider.requests)[number],
    ];
    // The fold cleared the big result, and the epoch reset baked the activated tool in.
    const results = res.messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : [])),
    );
    expect(results.some((c) => c.startsWith('[cleared by omnexx:'))).toBe(true);
    expect(toolNames(r0)).not.toContain('extra_tool');
    expect(toolNames(r1)).toContain('extra_tool');
    expect(res.prefix?.tools.map((t) => t.name)).toContain('extra_tool');
  });

  it('forced summary locks toolChoice none and keeps Slot 0 intact', async () => {
    const watch = {
      afterTurn: () => ({ signal: 'repeated_tool_call', detail: 'same read twice' }),
    } as unknown as NonNullable<LoopDeps['watch']>;
    const { provider, res } = await drive(
      ({ turn }) => (turn < 2 ? call('read', { path: 'a.ts' }) : say('summary')),
      [read],
      { watch, watchMode: 'nudge' },
    );

    expect(provider.requests).toHaveLength(3);
    const [, r1, r2] = provider.requests as [
      (typeof provider.requests)[number],
      (typeof provider.requests)[number],
      (typeof provider.requests)[number],
    ];
    expect(r2.toolChoice).toEqual({ type: 'none' });
    expect(r2.tools).toEqual(r1.tools);
    expect(r2.tools.length).toBeGreaterThan(0);
    expect(res.end).toBe('done');
    expect(res.finalText).toBe('summary');
  });

  it('terminal turn locks toolChoice none with the terminal directive', async () => {
    const { provider, res } = await drive(
      ({ turn }) => (turn === 0 ? call('read', { path: 'a.ts' }) : say('final')),
      [read],
      { budget: budgetSchema.parse({ max_turns_per_cycle: 2 }) },
    );

    expect(provider.requests).toHaveLength(2);
    const r1 = provider.requests[1]!;
    expect(r1.toolChoice).toEqual({ type: 'none' });
    expect(r1.tools.length).toBeGreaterThan(0);
    const last = r1.messages.at(-1);
    const text = last?.content[0]?.type === 'text' ? last.content[0].text : '';
    expect(text).toContain('[harness:terminal_step]');
    expect(res.end).toBe('done');
  });
});
