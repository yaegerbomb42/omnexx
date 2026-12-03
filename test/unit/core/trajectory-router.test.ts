import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRAJECTORY_TOGGLES,
  MICRO_MAX_HISTORY_TURNS,
  MICRO_TOKEN_CEILING,
  formatPinnedTrajectoryState,
  routeTrajectoryTurn,
  type TrajectoryState,
} from '../../../src/core/trajectory-router.js';

describe('trajectory-router', () => {
  const baseState: TrajectoryState = {
    goal: 'Fix off-by-one bug in paginate.ts',
    phase: 'execute',
    filesTouched: ['src/paginate.ts'],
    verifyStatus: 'pending',
    consecutiveMicroFailures: 0,
    activePacket: {
      id: 'pkt-1',
      targetFiles: ['src/paginate.ts'],
      intent: 'Clamp page < 1 to 1',
      verifyCommand: 'npx vitest run test/paginate.test.ts',
      estimatedTokens: 3_200,
    },
  };

  it('routes scoped micro-tasks to short-horizon <8k micro executor in auto mode', () => {
    const decision = routeTrajectoryTurn(baseState, DEFAULT_TRAJECTORY_TOGGLES);
    expect(decision.target).toBe('micro');
    expect(decision.maxHistoryTurns).toBe(MICRO_MAX_HISTORY_TURNS);
    expect(decision.tokenBudget).toBe(MICRO_TOKEN_CEILING);
  });

  it('escalates to planner after 2 consecutive micro failures', () => {
    const decision = routeTrajectoryTurn(
      { ...baseState, consecutiveMicroFailures: 2 },
      DEFAULT_TRAJECTORY_TOGGLES,
    );
    expect(decision.target).toBe('planner');
    expect(decision.maxHistoryTurns).toBe(24);
    expect(decision.reason).toContain('2 consecutive micro failures');
  });

  it('routes to planner when packet exceeds 8k micro ceiling', () => {
    const decision = routeTrajectoryTurn(
      {
        ...baseState,
        activePacket: { ...baseState.activePacket!, estimatedTokens: 12_000 },
      },
      DEFAULT_TRAJECTORY_TOGGLES,
    );
    expect(decision.target).toBe('planner');
  });

  it('formats compact pinned trajectory state', () => {
    const text = formatPinnedTrajectoryState({
      ...baseState,
      lastError: 'AssertionError: expected 0 to be 1',
    });
    expect(text).toContain('[TRAJECTORY_STATE]');
    expect(text).toContain('phase: execute | verify: pending | micro_failures: 0');
    expect(text).toContain('last_error: AssertionError: expected 0 to be 1');
  });
});
