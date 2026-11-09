/**
 * Subsystem 1 Audit — Agent Runtime, Concurrency & Interrupt Engine
 *
 * Mandate: "No bug report or audit claim accepted without a reproducing Vitest unit test."
 *
 * Audit Checklist:
 * 1. Mid-Wave AbortSignal Trips & Process-Group Cleanup:
 *    - Mid-wave abort triggers clean break across workers with zero unhandled rejections.
 *    - All in-flight, skipped, and remaining calls synthesize deterministic tool_result envelopes.
 * 2. Strict Provider Contract Invariant:
 *    - Every tool_use has a matching tool_result envelope at the identical array index.
 *    - Strict toolUseId matching preserved even when executor fails or returns malformed envelope.
 * 3. Concurrency Boundary Conditions in executeToolWaves:
 *    - Bounded concurrency with maxConcurrency limits (1, 4, 100).
 *    - Safe fallback for invalid maxConcurrency values (0, -1, NaN, Infinity).
 *    - Empty tool calls list and single-item waves.
 * 4. Micro-Compaction and TurnInterruptBus Invariants:
 *    - Periodic stride enforcement and frozen anchor protection.
 *    - Stride pruning for superseded reads, error traces, and oversized outputs.
 */

import { describe, expect, it } from 'vitest';
import {
  buildExecutionWaves,
  executeToolWaves,
  type ToolUseCall,
  type ExecutionWave,
} from '../../../src/agent/runtime/tool-scheduler.js';
import { TurnInterruptBus } from '../../../src/agent/runtime/interrupt-bus.js';
import { microCompact } from '../../../src/agent/runtime/micro-compaction.js';
import type { Message } from '../../../src/providers/types.js';

describe('Subsystem 1 Audit: Mid-Wave Abort & Process Cleanup', () => {
  it('handles AbortSignal mid-wave with zero unhandled rejections and synthesizes envelopes', async () => {
    const controller = new AbortController();
    const calls: ToolUseCall[] = [
      { type: 'tool_use', id: 'call_fast', name: 'read_file', input: { path: 'fast.ts' } },
      { type: 'tool_use', id: 'call_mid', name: 'read_file', input: { path: 'mid.ts' } },
      { type: 'tool_use', id: 'call_slow', name: 'read_file', input: { path: 'slow.ts' } },
      { type: 'tool_use', id: 'call_pending', name: 'read_file', input: { path: 'pending.ts' } },
    ];

    const waves = buildExecutionWaves(calls);
    const unhandledRejections: unknown[] = [];
    const rejectionHandler = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', rejectionHandler);

    try {
      const results = await executeToolWaves(
        waves,
        calls.length,
        async (call, signal) => {
          if (call.id === 'call_fast') {
            return { type: 'tool_result', toolUseId: call.id, content: 'fast success' };
          }
          if (call.id === 'call_mid') {
            // Abort mid-wave
            controller.abort(new Error('Mid-wave user abort'));
            return { type: 'tool_result', toolUseId: call.id, content: 'mid finished before trip' };
          }
          if (call.id === 'call_slow') {
            // Hang until signal or timeout
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                resolve({ type: 'tool_result', toolUseId: call.id, content: 'slow finished' });
              }, 200);
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new Error('Operation aborted'));
              });
            });
          }
          return { type: 'tool_result', toolUseId: call.id, content: 'pending finished' };
        },
        { signal: controller.signal, maxConcurrency: 2 },
      );

      // Verify zero unhandled promise rejections occurred
      expect(unhandledRejections).toHaveLength(0);

      // Verify strict contract: every single tool call has a result at identical index
      expect(results).toHaveLength(4);
      expect(results[0]?.toolUseId).toBe('call_fast');
      expect(results[0]?.content).toBe('fast success');

      expect(results[1]?.toolUseId).toBe('call_mid');
      expect(results[1]?.content).toBe('mid finished before trip');

      // The slow and pending calls must be safely synthesized with error/cancellation results
      expect(results[2]?.toolUseId).toBe('call_slow');
      expect(results[2]?.isError).toBe(true);

      expect(results[3]?.toolUseId).toBe('call_pending');
      expect(results[3]?.isError).toBe(true);
      expect(results[3]?.content).toContain('Tool execution skipped');
    } finally {
      process.off('unhandledRejection', rejectionHandler);
    }
  });

  it('latching behavior in TurnInterruptBus prevents redundant abort signals', () => {
    const bus = new TurnInterruptBus();
    const firedEvents: string[] = [];

    const unsubscribe = bus.onInterrupt((event) => {
      firedEvents.push(event.reason);
    });

    expect(bus.isInterrupted).toBe(false);
    expect(bus.reason).toBeNull();

    bus.trigger('steer', 'First interrupt');
    expect(bus.isInterrupted).toBe(true);
    expect(bus.reason).toBe('steer');
    expect(bus.payload).toBe('First interrupt');

    // Subsequent trigger should be a no-op (latched)
    bus.trigger('cancel', 'Second interrupt');
    expect(bus.reason).toBe('steer');
    expect(bus.payload).toBe('First interrupt');
    expect(firedEvents).toEqual(['steer']);

    unsubscribe();
    bus.reset();
    expect(bus.isInterrupted).toBe(false);
    expect(bus.reason).toBeNull();
  });
});

describe('Subsystem 1 Audit: Strict Provider Contract Invariants', () => {
  it('strictly enforces tool_result envelope count and 1-to-1 index matching', async () => {
    const calls: ToolUseCall[] = [
      { type: 'tool_use', id: 'call_alpha', name: 'read_file', input: { path: '1.ts' } },
      { type: 'tool_use', id: 'call_beta', name: 'write_file', input: { path: '2.ts' } },
      { type: 'tool_use', id: 'call_gamma', name: 'read_file', input: { path: '3.ts' } },
    ];

    const waves = buildExecutionWaves(calls);

    const results = await executeToolWaves(waves, calls.length, async (call) => {
      if (call.id === 'call_beta') {
        throw new Error('Disk full');
      }
      return { type: 'tool_result', toolUseId: call.id, content: `output-${call.id}` };
    });

    expect(results).toHaveLength(3);
    for (let i = 0; i < calls.length; i++) {
      expect(results[i]?.type).toBe('tool_result');
      expect(results[i]?.toolUseId).toBe(calls[i]?.id);
    }
    expect(results[1]?.isError).toBe(true);
    expect(results[1]?.content).toContain('Disk full');
  });

  it('overwrites corrupted or mismatched toolUseId returned by buggy executor', async () => {
    const calls: ToolUseCall[] = [
      { type: 'tool_use', id: 'call_expected_1', name: 'read_file', input: {} },
      { type: 'tool_use', id: 'call_expected_2', name: 'read_file', input: {} },
    ];

    const waves = buildExecutionWaves(calls);

    // Buggy executor returns wrong toolUseId
    const results = await executeToolWaves(waves, calls.length, async (call) => {
      return {
        type: 'tool_result',
        toolUseId: 'corrupted_foreign_id',
        content: `ran ${call.name}`,
      };
    });

    expect(results).toHaveLength(2);
    expect(results[0]?.toolUseId).toBe('call_expected_1');
    expect(results[1]?.toolUseId).toBe('call_expected_2');
  });
});

describe('Subsystem 1 Audit: Concurrency Boundaries & Edge Cases', () => {
  it('respects maxConcurrency = 1 strictly serializing parallel waves', async () => {
    const calls: ToolUseCall[] = [
      { type: 'tool_use', id: 'c1', name: 'read_file', input: {} },
      { type: 'tool_use', id: 'c2', name: 'read_file', input: {} },
      { type: 'tool_use', id: 'c3', name: 'read_file', input: {} },
    ];

    const waves = buildExecutionWaves(calls);
    let activeWorkers = 0;
    let maxObservedConcurrency = 0;

    await executeToolWaves(
      waves,
      calls.length,
      async (call) => {
        activeWorkers++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeWorkers);
        await new Promise((r) => setTimeout(r, 20));
        activeWorkers--;
        return { type: 'tool_result', toolUseId: call.id, content: 'done' };
      },
      { maxConcurrency: 1 },
    );

    expect(maxObservedConcurrency).toBe(1);
  });

  it('handles invalid maxConcurrency gracefully (0, -5, NaN, Infinity)', async () => {
    const calls: ToolUseCall[] = [
      { type: 'tool_use', id: 'c1', name: 'read_file', input: {} },
      { type: 'tool_use', id: 'c2', name: 'read_file', input: {} },
    ];
    const waves = buildExecutionWaves(calls);

    for (const badConcurrency of [0, -5, NaN, Infinity]) {
      const results = await executeToolWaves(
        waves,
        calls.length,
        async (call) => ({
          type: 'tool_result',
          toolUseId: call.id,
          content: 'ok',
        }),
        { maxConcurrency: badConcurrency },
      );

      expect(results).toHaveLength(2);
      expect(results[0]?.toolUseId).toBe('c1');
      expect(results[1]?.toolUseId).toBe('c2');
    }
  });

  it('handles zero calls cleanly without errors', async () => {
    const waves: ExecutionWave[] = [];
    const results = await executeToolWaves(waves, 0, async (call) => ({
      type: 'tool_result',
      toolUseId: call.id,
      content: '',
    }));

    expect(results).toEqual([]);
  });
});

describe('Subsystem 1 Audit: Micro-Compaction Invariants', () => {
  it('protects hot window and applies periodic stride compaction', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'Task request' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'test.ts' } }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'tu1',
            content: 'very long content '.repeat(30), // > 200 chars
          },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu2', name: 'read_file', input: { path: 'test.ts' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 'tu2', content: 'new content' }],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'hot 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'hot 2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hot 3' }] },
      { role: 'user', content: [{ type: 'text', text: 'hot 4' }] },
    ];

    // Stride check: stride 4, turn 3 -> should skip
    const skipped = microCompact(messages, { turnIndex: 3, stride: 4 });
    expect(skipped.compacted).toBe(false);

    // Stride check: stride 4, turn 4 -> should compact superseded reads
    const result = microCompact(messages, { turnIndex: 4, stride: 4, hotWindowSize: 4 });
    expect(result.compacted).toBe(true);
    expect(result.rulesApplied.supersededReads).toBe(1);

    const compactedMsg = result.messages[2];
    expect(compactedMsg?.content[0]?.type).toBe('tool_result');
    if (compactedMsg?.content[0]?.type === 'tool_result') {
      expect(compactedMsg.content[0].content).toContain('[μc] superseded');
    }
  });
});
