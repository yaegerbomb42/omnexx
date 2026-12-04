/**
 * Hamiltonian Trajectory Objective Function:
 * Unifies prompt intent/sentiment, token/latency cost T(u), and remaining
 * objective distance V(x) into one deterministic optimal-control decision at each turn.
 *
 *   H(x, u) = T(u) + V(x')
 *
 * Where:
 *  - T(u): expected uncached tokens + latency + USD cost weighted by prompt urgency (wSpeed)
 *  - V(x): remaining failing checks + open subgoals + stall penalty weighted by (wScope, wRigor)
 */

import type { SectionModes } from '../agent/sections.js';
import type {
  TrajectoryContextToggle,
  TrajectoryPriorityToggle,
  TrajectoryToggles,
} from './trajectory-router.js';

export interface PromptIntentWeights {
  /** 0..1: urgency / desire for minimal turns & lowest latency ("fix this quick"). */
  wSpeed: number;
  /** 0..1: breadth of work requested ("build 500 features / full app" vs "1 small tweak"). */
  wScope: number;
  /** 0..1: verification rigor expected ("production hardened" vs "quick prototype"). */
  wRigor: number;
}

export interface TrajectoryProgressState {
  failingChecks: number;
  openTasks: number;
  consecutiveStalls: number;
  uncachedTokensSpent: number;
  elapsedMs: number;
}

export interface ActionCandidate {
  id: 'micro_patch' | 'speculative_best_of_n' | 'planner_step' | 'stop';
  expectedDeltaChecks: number;
  expectedDeltaTasks: number;
  expectedUncachedTokens: number;
  expectedLatencyMs: number;
  expectedUsd: number;
}

const QUICK_SIGNAL = /\b(quick(ly)?|fast|just|only|tiny|typo|small|one-liner|asap|now)\b/i;
const DEEP_SIGNAL =
  /\b(overnight|everything|entire|full|suite|comprehensive|production|harden|refactor|all\b|\d{2,}\s+features?)\b/i;
const STRICT_SIGNAL = /\b(strict|verify|test|proof|audit|secure|security|zero bug|perfect)\b/i;

/**
 * Infer continuous intent weights (wSpeed, wScope, wRigor) from a user prompt without an extra LLM call.
 */
export function inferPromptIntent(prompt: string): PromptIntentWeights {
  const text = prompt.trim();
  const isQuick = QUICK_SIGNAL.test(text);
  const isDeep = DEEP_SIGNAL.test(text);
  const isStrict = STRICT_SIGNAL.test(text);
  const wordCount = text.split(/\s+/).filter(Boolean).length;

  let wSpeed = 0.5;
  let wScope = Math.min(1, 0.25 + wordCount / 120);
  let wRigor = 0.6;

  if (isQuick && !isDeep) {
    wSpeed = 0.9;
    wScope = Math.min(wScope, 0.25);
    wRigor = isStrict ? 0.65 : 0.35;
  } else if (isDeep) {
    wSpeed = 0.2;
    wScope = 0.95;
    wRigor = 0.9;
  }

  if (isStrict) {
    wRigor = Math.max(wRigor, 0.9);
  }

  return { wSpeed, wScope, wRigor };
}

/**
 * Compute Potential Energy V(x): scalar distance remaining to a verified goal state.
 */
export function computePotential(
  state: TrajectoryProgressState,
  weights: PromptIntentWeights,
): number {
  const checkEnergy = weights.wRigor * 10 * state.failingChecks;
  const taskEnergy = weights.wScope * 8 * state.openTasks;
  const stallPenalty = state.consecutiveStalls * 6;
  return checkEnergy + taskEnergy + stallPenalty;
}

/**
 * Compute Kinetic / Action Cost T(u): normalized resource cost of taking candidate action u.
 */
export function computeActionCost(action: ActionCandidate, weights: PromptIntentWeights): number {
  const tokenTerm = (action.expectedUncachedTokens / 4_000) * (0.5 + weights.wSpeed);
  const latencyTerm = (action.expectedLatencyMs / 2_000) * weights.wSpeed;
  const usdTerm = action.expectedUsd * 40 * (0.5 + weights.wSpeed);
  return tokenTerm + latencyTerm + usdTerm;
}

/**
 * Evaluate H(x, u) = T(u) + V(x') for candidate actions and return the Hamiltonian-optimal choice.
 */
export function selectOptimalAction(
  state: TrajectoryProgressState,
  weights: PromptIntentWeights,
  candidates: readonly ActionCandidate[],
): { best: ActionCandidate; hamiltonian: number; currentPotential: number } {
  const currentPotential = computePotential(state, weights);
  let best = candidates[0];
  if (!best) {
    throw new Error('selectOptimalAction requires at least one candidate');
  }
  let bestH = Number.POSITIVE_INFINITY;

  for (const c of candidates) {
    const nextState: TrajectoryProgressState = {
      ...state,
      failingChecks: Math.max(0, state.failingChecks - c.expectedDeltaChecks),
      openTasks: Math.max(0, state.openTasks - c.expectedDeltaTasks),
      consecutiveStalls:
        c.expectedDeltaChecks > 0 || c.expectedDeltaTasks > 0 ? 0 : state.consecutiveStalls,
    };
    const h = computeActionCost(c, weights) + computePotential(nextState, weights);
    if (h < bestH) {
      bestH = h;
      best = c;
    }
  }

  return { best, hamiltonian: bestH, currentPotential };
}

/**
 * Derive default TrajectoryToggles automatically from prompt intent weights.
 */
export function togglesFromIntent(weights: PromptIntentWeights): TrajectoryToggles {
  return {
    mode: weights.wScope > 0.75 ? 'planner' : 'auto',
    priority: weights.wSpeed >= 0.7 ? 'fast' : 'deep',
    context: weights.wSpeed >= 0.7 ? 'tight' : weights.wScope >= 0.8 ? 'full' : 'balanced',
    verify: weights.wRigor >= 0.75 ? 'strict' : 'affected',
    autonomy: weights.wScope >= 0.85 ? 'daemon' : 'interactive',
  };
}

/**
 * Modulate inferred intent weights when the operator passes `--priority fast|deep`.
 */
export function applyPriorityToWeights(
  weights: PromptIntentWeights,
  priority: TrajectoryPriorityToggle,
): PromptIntentWeights {
  if (priority === 'fast') {
    return {
      wSpeed: Math.min(1, weights.wSpeed + 0.25),
      wScope: Math.max(0.15, Number((weights.wScope * 0.75).toFixed(3))),
      wRigor: weights.wRigor,
    };
  }
  return {
    wSpeed: Math.max(0.15, Number((weights.wSpeed * 0.65).toFixed(3))),
    wScope: Math.max(weights.wScope, 0.85),
    wRigor: Math.max(weights.wRigor, 0.9),
  };
}

/**
 * Adapt context section visibility to `--context tight|balanced|full` without exposing hidden sections.
 */
export function sectionsForTrajectory(
  base: SectionModes,
  context: TrajectoryContextToggle,
): SectionModes {
  if (context === 'balanced') return base;
  const pick = (
    mode: SectionModes[keyof SectionModes],
    fallback: SectionModes[keyof SectionModes],
  ) => (mode === 'hidden' ? 'hidden' : fallback);
  if (context === 'tight') {
    return {
      role: pick(base.role, 'optional'),
      codemap: pick(base.codemap, 'optional'),
      intent: pick(base.intent, 'optional'),
      lessons: pick(base.lessons, 'optional'),
      progress: pick(base.progress, 'pinned'),
    };
  }
  return {
    role: pick(base.role, 'pinned'),
    codemap: pick(base.codemap, 'pinned'),
    intent: pick(base.intent, 'pinned'),
    lessons: pick(base.lessons, 'pinned'),
    progress: pick(base.progress, 'pinned'),
  };
}

/**
 * Deduplicate resolved model chains by `<provider>:<id>` while preserving preference order.
 */
export function dedupeModels<T extends { provider: string; id: string }>(
  models: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of models) {
    const key = `${m.provider}:${m.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}
