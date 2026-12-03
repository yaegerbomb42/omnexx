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
 * [trajectory]: the persistent defaults for `omnexx run`'s trajectory toggles, so a project (or
 * your config.toml) can pin e.g. `mode = "micro"` and `micro_model = "groq:llama-3.1-8b"` once
 * instead of passing flags on every run. Keys are deliberately optional with no default: a key
 * that is absent here falls through to the built-in default, and only keys that are set anywhere
 * (flag, OMNEXX_TRAJECTORY_* env, or this table) pin the router; otherwise the goal's inferred
 * intent picks the toggles. Precedence: flag > env > this table > default
 * (src/config/trajectory.ts).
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
  })
  .prefault({});

export type TrajectoryFileConfig = z.infer<typeof trajectory>;
