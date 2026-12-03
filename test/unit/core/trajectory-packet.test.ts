import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/load.js';
import { planNodeSchema, type PlanNode } from '../../../src/core/plan.js';
import { stateSchema } from '../../../src/core/run-store.js';
import {
  buildTrajectoryState,
  deriveMicroPacket,
  extractEvidencePaths,
  isTestPath,
  resolveMicroChain,
  routerToggles,
  trajectoryCounterFor,
  MICRO_PACKET_ALLOWANCE_TOKENS,
  type PacketFileInfo,
} from '../../../src/core/trajectory-packet.js';

function task(over: Record<string, unknown> = {}): PlanNode {
  return planNodeSchema.parse({
    id: 'M1.T01',
    type: 'task',
    parentId: 'M1',
    title: 'Fix the paginate clamp',
    ...over,
  });
}

const files =
  (map: Record<string, number>) =>
  (p: string): PacketFileInfo | undefined =>
    p in map ? { exists: true, bytes: map[p]! } : { exists: false, bytes: 0 };

describe('deriveMicroPacket', () => {
  it('builds a packet from previous changes and evidence paths, priced from bytes', () => {
    const packet = deriveMicroPacket({
      task: task({
        checks: ['npx vitest run test/paginate.test.ts'],
        evidence: ['FAIL src/paginate.ts:12:3 expected 0 to be 1'],
      }),
      cycle: 3,
      previousChangedFiles: ['src/paginate.ts'],
      gates: [],
      fileInfo: files({ 'src/paginate.ts': 4_000 }),
    });
    expect(packet).toEqual({
      id: 'M1.T01@c3',
      targetFiles: ['src/paginate.ts'],
      intent: 'Fix the paginate clamp',
      verifyCommand: 'npx vitest run test/paginate.test.ts',
      estimatedTokens: MICRO_PACKET_ALLOWANCE_TOKENS + 1_000,
    });
  });

  it('caps target files at 4 and skips files that do not exist', () => {
    const packet = deriveMicroPacket({
      task: task(),
      cycle: 1,
      previousChangedFiles: ['src/a.ts', 'src/gone.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'],
      gates: [],
      fileInfo: files({ 'src/a.ts': 10, 'src/b.ts': 10, 'src/c.ts': 10, 'src/d.ts': 10, 'src/e.ts': 10 }),
    });
    expect(packet?.targetFiles).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
  });

  it('withholds the packet for ladder-escalated tasks and when no target exists', () => {
    expect(
      deriveMicroPacket({
        task: task({ escalated: true }),
        cycle: 1,
        previousChangedFiles: ['src/a.ts'],
        gates: [],
        fileInfo: files({ 'src/a.ts': 10 }),
      }),
    ).toBeUndefined();
    expect(
      deriveMicroPacket({
        task: task(),
        cycle: 1,
        previousChangedFiles: [],
        gates: [],
        fileInfo: files({}),
      }),
    ).toBeUndefined();
  });

  it('intent carries the last rejection; verify falls back to a command gate', () => {
    const packet = deriveMicroPacket({
      task: task({ lastRejection: 'gate tests: 2 failed' }),
      cycle: 2,
      previousChangedFiles: [],
      extraPaths: ['src/util.ts'],
      gates: [
        {
          name: 'tests',
          run: 'npm test',
          timeout: '10m',
          level: 'must-pass',
          parser: 'generic',
          flaky_reruns: 1,
          kind: 'command',
        },
      ],
      fileInfo: files({ 'src/util.ts': 800 }),
    });
    expect(packet?.intent).toContain('fix the rejection: gate tests: 2 failed');
    expect(packet?.verifyCommand).toBe('npm test');
    expect(packet?.targetFiles).toEqual(['src/util.ts']);
  });
});

describe('extractEvidencePaths', () => {
  it('pulls directory paths with line suffixes, deduped, ignoring bare filenames', () => {
    expect(
      extractEvidencePaths([
        'at clamp (src/paginate.ts:12:3) and src/paginate.ts again; see notes.md and ./lib/util.ts',
      ]),
    ).toEqual(['src/paginate.ts', 'lib/util.ts']);
  });
});

describe('buildTrajectoryState + counter', () => {
  it('maps cycle facts onto the router state', () => {
    const packet = deriveMicroPacket({
      task: task({ lastRejection: 'boom' }),
      cycle: 1,
      previousChangedFiles: ['src/a.ts'],
      gates: [],
      fileInfo: files({ 'src/a.ts': 10 }),
    });
    const state = buildTrajectoryState({
      goalText: '\nShip the fix\nmore detail',
      task: task({ lastRejection: 'boom' }),
      packet,
      previousChangedFiles: ['src/a.ts'],
      pendingVerdict: 'reject',
      consecutiveMicroFailures: 1,
    });
    expect(state.goal).toBe('Ship the fix');
    expect(state.phase).toBe('execute');
    expect(state.verifyStatus).toBe('failed');
    expect(state.lastError).toBe('boom');
    expect(state.activePacket?.id).toBe('M1.T01@c1');
  });

  it('a persisted counter for another task reads as 0', () => {
    expect(trajectoryCounterFor({ taskId: 'M1.T01', consecutiveMicroFailures: 2 }, 'M1.T01')).toBe(2);
    expect(trajectoryCounterFor({ taskId: 'M1.T01', consecutiveMicroFailures: 2 }, 'M1.T02')).toBe(0);
    expect(trajectoryCounterFor(undefined, 'M1.T01')).toBe(0);
  });

  it('RunState round-trips the trajectory field; old states parse without it', () => {
    const base = {
      version: 1,
      runId: 'r1',
      repoRoot: '/repo',
      repoName: 'repo',
      worktree: '/wt',
      branch: 'omnexx/r1',
      startRef: 'abc',
      lastGreen: 'abc',
      phase: 'act',
      status: 'running',
      cycle: 2,
      startedAt: 0,
      updatedAt: 0,
      goalHash: 'h',
    };
    const withTraj = stateSchema.parse({
      ...base,
      trajectory: { taskId: 'M1.T01', consecutiveMicroFailures: 2, lastChangedFiles: ['src/a.ts'] },
    });
    expect(withTraj.trajectory).toEqual({
      taskId: 'M1.T01',
      consecutiveMicroFailures: 2,
      lastChangedFiles: ['src/a.ts'],
    });
    expect(stateSchema.parse(base).trajectory).toBeUndefined();
  });
});

describe('routerToggles + isTestPath', () => {
  it('maps config toggles onto the router vocabulary', () => {
    expect(
      routerToggles({
        mode: 'auto',
        priority: 'quality',
        context: 'full',
        verify: 'end-only',
        autonomy: 'checkpoint',
      }),
    ).toEqual({
      mode: 'auto',
      priority: 'deep',
      context: 'full',
      verify: 'strict',
      autonomy: 'interactive',
    });
  });

  it('recognizes test paths', () => {
    expect(isTestPath('test/unit/foo.test.ts')).toBe(true);
    expect(isTestPath('src/foo.spec.tsx')).toBe(true);
    expect(isTestPath('pkg/foo_test.go')).toBe(true);
    expect(isTestPath('src/foo.ts')).toBe(false);
  });
});

describe('resolveMicroChain', () => {
  it('falls back to the cheap chain and honors micro_models', () => {
    const fallback = resolveMicroChain(defaultConfig());
    expect(fallback.chain.map((m) => `${m.provider}:${m.alias}`)).toEqual(['anthropic:haiku']);
    const explicit = resolveMicroChain(
      defaultConfig({ trajectory: { micro_models: ['anthropic:sonnet'] } }),
    );
    expect(explicit.chain.map((m) => m.alias)).toEqual(['sonnet']);
  });

  it('drops models without tools or with a known window under 16k', () => {
    const cfg = defaultConfig({
      trajectory: { micro_models: ['anthropic:haiku', 'anthropic:sonnet', 'anthropic:opus'] },
      models: {
        profiles: {
          'anthropic:haiku': { tools: false },
          'anthropic:sonnet': { context: 8_000 },
        },
      },
    });
    const { chain, dropped } = resolveMicroChain(cfg);
    expect(chain.map((m) => m.alias)).toEqual(['opus']);
    expect(dropped).toEqual([
      { ref: 'anthropic:haiku', reason: 'no tool use' },
      { ref: 'anthropic:sonnet', reason: 'context 8000 < 16000' },
    ]);
  });
});
