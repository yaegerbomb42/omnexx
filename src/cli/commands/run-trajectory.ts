import { Option, type Command } from 'commander';
import type {
  TrajectoryAutonomyToggle,
  TrajectoryContextToggle,
  TrajectoryModeToggle,
  TrajectoryPriorityToggle,
  TrajectoryToggles,
  TrajectoryVerifyToggle,
} from '../../core/trajectory-router.js';
import { UsageError } from '../../errors.js';

/**
 * The `omnexx run` trajectory toggles (see src/core/trajectory-router.ts). Each one has a long
 * spelling that matches the `[trajectory]` config key (`--trajectory-mode`) and, for the four
 * everyday ones, a short alias (`--mode`). Values reach the run as `OMNEXX_TRAJECTORY_*` env vars
 * (config precedence: flag > env > file) and are saved per run in `trajectory.json`, so a
 * `resume` or a detached supervisor keeps them.
 */

export const TRAJECTORY_CHOICES = {
  mode: ['auto', 'planner', 'micro'] satisfies TrajectoryModeToggle[],
  priority: ['fast', 'deep'] satisfies TrajectoryPriorityToggle[],
  context: ['tight', 'balanced', 'full'] satisfies TrajectoryContextToggle[],
  verify: ['affected', 'strict'] satisfies TrajectoryVerifyToggle[],
  autonomy: ['interactive', 'daemon'] satisfies TrajectoryAutonomyToggle[],
} as const;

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

/** The run's chosen toggles; unset ones fall through to config. */
export type TrajectoryChoice = Partial<TrajectoryToggles> & { microModel?: string };

/** `trajectory.json` in the run folder. */
export const TRAJECTORY_FILE = 'trajectory.json';

const MODEL_REF = /^[a-z][a-z0-9_-]*:\S+$/;
const camel = (t: Toggle): string => `trajectory${t[0]!.toUpperCase()}${t.slice(1)}`;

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
    if (!MODEL_REF.test(micro))
      throw new UsageError(`--micro-model expects provider:model, got "${micro}"`);
    out.microModel = micro;
  }
  return out as TrajectoryChoice;
}

/** The env vars a choice sets: OMNEXX_TRAJECTORY_MODE, …, OMNEXX_TRAJECTORY_MICRO_MODEL. */
export function trajectoryEnv(choice: TrajectoryChoice): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(choice)) {
    if (typeof value !== 'string') continue;
    const name = key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    env[`OMNEXX_TRAJECTORY_${name}`] = value;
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
