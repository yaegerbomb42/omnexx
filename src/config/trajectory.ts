import {
  DEFAULT_TRAJECTORY_TOGGLES,
  type TrajectoryToggles,
} from '../core/trajectory-router.js';
import { ConfigError } from '../errors.js';
import {
  TRAJECTORY_MODEL_REF,
  TRAJECTORY_VALUES,
  type TrajectoryFileConfig,
} from './sections/trajectory.js';

/**
 * One resolver for the trajectory toggles of a run, with a single precedence:
 *   CLI flag > OMNEXX_TRAJECTORY_* env > [trajectory] config table > built-in default.
 *
 * Only values that come from a flag, the env or the config are "explicit"; those are what a run
 * exports as OMNEXX_TRAJECTORY_* (the router reads that env). Defaults are never exported, so a
 * run with nothing set still lets the goal's inferred intent choose its toggles.
 */

export type TrajectoryToggle = keyof typeof TRAJECTORY_VALUES;
export const TRAJECTORY_TOGGLES = Object.keys(TRAJECTORY_VALUES) as TrajectoryToggle[];

/** A partial choice of toggles (what flags, a saved trajectory.json, or the env give). */
export type TrajectoryChoice = Partial<TrajectoryToggles> & { microModel?: string };

export type TrajectorySource = 'flag' | 'env' | 'config' | 'default';
export type TrajectoryKey = TrajectoryToggle | 'microModel';

export interface ResolvedTrajectory {
  /** Every toggle, filled with defaults; microModel only when one is set somewhere. */
  values: TrajectoryToggles & { microModel?: string };
  /** Where each value came from. */
  sources: Record<TrajectoryKey, TrajectorySource>;
  /** Only the non-default values, ready for `trajectoryEnv`. */
  explicit: TrajectoryChoice;
}

export interface TrajectoryInputs {
  /** Validated command-line (or saved per-run) choice. */
  flags?: TrajectoryChoice;
  env?: Readonly<Record<string, string | undefined>>;
  /** The parsed [trajectory] table. */
  file?: TrajectoryFileConfig;
}

/** The env var for a key: OMNEXX_TRAJECTORY_MODE, …, OMNEXX_TRAJECTORY_MICRO_MODEL. */
export function trajectoryEnvName(key: TrajectoryKey): string {
  return `OMNEXX_TRAJECTORY_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: TrajectoryKey,
): string | undefined {
  const raw = env[trajectoryEnvName(key)]?.trim();
  if (!raw) return undefined;
  const ok =
    key === 'microModel'
      ? TRAJECTORY_MODEL_REF.test(raw)
      : (TRAJECTORY_VALUES[key] as readonly string[]).includes(raw);
  if (!ok)
    throw new ConfigError(
      `${trajectoryEnvName(key)}="${raw}" is not valid`,
      key === 'microModel'
        ? 'expected "<provider>:<model>"'
        : `one of ${TRAJECTORY_VALUES[key].join(', ')}, or unset it`,
    );
  return raw;
}

export function resolveTrajectorySettings(inputs: TrajectoryInputs): ResolvedTrajectory {
  const flags = inputs.flags ?? {};
  const env = inputs.env ?? {};
  const file = inputs.file ?? {};
  const sources: Record<TrajectoryKey, TrajectorySource> = {
    mode: 'default',
    priority: 'default',
    context: 'default',
    verify: 'default',
    autonomy: 'default',
    microModel: 'default',
  };
  const explicit: TrajectoryChoice = {};
  /** First set value of flag > env > config, recording its source; undefined if none. */
  const pick = <K extends TrajectoryKey>(
    key: K,
    fromFile: string | undefined,
    isValue: (v: string) => v is NonNullable<TrajectoryChoice[K]>,
  ): NonNullable<TrajectoryChoice[K]> | undefined => {
    const candidates: [TrajectorySource, string | undefined][] = [
      ['flag', flags[key]],
      ['env', envValue(env, key)],
      ['config', fromFile],
    ];
    for (const [source, value] of candidates) {
      if (value === undefined || value === '' || !isValue(value)) continue;
      sources[key] = source;
      explicit[key] = value;
      return value;
    }
    return undefined;
  };
  const oneOf =
    <T extends string>(allowed: readonly T[]) =>
    (v: string): v is T =>
      (allowed as readonly string[]).includes(v);
  const isModel = (v: string): v is string => TRAJECTORY_MODEL_REF.test(v);
  const d = DEFAULT_TRAJECTORY_TOGGLES;
  const toggles: TrajectoryToggles = {
    mode: pick('mode', file.mode, oneOf(TRAJECTORY_VALUES.mode)) ?? d.mode,
    priority: pick('priority', file.priority, oneOf(TRAJECTORY_VALUES.priority)) ?? d.priority,
    context: pick('context', file.context, oneOf(TRAJECTORY_VALUES.context)) ?? d.context,
    verify: pick('verify', file.verify, oneOf(TRAJECTORY_VALUES.verify)) ?? d.verify,
    autonomy: pick('autonomy', file.autonomy, oneOf(TRAJECTORY_VALUES.autonomy)) ?? d.autonomy,
  };
  const microModel = pick('microModel', file.micro_model, isModel);
  return {
    values: { ...toggles, ...(microModel ? { microModel } : {}) },
    sources,
    explicit,
  };
}

/** "mode=micro (config), verify=strict (flag)" — the explicit choices, or undefined if none. */
export function describeTrajectory(resolved: ResolvedTrajectory): string | undefined {
  const parts = (Object.keys(resolved.explicit) as TrajectoryKey[]).map((key) => {
    const name = key === 'microModel' ? 'micro_model' : key;
    return `${name}=${String(resolved.values[key])} (${resolved.sources[key]})`;
  });
  return parts.length ? parts.join(', ') : undefined;
}
