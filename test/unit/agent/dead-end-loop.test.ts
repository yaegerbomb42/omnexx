/**
 * Negative-constraint ledger in the agent loop: a tool call that already failed with
 * identical arguments is answered from the ledger record instead of re-executed, so a
 * circling model stops paying a provider round trip per repeat. Pins: record on failure,
 * short-circuit on identical repeat (tool not executed), different args execute, the
 * 3-block escape hatch, thrown errors record, and success clears the entry.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { budgetSchema } from '../../../src/config/schema.js';
import { runAgentLoop, type LoopDeps } from '../../../src/agent/loop.js';
import { DoomLedger } from '../../../src/core/doom-breaker.js';
import { fail, ok, type Tool } from '../../../src/tools/types.js';
import { ScriptedProvider, type ScriptedTurn } from '../../support/scripted-provider.js';
import { FakeClock } from '../../support/clock.js';
import { toolContext } from '../../support/tool-context.js';
import { makeRepo } from '../../support/harness.js';

const schema = z.strictObject({ path: z.string(), old: z.string() });

function price(): LoopDeps['models'][number]['price'] {
  return { id: 'm', input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 };
}

async function runLoopWith(
  script: NonNullable<ScriptedTurn['tools']>[],
  tools: Tool[],
  deadEnds: DoomLedger,
): Promise<Awaited<ReturnType<typeof runAgentLoop>>> {
  const provider = new ScriptedProvider(({ turn }) =>
    script[turn] ? { tools: script[turn] } : { text: 'done' },
  );
  const repo = await makeRepo();
  const toolCtx = await toolContext(repo);
  const deps: LoopDeps = {
    provider,
    models: [{ provider: 'scripted', alias: 'm', id: 'm', price: price() }],
    tools,
    toolCtx,
    deadEnds,
    budget: budgetSchema.parse({}),
    maxTokens: 1_000,
    clock: new FakeClock(),
    events: toolCtx.events,
    spentUsd: () => 0,
    onUsage: () => Promise.resolve(),
    control: () => Promise.resolve('continue'),
  };
  return runAgentLoop(
    {
      system: [{ text: 's' }],
      first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
      tools: [],
    },
    deps,
  );
}

const toolResults = (res: Awaited<ReturnType<typeof runAgentLoop>>): string[] =>
  res.messages.flatMap((m) =>
    m.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : [])),
  );

describe('dead-end ledger in the loop', () => {
  it('records a failure and short-circuits the identical repeat without executing', async () => {
    let runs = 0;
    const flaky: Tool<typeof schema> = {
      name: 'str_replace',
      description: 'edit',
      schema,
      readOnly: false,
      async run() {
        runs += 1;
        return fail('anchor not found in src/x.ts at line 12');
      },
    };
    const deadEnds = new DoomLedger();
    const call = { name: 'str_replace', input: { path: 'src/x.ts', old: 'nope' } };
    const res = await runLoopWith([[call], [call], [call]], [flaky], deadEnds);
    expect(runs).toBe(1);
    const results = toolResults(res);
    expect(results[0]).toContain('anchor not found');
    expect(results[1]).toContain('dead-end recorded: str_replace on src/x.ts already failed');
    expect(results[2]).toContain('dead-end recorded');
    expect(deadEnds.entries).toHaveLength(1);
    expect(deadEnds.entries[0]?.count).toBe(3);
  });

  it('executes different arguments and clears the entry on success', async () => {
    let runs = 0;
    const tool: Tool<typeof schema> = {
      name: 'str_replace',
      description: 'edit',
      schema,
      readOnly: false,
      async run(input) {
        runs += 1;
        return input.old === 'good' ? ok('edited') : fail('anchor not found');
      },
    };
    const deadEnds = new DoomLedger();
    const bad = { name: 'str_replace', input: { path: 'src/x.ts', old: 'bad' } };
    const good = { name: 'str_replace', input: { path: 'src/x.ts', old: 'good' } };
    const res = await runLoopWith([[bad], [good], [bad]], [tool], deadEnds);
    // bad runs and fails; good runs (different args) and succeeds; bad repeats → blocked.
    expect(runs).toBe(2);
    const results = toolResults(res);
    expect(results[1]).toContain('edited');
    expect(results[2]).toContain('dead-end recorded');
    // The good call's own entry never existed; the bad entry remains.
    expect(deadEnds.entries).toHaveLength(1);
  });

  it('allows one real execution after 3 short-circuits, then re-arms on failure', async () => {
    let runs = 0;
    const tool: Tool<typeof schema> = {
      name: 'str_replace',
      description: 'edit',
      schema,
      readOnly: false,
      async run() {
        runs += 1;
        return fail('anchor not found');
      },
    };
    const deadEnds = new DoomLedger();
    const call = { name: 'str_replace', input: { path: 'src/x.ts', old: 'nope' } };
    // 1 real failure + 3 blocks + 1 escape execution + 1 block = 6 turns.
    const res = await runLoopWith(
      [[call], [call], [call], [call], [call], [call]],
      [tool],
      deadEnds,
    );
    expect(runs).toBe(2);
    const results = toolResults(res);
    expect(results[4]).toContain('anchor not found');
    expect(results[4]).not.toContain('dead-end recorded');
    expect(results[5]).toContain('dead-end recorded');
  });

  it('records thrown tool errors', async () => {
    let runs = 0;
    const tool: Tool<typeof schema> = {
      name: 'str_replace',
      description: 'edit',
      schema,
      readOnly: false,
      async run() {
        runs += 1;
        throw new Error('boom at /repo/src/x.ts:9:1');
      },
    };
    const deadEnds = new DoomLedger();
    const call = { name: 'str_replace', input: { path: 'src/x.ts', old: 'nope' } };
    const res = await runLoopWith([[call], [call]], [tool], deadEnds);
    expect(runs).toBe(1);
    const results = toolResults(res);
    expect(results[0]).toContain('Error executing tool str_replace: boom');
    expect(results[1]).toContain('dead-end recorded');
    expect(deadEnds.entries[0]?.errorSig).toContain('x.ts');
  });

  it('without a ledger dep, non-deterministic tool repeats execute', async () => {
    let runs = 0;
    const bashSchema = z.strictObject({ command: z.string() });
    const tool: Tool<typeof bashSchema> = {
      name: 'bash',
      description: 'shell',
      schema: bashSchema,
      readOnly: false,
      async run() {
        runs += 1;
        return fail('temporary failure');
      },
    };
    const provider = new ScriptedProvider(({ turn }) =>
      turn < 2
        ? { tools: [{ name: 'bash', input: { command: 'probe-service --status' } }] }
        : { text: 'done' },
    );
    const repo = await makeRepo();
    const toolCtx = await toolContext(repo);
    await runAgentLoop(
      {
        system: [{ text: 's' }],
        first: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        tools: [],
      },
      {
        provider,
        models: [{ provider: 'scripted', alias: 'm', id: 'm', price: price() }],
        tools: [tool],
        toolCtx,
        budget: budgetSchema.parse({}),
        maxTokens: 1_000,
        clock: new FakeClock(),
        events: toolCtx.events,
        spentUsd: () => 0,
        onUsage: () => Promise.resolve(),
        control: () => Promise.resolve('continue'),
      },
    );
    expect(runs).toBe(2);
  });

  it('clears stale failing bash dead-ends after a workspace write so verification can re-run', async () => {
    let fixed = false;
    let bashRuns = 0;
    const bashSchema = z.strictObject({ command: z.string() });
    const bashTool: Tool<typeof bashSchema> = {
      name: 'bash',
      description: 'bash',
      schema: bashSchema,
      readOnly: false,
      async run() {
        bashRuns += 1;
        return fixed ? ok('[exit 0]\nall pass') : fail('[exit 1]\nexpected 1 got 2');
      },
    };
    const editTool: Tool<typeof schema> = {
      name: 'str_replace',
      description: 'edit',
      schema,
      readOnly: false,
      async run() {
        fixed = true;
        return ok('fixed');
      },
    };
    const deadEnds = new DoomLedger();
    const res = await runLoopWith(
      [
        [{ name: 'bash', input: { command: 'node test/money.test.mjs' } }],
        [{ name: 'str_replace', input: { path: 'src/money.mjs', old: 'bug' } }],
        [{ name: 'bash', input: { command: 'node test/money.test.mjs' } }],
      ],
      [bashTool, editTool],
      deadEnds,
    );
    expect(res.finalText).toBe('done');
    expect(bashRuns).toBe(2);
    expect(toolResults(res)[2]).toContain('all pass');
    expect(deadEnds.entries).toHaveLength(0);
  });
});
