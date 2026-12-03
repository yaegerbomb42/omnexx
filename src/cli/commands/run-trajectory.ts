import { Option, type Command } from 'commander';
import { loadConfig } from '../../config/load.js';
import type { ConfigInput } from '../../config/schema.js';
import { TRAJECTORY_MODEL_REF, TRAJECTORY_VALUES } from '../../config/sections/trajectory.js';
import {
  resolveTrajectorySettings,
  trajectoryEnvName,
  type ResolvedTrajectory,
  type TrajectoryChoice,
  type TrajectoryKey,
} from '../../config/trajectory.js';
import { UsageError } from '../../errors.js';
import type { CliIO } from '../io.js';

/**
 * The `omnexx run` trajectory toggles (see src/core/trajectory-router.ts). Each one has a long
 * spelling that matches the `[trajectory]` config key (`--trajectory-mode`) and, for the four
 * everyday ones, a short alias (`--mode`). Values reach the run as `OMNEXX_TRAJECTORY_*` env vars
 * resolved by src/config/trajectory.ts (flag > env > [trajectory] table > default), and the flags
 * are saved per run in `trajectory.json`, so a `resume` or a detached supervisor keeps them.
 */

export const TRAJECTORY_CHOICES = TRAJECTORY_VALUES;
export type { TrajectoryChoice };

type Toggle = keyof typeof TRAJECTORY_CHOICES;
const TOGGLES = Object.keys(TRAJECTORY_CHOICES) as Toggle[];
/** Toggles with a short alias (`--mode` for `--trajectory-mode`). */
const SHORT: readonly Toggle[] = ['mode', 'priority', 'context', 'verify'];

const HELP: Record<Toggle, string> = {
  mode: 'auto routes turns; planner = big-context only; micro = stateless <8k turns',
  priority: 'fast (fewer, cheaper turns) or deep (more planning and review)',
  context: 'how much context each turn carries',
  verify: 'affected (tests touched by the change) or strict (the full gate suite)',
  autonomy: 'interactive (ask when unsure) or daemon (never block on a person)',
};

/** `trajectory.json` in the run folder. */
export const TRAJECTORY_FILE = 'trajectory.json';

const camel = (t: Toggle): string => `trajectory${t.charAt(0).toUpperCase()}${t.slice(1)}`;

/** Register the toggles on `run`: short aliases shown in help, long spellings hidden. */
export function addTrajectoryOptions(cmd: Command): Command {
  for (const t of TOGGLES) {
    const values = TRAJECTORY_CHOICES[t];
    const long = new Option(`--trajectory-${t} <${t}>`, HELP[t]).choices(values);
    if (SHORT.includes(t)) {
      cmd.addOption(
        new Option(`--${t} <${t}>`, `${values.join(' | ')}: ${HELP[t]}`).choices(values),
      );
      long.hideHelp();
    }
    cmd.addOption(long);
  }
  return cmd.option(
    '--micro-model <provider:model>',
    'model for the stateless <8k micro executor turns',
  );
}

/** Merge short and long spellings; giving both with different values is an error. */
export function resolveTrajectory(flags: Readonly<Record<string, unknown>>): TrajectoryChoice {
  const out: Record<string, string> = {};
  for (const t of TOGGLES) {
    const short = SHORT.includes(t) ? flags[t] : undefined;
    const long = flags[camel(t)];
    if (typeof short === 'string' && typeof long === 'string' && short !== long)
      throw new UsageError(`--${t} ${short} conflicts with --trajectory-${t} ${long}`);
    const value = typeof long === 'string' ? long : short;
    if (typeof value !== 'string') continue;
    if (!(TRAJECTORY_CHOICES[t] as readonly string[]).includes(value))
      throw new UsageError(`--${t} is one of ${TRAJECTORY_CHOICES[t].join(', ')}, got "${value}"`);
    out[t] = value;
  }
  const micro = flags.microModel;
  if (typeof micro === 'string') {
    if (!TRAJECTORY_MODEL_REF.test(micro))
      throw new UsageError(`--micro-model expects provider:model, got "${micro}"`);
    out.microModel = micro;
  }
  return out;
}

/** The env vars a choice sets: OMNEXX_TRAJECTORY_MODE, …, OMNEXX_TRAJECTORY_MICRO_MODEL. */
export function trajectoryEnv(choice: TrajectoryChoice): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(choice)) {
    if (typeof value !== 'string') continue;
    env[trajectoryEnvName(key as TrajectoryKey)] = value;
  }
  return env;
}

/** Parse a saved `trajectory.json`, keeping only known, valid entries. */
export function parseTrajectoryFile(text: string): TrajectoryChoice {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof raw !== 'object' || raw === null) return {};
  const r = raw as Record<string, unknown>;
  const flags: Record<string, unknown> = { microModel: r.microModel };
  for (const t of TOGGLES) flags[camel(t)] = r[t];
  try {
    return resolveTrajectory(flags);
  } catch {
    return {};
  }
}

/**
 * Resolve a run's toggles against the env and the [trajectory] config table, and return the
 * io whose env carries every explicit value as OMNEXX_TRAJECTORY_* (what the router reads).
 * `choice` is the validated flags (or a run's saved trajectory.json); `flags` are the run's
 * config overrides, so the table is read exactly as the run will read the rest of its config.
 */
export async function withResolvedTrajectory(
  io: CliIO,
  cwd: string,
  choice: TrajectoryChoice,
  flags: ConfigInput = {},
): Promise<{ io: CliIO; trajectory: ResolvedTrajectory }> {
  const { config } = await loadConfig({ cwd, env: io.env, flags });
  const trajectory = resolveTrajectorySettings({
    flags: choice,
    env: io.env,
    file: config.trajectory,
  });
  return {
    io: { ...io, env: { ...io.env, ...trajectoryEnv(trajectory.explicit) } },
    trajectory,
  };
}
