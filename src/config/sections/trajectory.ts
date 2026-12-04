import { z } from 'zod';
import type {
  TrajectoryAutonomyToggle,
  TrajectoryContextToggle,
  TrajectoryModeToggle,
  TrajectoryPriorityToggle,
  TrajectoryVerifyToggle,
} from '../../core/trajectory-router.js';

/** The allowed values of each trajectory toggle; the CLI flags and env vars use the same lists. */
export const TRAJECTORY_VALUES = {
  mode: ['auto', 'planner', 'micro'] satisfies TrajectoryModeToggle[],
  priority: ['fast', 'deep'] satisfies TrajectoryPriorityToggle[],
  context: ['tight', 'balanced', 'full'] satisfies TrajectoryContextToggle[],
  verify: ['affected', 'strict'] satisfies TrajectoryVerifyToggle[],
  autonomy: ['interactive', 'daemon'] satisfies TrajectoryAutonomyToggle[],
} as const;

/** `provider:model`, the same shape as every other model reference in the config. */
export const TRAJECTORY_MODEL_REF = /^[a-z][a-z0-9_-]*:\S+$/;

/**
 * [trajectory]: Two-Mode Trajectory Router defaults.
 *
 * The toggle keys (mode/priority/context/verify/autonomy/micro_model) are the
 * persistent defaults for `omnexx run`'s trajectory toggles, so a project (or
 * your config.toml) can pin e.g. `mode = "micro"` and
 * `micro_model = "groq:llama-3.1-8b"` once instead of passing flags on every
 * run. They are deliberately optional with no default: a key absent here falls
 * through to the built-in default, and only keys set anywhere (flag,
 * OMNEXX_TRAJECTORY_* env, or this table) pin the router; otherwise the goal's
 * inferred intent picks the toggles. Precedence: flag > env > this table >
 * default (src/config/trajectory.ts).
 *
 * The micro_* keys steer the stateless micro-segment executor (scoped packet,
 * six tools, small token budget). `enabled` gates that machinery and stays
 * off by default until the bench/eval A/B gate passes (tokens/task down, pass
 * rate held, re-read rate not worse); with it off, a micro routing decision
 * only selects the cheap model chain, exactly as before.
 */
export const trajectory = z
  .strictObject({
    mode: z.enum(TRAJECTORY_VALUES.mode).optional(),
    priority: z.enum(TRAJECTORY_VALUES.priority).optional(),
    context: z.enum(TRAJECTORY_VALUES.context).optional(),
    verify: z.enum(TRAJECTORY_VALUES.verify).optional(),
    autonomy: z.enum(TRAJECTORY_VALUES.autonomy).optional(),
    /** Model for the stateless <8k micro executor turns. */
    micro_model: z
      .string()
      .regex(TRAJECTORY_MODEL_REF, 'expected "<provider>:<alias-or-model-id>"')
      .optional(),
    /** Run stateless micro segments when the router picks micro. Off until the A/B gate passes. */
    enabled: z.boolean().default(false),
    /** Models for micro segments, in failover order. Empty: the [models] cheap chain. */
    micro_models: z.array(z.string().regex(TRAJECTORY_MODEL_REF)).max(40).default([]),
    /** Model turns one micro segment may use before it escalates to the planner. */
    micro_max_turns: z.number().int().min(1).max(20).default(6),
    /** Total token budget for one micro prompt, output reserve included. */
    micro_context_budget: z.number().int().min(2_000).max(32_000).default(8_000),
    /** pinned: micro sees only the pinned state header + packet; full: plus the planner history tail. */
    micro_context: z.enum(['pinned', 'full']).default('pinned'),
    /** every-turn: run the packet's verify command after each edit turn; end-only: once at segment end; off: never. */
    micro_verify: z.enum(['every-turn', 'end-only', 'off']).default('every-turn'),
    /** full: micro segments chain freely; checkpoint: the planner reviews after every segment. */
    micro_autonomy: z.enum(['full', 'checkpoint']).default('full'),
  })
  .prefault({});

export type TrajectoryFileConfig = z.infer<typeof trajectory>;
/** The table as written (segment keys may be absent); resolution reads this shape. */
export type TrajectoryFileInput = z.input<typeof trajectory>;
