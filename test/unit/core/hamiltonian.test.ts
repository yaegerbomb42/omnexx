import { describe, expect, it } from 'vitest';
import {
  inferPromptIntent,
  selectOptimalAction,
  togglesFromIntent,
  type ActionCandidate,
} from '../../../src/core/hamiltonian.js';

describe('Hamiltonian Objective Function', () => {
  it('infers high speed / tight context for quick 1-feature prompts vs deep / strict for broad ones', () => {
    const quick = inferPromptIntent('just fix this tiny typo in foo.ts quickly');
    expect(quick.wSpeed).toBeGreaterThan(0.8);
    expect(quick.wScope).toBeLessThan(0.3);
    expect(togglesFromIntent(quick)).toMatchObject({
      priority: 'fast',
      context: 'tight',
      verify: 'affected',
    });

    const broad = inferPromptIntent(
      'build 500 features across auth, billing, and dashboard overnight with strict security tests',
    );
    expect(broad.wScope).toBeGreaterThan(0.85);
    expect(broad.wRigor).toBeGreaterThan(0.85);
    expect(togglesFromIntent(broad)).toMatchObject({
      mode: 'planner',
      priority: 'deep',
      verify: 'strict',
      autonomy: 'daemon',
    });
  });

  it('selects micro/speculative action for simple bugs and stop when potential V(x)=0', () => {
    const weights = inferPromptIntent('fix one failing test fast');
    const candidates: ActionCandidate[] = [
      {
        id: 'micro_patch',
        expectedDeltaChecks: 1,
        expectedDeltaTasks: 1,
        expectedUncachedTokens: 1_500,
        expectedLatencyMs: 400,
        expectedUsd: 0.0002,
      },
      {
        id: 'planner_step',
        expectedDeltaChecks: 1,
        expectedDeltaTasks: 1,
        expectedUncachedTokens: 18_000,
        expectedLatencyMs: 6_000,
        expectedUsd: 0.06,
      },
      {
        id: 'stop',
        expectedDeltaChecks: 0,
        expectedDeltaTasks: 0,
        expectedUncachedTokens: 0,
        expectedLatencyMs: 0,
        expectedUsd: 0,
      },
    ];

    const whileFailing = selectOptimalAction(
      {
        failingChecks: 1,
        openTasks: 1,
        consecutiveStalls: 0,
        uncachedTokensSpent: 0,
        elapsedMs: 0,
      },
      weights,
      candidates,
    );
    expect(whileFailing.best.id).toBe('micro_patch');

    const whenDone = selectOptimalAction(
      {
        failingChecks: 0,
        openTasks: 0,
        consecutiveStalls: 0,
        uncachedTokensSpent: 1500,
        elapsedMs: 400,
      },
      weights,
      candidates,
    );
    expect(whenDone.best.id).toBe('stop');
    expect(whenDone.currentPotential).toBe(0);
  });

  it('escalates from micro_patch to planner_step once consecutiveStalls >= 1', () => {
    const weights = inferPromptIntent('fix bug in auth.ts quickly');
    const candidates: ActionCandidate[] = [
      {
        id: 'micro_patch',
        expectedDeltaChecks: 0,
        expectedDeltaTasks: 0,
        expectedUncachedTokens: 2_500,
        expectedLatencyMs: 500,
        expectedUsd: 0.0004,
      },
      {
        id: 'planner_step',
        expectedDeltaChecks: 1,
        expectedDeltaTasks: 1,
        expectedUncachedTokens: 16_000,
        expectedLatencyMs: 4_000,
        expectedUsd: 0.04,
      },
    ];
    const stalled = selectOptimalAction(
      {
        failingChecks: 1,
        openTasks: 1,
        consecutiveStalls: 1,
        uncachedTokensSpent: 2_500,
        elapsedMs: 500,
      },
      weights,
      candidates,
    );
    expect(stalled.best.id).toBe('planner_step');
  });
});
