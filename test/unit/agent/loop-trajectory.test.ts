/**
 * Two-Mode Trajectory Router wiring in the agent loop: planner requests stay
 * byte-identical with the dep absent or pinned to planner; micro segments run
 * a separate bounded conversation and leave one outcome note; failures
 * escalate after two segments; scope violations and checkpoints behave.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { budgetSchema } from '../../../src/config/schema.js';
import { runAgentLoop, type LoopDeps, type TrajectoryLoopDep } from '../../../src/agent/loop.js';
import { toolSpec } from '../../../src/tools/registry.js';
import type { Tool } from '../../../src/tools/types.js';
import type { CompletionRequest, Provider } from '../../../src/providers/types.js';
import { estimateTokens } from '../../../src/core/tokens.js';
import type { TrajectoryState } from '../../../src/core/trajectory-router.js';
import { ScriptedProvider, call, say, type Script } from '../../support/scripted-provider.js';
import { FakeClock } from '../../support/clock.js';
import { toolContext } from '../../support/tool-context.js';
import { makeRepo } from '../../support/harness.js';

const price = { id: 'm', input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 };
const model = { provider: 'scripted', alias: 'm', id: 'm', price };

const read: Tool = {
  name: 'read',
  description: 'Read a file',
  schema: z.object({ path: z.string() }),
  readOnly: true,
  run: (i: { path: string }) => Promise.resolve({ content: `contents of ${i.path}` }),
};
const strReplace: Tool = {
  name: 'str_replace',
  description: 'Replace text in a file',
  schema: z.object({ path: z.string(), old_str: z.string(), new_str: z.string() }),
  readOnly: false,
  run: (i: { path: string }, ctx) => {
    ctx.edited.add(i.path);
    ctx.onEdit?.(i.path);
    return Promise.resolve({ content: `edited ${i.path}` });
  },
};
const writeFile: Tool = {
  name: 'write_file',
  description: 'Write a file',
  schema: z.object({ path: z.string(), content: z.string() }),
  readOnly: false,
  run: (i: { path: string }, ctx) => {
    ctx.edited.add(i.path);
    return Promise.resolve({ content: `wrote ${i.path}` });
  },
};
const bash: Tool = {
  name: 'bash',
  description: 'Run a command',
  schema: z.object({ command: z.string() }),
  readOnly: false,
  run: () => Promise.resolve({ content: 'ok' }),
};
const search: Tool = {
  name: 'search',
  description: 'Search the repo',
  schema: z.object({ pattern: z.string() }),
  readOnly: true,
  run: () => Promise.resolve({ content: 'no matches' }),
};
const outline: Tool = {
  name: 'outline',
  description: 'Outline a file',
  schema: z.object({ path: z.string() }),
  readOnly: true,
  run: () => Promise.resolve({ content: 'outline' }),
};
const TOOLS = [read, strReplace, writeFile, bash, search, outline];

/** Captures a deep snapshot per request (the loop mutates its messages array live). */
class CapturingProvider implements Provider {
  readonly name = 'scripted';
  readonly snapshots: CompletionRequest[] = [];
  constructor(private readonly inner: ScriptedProvider) {}
  complete(req: CompletionRequest) {
    this.snapshots.push(structuredClone(req));
    return this.inner.complete(req);
  }
}

const isMicro = (req: CompletionRequest): boolean =>
  req.system.some((b) => b.text.includes('[TRAJECTORY_STATE]'));
const microTurn = (req: CompletionRequest): number =>
  req.messages.filter((m) => m.role === 'assistant').length;
const textOf = (req: CompletionRequest): string =>
  req.messages
    .flatMap((m) => m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])))
    .join('\n');

function packetState(over: Partial<TrajectoryState> = {}): TrajectoryState {
  return {
    goal: 'Fix the clamp',
    phase: 'execute',
    filesTouched: [],
    verifyStatus: 'pending',
    consecutiveMicroFailures: 0,
    activePacket: {
      id: 'M1.T01@c1',
      targetFiles: ['src/a.ts'],
      intent: 'Clamp page < 1 to 1',
      verifyCommand: 'npm test',
      estimatedTokens: 3_000,
    },
    ...over,
  };
}

interface DriveOpts {
  trajectory?: Partial<TrajectoryLoopDep> & { state?: TrajectoryState };
  verify?: (command: string) => Promise<{ pass: boolean; output: string }>;
  slices?: Record<string, string>;
}

async function drive(script: Script, opts: DriveOpts = {}) {
  const inner = new ScriptedProvider(script);
  const provider = new CapturingProvider(inner);
  const repo = await makeRepo();
  const toolCtx = await toolContext(repo);
  const events: { type: string; [k: string]: unknown }[] = [];
  toolCtx.events.onEvent((e) => events.push(e));
  const slices = opts.slices ?? { 'src/a.ts': 'const a = 1;\n' };
  const trajectory: TrajectoryLoopDep | undefined = opts.trajectory
    ? {
        state: opts.trajectory.state ?? packetState(),
        toggles: {
          mode: 'auto',
          priority: 'speed',
          context: 'pinned',
          verify: 'every-turn',
          autonomy: 'full',
          ...opts.trajectory.toggles,
        },
        plannerChain: [model],
        microChain: [model],
        microTools: TOOLS,
        microMaxTurns: 6,
        microContextBudget: 8_000,
        readFileSlice: (p) => Promise.resolve(slices[p]),
        runVerify: opts.verify ?? (() => Promise.resolve({ pass: true, output: 'green' })),
        ...opts.trajectory,
      }
    : undefined;
  const deps: LoopDeps = {
    provider,
    models: [model],
    tools: TOOLS,
    toolCtx,
    budget: budgetSchema.parse({}),
    maxTokens: 1_000,
    clock: new FakeClock(),
    events: toolCtx.events,
    spentUsd: () => 0,
    onUsage: () => Promise.resolve(),
    control: () => Promise.resolve('continue'),
    ...(trajectory ? { trajectory } : {}),
  };
  const res = await runAgentLoop(
    {
      system: [{ text: 's', cacheBreakpoint: true }],
      first: { role: 'user', content: [{ type: 'text', text: 'go MARKER' }] },
      tools: TOOLS.map(toolSpec),
    },
    deps,
  );
  return { provider, res, events, toolCtx, trajectory };
}

const digest = (reqs: CompletionRequest[]): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        reqs.map((r) => ({
          model: r.model,
          system: r.system,
          tools: r.tools,
          messages: r.messages,
          maxTokens: r.maxTokens,
          messageBreakpoints: r.messageBreakpoints,
          toolChoice: r.toolChoice ?? null,
        })),
      ),
    )
    .digest('hex');

describe('trajectory loop wiring', () => {
  it('planner requests are byte-identical with the dep absent or pinned to planner', async () => {
    const script: Script = ({ turn }) =>
      turn === 0
        ? call('read', { path: 'a.ts' })
        : turn === 1
          ? call('read', { path: 'b.ts' })
          : say('done');
    const bare = await drive(script);
    const pinned = await drive(script, {
      trajectory: {
        toggles: {
          mode: 'planner',
          priority: 'speed',
          context: 'pinned',
          verify: 'every-turn',
          autonomy: 'full',
        },
      },
    });
    expect(bare.provider.snapshots).toHaveLength(3);
    expect(pinned.provider.snapshots).toHaveLength(3);
    expect(digest(pinned.provider.snapshots)).toBe(digest(bare.provider.snapshots));
    expect(pinned.events.filter((e) => e.type === 'trajectory.route')).toHaveLength(3);
    expect(
      pinned.events.every((e) => e.type !== 'trajectory.route' || e.target === 'planner'),
    ).toBe(true);
  });

  it('runs a micro segment, leaves one outcome note, and keeps micro traffic out of planner messages', async () => {
    const { provider, res, events, toolCtx } = await drive(
      ({ request }) =>
        isMicro(request)
          ? call('str_replace', { path: 'src/a.ts', old_str: '1', new_str: '2' })
          : say('planner done'),
      { trajectory: {} },
    );
    const [microReq, plannerReq] = provider.snapshots as [CompletionRequest, CompletionRequest];
    expect(provider.snapshots).toHaveLength(2);
    expect(isMicro(microReq)).toBe(true);
    expect(isMicro(plannerReq)).toBe(false);
    // Six micro tools, canonical order; pinned header + slice in the prompt.
    expect(microReq.tools.map((t) => t.name)).toEqual([
      'bash',
      'outline',
      'read',
      'search',
      'str_replace',
      'write_file',
    ]);
    expect(textOf(microReq)).toContain('const a = 1;');
    expect(textOf(microReq)).not.toContain('Recent planner history');
    const priced = estimateTokens(
      JSON.stringify([microReq.system, microReq.tools, microReq.messages]),
    );
    expect(priced).toBeLessThanOrEqual(6_500);
    // Planner sees only the outcome note: no micro tool traffic.
    const plannerBlocks = plannerReq.messages.flatMap((m) => m.content);
    expect(plannerBlocks.some((b) => b.type === 'tool_use' || b.type === 'tool_result')).toBe(
      false,
    );
    expect(textOf(plannerReq)).toContain('[trajectory] Micro task M1.T01@c1 PASSED');
    expect(toolCtx.edited.has('src/a.ts')).toBe(true);
    expect(res.trajectory).toEqual({ segments: 1, microTurns: 1, consecutiveMicroFailures: 0 });
    expect(events.some((e) => e.type === 'trajectory.micro_start')).toBe(true);
    expect(events.some((e) => e.type === 'trajectory.micro_end' && e.success === true)).toBe(true);
  });

  it('escalates to the planner after two failed micro segments', async () => {
    const { provider, res, events } = await drive(
      ({ request }) => {
        if (!isMicro(request)) return say('planner takes over');
        return microTurn(request) === 0
          ? call('str_replace', { path: 'src/a.ts', old_str: '1', new_str: '2' })
          : say('micro done');
      },
      {
        trajectory: {
          toggles: {
            mode: 'auto',
            priority: 'speed',
            context: 'pinned',
            verify: 'end-only',
            autonomy: 'full',
          },
        },
        verify: () => Promise.resolve({ pass: false, output: 'still red' }),
      },
    );
    const kinds = provider.snapshots.map((r) => (isMicro(r) ? 'micro' : 'planner'));
    expect(kinds).toEqual(['micro', 'micro', 'micro', 'micro', 'planner']);
    expect(res.trajectory?.consecutiveMicroFailures).toBe(2);
    expect(events.some((e) => e.type === 'trajectory.escalate')).toBe(true);
    const routes = events.filter((e) => e.type === 'trajectory.route');
    expect(routes.at(-1)?.target).toBe('planner');
    expect(String(routes.at(-1)?.reason)).toContain('escalated');
  });

  it('ends a segment on scope violation and counts the failure', async () => {
    const { res, events } = await drive(
      ({ request }) =>
        isMicro(request)
          ? call('str_replace', { path: 'src/other.ts', old_str: 'x', new_str: 'y' })
          : say('planner done'),
      {
        trajectory: {
          toggles: {
            mode: 'auto',
            priority: 'speed',
            context: 'pinned',
            verify: 'off',
            autonomy: 'full',
          },
        },
      },
    );
    const ends = events.filter((e) => e.type === 'trajectory.micro_end');
    expect(String(ends[0]?.reason)).toContain('scope violation: src/other.ts');
    // Second segment repeats the violation, then the planner takes over.
    expect(res.trajectory?.consecutiveMicroFailures).toBe(2);
    expect(res.finalText).toBe('planner done');
  });

  it('falls back to the planner with an event when the micro chain is empty', async () => {
    const { provider, res, events } = await drive(() => say('planner done'), {
      trajectory: { microChain: [] },
    });
    expect(provider.snapshots).toHaveLength(1);
    expect(isMicro(provider.snapshots[0]!)).toBe(false);
    expect(events.some((e) => e.type === 'trajectory.micro_fallback')).toBe(true);
    expect(res.end).toBe('done');
  });

  it('checkpoint autonomy forces a planner review turn after a failed segment', async () => {
    const { provider } = await drive(
      ({ request }) => {
        if (!isMicro(request)) {
          // Planner review turn: one read, then the next route decides again.
          return request.messages.some((m) => m.content.some((b) => b.type === 'tool_result'))
            ? say('planner done')
            : call('read', { path: 'src/a.ts' });
        }
        return microTurn(request) === 0
          ? call('str_replace', { path: 'src/a.ts', old_str: '1', new_str: '2' })
          : say('micro done');
      },
      {
        trajectory: {
          toggles: {
            mode: 'auto',
            priority: 'speed',
            context: 'pinned',
            verify: 'end-only',
            autonomy: 'checkpoint',
          },
        },
        verify: () => Promise.resolve({ pass: false, output: 'red' }),
      },
    );
    const kinds = provider.snapshots.map((r) => (isMicro(r) ? 'micro' : 'planner'));
    // micro segment (2 calls) → planner review (read) → micro again → planner review → done
    expect(kinds).toEqual(['micro', 'micro', 'planner', 'micro', 'micro', 'planner']);
    const plannerReq = provider.snapshots[2]!;
    expect(textOf(plannerReq)).toContain('Checkpoint: review this outcome');
  });

  it('every-turn verify feeds failures back into the segment until it passes', async () => {
    let verifyCalls = 0;
    const { provider, res } = await drive(
      ({ request }) =>
        isMicro(request)
          ? call('str_replace', { path: 'src/a.ts', old_str: '1', new_str: '2' })
          : say('planner done'),
      {
        trajectory: {},
        verify: () =>
          Promise.resolve(
            ++verifyCalls === 1
              ? { pass: false, output: 'expected 2 to be 3' }
              : { pass: true, output: 'green' },
          ),
      },
    );
    expect(verifyCalls).toBe(2);
    const secondMicro = provider.snapshots[1]!;
    expect(isMicro(secondMicro)).toBe(true);
    expect(textOf(secondMicro)).toContain('Verify failed: npm test');
    expect(res.trajectory?.consecutiveMicroFailures).toBe(0);
  });

  it('full context includes the planner history tail; huge slices shrink to budget', async () => {
    const { provider } = await drive(
      ({ request }) => (isMicro(request) ? say('micro done') : say('planner done')),
      {
        trajectory: {
          toggles: {
            mode: 'auto',
            priority: 'speed',
            context: 'full',
            verify: 'off',
            autonomy: 'full',
          },
        },
        slices: { 'src/a.ts': 'x'.repeat(120_000) },
      },
    );
    const microReq = provider.snapshots[0]!;
    expect(isMicro(microReq)).toBe(true);
    expect(textOf(microReq)).toContain('Recent planner history');
    expect(textOf(microReq)).toContain('file truncated to fit budget');
    const priced = estimateTokens(
      JSON.stringify([microReq.system, microReq.tools, microReq.messages]),
    );
    expect(priced).toBeLessThanOrEqual(6_500);
  });
});
