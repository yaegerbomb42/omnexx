/**
 * Two-Mode Trajectory Router:
 * Automatically routes between:
 *  - Mode A (`planner`): State-bound, big-context planner for architecture, ambiguity, or escalation.
 *  - Mode B (`micro`): Stateless, <8k-token/turn executor for scoped edits, test runs, and repairs.
 */

export type TrajectoryModeToggle = 'auto' | 'planner' | 'micro';
export type TrajectoryPriorityToggle = 'fast' | 'deep';
export type TrajectoryContextToggle = 'tight' | 'balanced' | 'full';
export type TrajectoryVerifyToggle = 'affected' | 'strict';
export type TrajectoryAutonomyToggle = 'interactive' | 'daemon';

export interface TrajectoryToggles {
  mode: TrajectoryModeToggle;
  priority: TrajectoryPriorityToggle;
  context: TrajectoryContextToggle;
  verify: TrajectoryVerifyToggle;
  autonomy: TrajectoryAutonomyToggle;
}

export const DEFAULT_TRAJECTORY_TOGGLES: TrajectoryToggles = {
  mode: 'auto',
  priority: 'fast',
  context: 'balanced',
  verify: 'affected',
  autonomy: 'interactive',
};

export const MICRO_TOKEN_CEILING = 8_000;
export const MICRO_ESCALATION_THRESHOLD = 2;

export interface MicroTaskPacket {
  id: string;
  targetFiles: string[];
  intent: string;
  verifyCommand?: string;
  estimatedTokens: number;
}

export interface TrajectoryState {
  goal: string;
  phase: 'plan' | 'execute' | 'verify' | 'done';
  filesTouched: string[];
  lastError?: string;
  verifyStatus: 'pending' | 'passed' | 'failed';
  consecutiveMicroFailures: number;
  activePacket?: MicroTaskPacket;
}

export interface RouteDecision {
  target: 'planner' | 'micro';
  reason: string;
  tokenBudget: number;
  stateless: boolean;
}

/**
 * Decide whether the next turn should run on the big-context planner or the stateless <8k micro executor.
 */
export function routeTrajectoryTurn(
  state: TrajectoryState,
  toggles: TrajectoryToggles = DEFAULT_TRAJECTORY_TOGGLES,
): RouteDecision {
  if (toggles.mode === 'planner') {
    return {
      target: 'planner',
      reason: 'explicit planner toggle',
      tokenBudget: toggles.context === 'tight' ? MICRO_TOKEN_CEILING : 64_000,
      stateless: false,
    };
  }

  if (toggles.mode === 'micro') {
    return {
      target: 'micro',
      reason: 'explicit micro toggle',
      tokenBudget: MICRO_TOKEN_CEILING,
      stateless: true,
    };
  }

  // Auto mode: escalate to planner on start, missing packet, or >= 2 consecutive micro failures.
  if (state.phase === 'plan' || !state.activePacket) {
    return {
      target: 'planner',
      reason: 'initial planning or missing micro-task packet',
      tokenBudget: 64_000,
      stateless: false,
    };
  }

  if (state.consecutiveMicroFailures >= MICRO_ESCALATION_THRESHOLD) {
    return {
      target: 'planner',
      reason: `escalated after ${state.consecutiveMicroFailures} consecutive micro failures`,
      tokenBudget: 64_000,
      stateless: false,
    };
  }

  if (state.activePacket.estimatedTokens > MICRO_TOKEN_CEILING) {
    return {
      target: 'planner',
      reason: `packet exceeds ${MICRO_TOKEN_CEILING} token micro ceiling`,
      tokenBudget: 64_000,
      stateless: false,
    };
  }

  return {
    target: 'micro',
    reason: 'scoped micro-task within 8k token ceiling',
    tokenBudget: MICRO_TOKEN_CEILING,
    stateless: true,
  };
}

/**
 * Format a compact, deterministic state header (~100-300 tokens) decoupled from chat history.
 */
export function formatPinnedTrajectoryState(state: TrajectoryState): string {
  const lines = [
    `[TRAJECTORY_STATE]`,
    `goal: ${state.goal}`,
    `phase: ${state.phase} | verify: ${state.verifyStatus} | micro_failures: ${state.consecutiveMicroFailures}`,
    `files_touched: ${state.filesTouched.length > 0 ? state.filesTouched.join(', ') : 'none'}`,
  ];
  if (state.lastError) {
    lines.push(`last_error: ${state.lastError.slice(0, 240)}`);
  }
  if (state.activePacket) {
    lines.push(
      `micro_task: ${state.activePacket.intent} (targets: ${state.activePacket.targetFiles.join(', ')})`,
    );
  }
  return lines.join('\n');
}
