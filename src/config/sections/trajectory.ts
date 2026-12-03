import { z } from 'zod';

const modelRef = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*:\S+$/, 'expected "<provider>:<alias-or-model-id>"');

/**
 * [trajectory]: Two-Mode Trajectory Router. When enabled, each turn routes between
 * the big-context planner and a stateless micro executor that runs one scoped
 * micro-task packet (target files + verify command) inside a small token budget.
 * Off by default until the bench/eval A/B gate passes (tokens/task down, pass
 * rate held, re-read rate not worse).
 */
export const trajectory = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** auto: router decides per turn; planner/micro: pin every turn to one mode. */
    mode: z.enum(['auto', 'planner', 'micro']).default('auto'),
    priority: z.enum(['speed', 'quality', 'cost']).default('speed'),
    /** pinned: micro sees only the pinned state header + packet; full: plus the planner history tail. */
    context: z.enum(['pinned', 'full']).default('pinned'),
    /** every-turn: run the packet's verify command after each edit turn; end-only: once at segment end; off: never. */
    verify: z.enum(['every-turn', 'end-only', 'off']).default('every-turn'),
    /** full: micro segments chain freely; checkpoint: the planner reviews after every segment. */
    autonomy: z.enum(['full', 'checkpoint']).default('full'),
    /** Models for micro segments, in failover order. Empty: the [models] cheap chain. */
    micro_models: z.array(modelRef).max(40).default([]),
    /** Model turns one micro segment may use before it escalates to the planner. */
    micro_max_turns: z.number().int().min(1).max(20).default(6),
    /** Total token budget for one micro prompt, output reserve included. */
    micro_context_budget: z.number().int().min(2_000).max(32_000).default(8_000),
  })
  .prefault({});
