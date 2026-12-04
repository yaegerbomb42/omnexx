import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withResolvedTrajectory } from '../../../src/cli/commands/run-trajectory.js';
import type { CliIO } from '../../../src/cli/io.js';
import { defaultConfig, envLayer, loadConfig } from '../../../src/config/load.js';
import {
  describeTrajectory,
  resolveTrajectorySettings,
  trajectoryEnvName,
} from '../../../src/config/trajectory.js';
import { trajectoryConfigFromEnv } from '../../../src/core/trajectory-router.js';
import { ConfigError } from '../../../src/errors.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

async function setup(project?: string, user?: string) {
  const cwd = await tempDir();
  const env = await isolatedEnv();
  if (project !== undefined) await writeFile(join(cwd, 'omnexx.toml'), project);
  if (user !== undefined) {
    await mkdir(String(env.OMNEXX_CONFIG_HOME), { recursive: true });
    await writeFile(join(String(env.OMNEXX_CONFIG_HOME), 'config.toml'), user);
  }
  return { cwd, env };
}

describe('[trajectory] config table', () => {
  it('pins no router toggle by default; segment machinery defaults off', () => {
    expect(defaultConfig().trajectory).toEqual({
      enabled: false,
      micro_models: [],
      micro_max_turns: 6,
      micro_context_budget: 8_000,
      micro_context: 'pinned',
      micro_verify: 'every-turn',
      micro_autonomy: 'full',
    });
  });

  it('parses every key with strict values', () => {
    const t = defaultConfig({
      trajectory: {
        mode: 'micro',
        priority: 'deep',
        context: 'tight',
        verify: 'strict',
        autonomy: 'daemon',
        micro_model: 'groq:llama-3.1-8b-instant',
      },
    }).trajectory;
    expect(t).toEqual({
      mode: 'micro',
      priority: 'deep',
      context: 'tight',
      verify: 'strict',
      autonomy: 'daemon',
      micro_model: 'groq:llama-3.1-8b-instant',
      enabled: false,
      micro_models: [],
      micro_max_turns: 6,
      micro_context_budget: 8_000,
      micro_context: 'pinned',
      micro_verify: 'every-turn',
      micro_autonomy: 'full',
    });
  });

  it('rejects a bad value, a bad model ref and an unknown key, naming the file', async () => {
    for (const [toml, msg] of [
      ['[trajectory]\nmode = "turbo"\n', /trajectory\.mode/],
      ['[trajectory]\nmicro_model = "llama"\n', /provider/],
      ['[trajectory]\nmood = "auto"\n', /mood/],
    ] as const) {
      const { cwd, env } = await setup(toml);
      const err = await loadConfig({ cwd, env }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toMatch(msg);
      expect((err as Error).message).toMatch(/omnexx\.toml/);
    }
  });

  it('a project omnexx.toml key beats the same key in your config.toml; others merge', async () => {
    const { cwd, env } = await setup(
      '[trajectory]\nmode = "planner"\n',
      '[trajectory]\nmode = "micro"\nverify = "strict"\n',
    );
    const { config } = await loadConfig({ cwd, env });
    expect(config.trajectory).toMatchObject({ mode: 'planner', verify: 'strict' });
    expect(config.trajectory.priority).toBeUndefined();
  });
});

describe('resolveTrajectorySettings: flag > env > config > default', () => {
  it('fills defaults and exports nothing when nothing is set', () => {
    const r = resolveTrajectorySettings({});
    expect(r.values).toEqual({
      mode: 'auto',
      priority: 'fast',
      context: 'balanced',
      verify: 'affected',
      autonomy: 'interactive',
    });
    expect(r.explicit).toEqual({});
    expect(Object.values(r.sources).every((s) => s === 'default')).toBe(true);
    expect(describeTrajectory(r)).toBeUndefined();
  });

  it('takes each key from the highest layer that sets it', () => {
    const r = resolveTrajectorySettings({
      flags: { mode: 'micro' },
      env: { OMNEXX_TRAJECTORY_MODE: 'planner', OMNEXX_TRAJECTORY_PRIORITY: 'deep' },
      file: { mode: 'auto', priority: 'fast', verify: 'strict', micro_model: 'groq:small' },
    });
    expect(r.values).toMatchObject({
      mode: 'micro',
      priority: 'deep',
      verify: 'strict',
      context: 'balanced',
      microModel: 'groq:small',
    });
    expect(r.sources).toEqual({
      mode: 'flag',
      priority: 'env',
      verify: 'config',
      context: 'default',
      autonomy: 'default',
      microModel: 'config',
    });
    expect(r.explicit).toEqual({
      mode: 'micro',
      priority: 'deep',
      verify: 'strict',
      microModel: 'groq:small',
    });
    expect(describeTrajectory(r)).toBe(
      'mode=micro (flag), priority=deep (env), verify=strict (config), micro_model=groq:small (config)',
    );
  });

  it('env beats config and flag beats env for micro_model too', () => {
    const file = { micro_model: 'groq:file' };
    const env = { OMNEXX_TRAJECTORY_MICRO_MODEL: 'cerebras:env' };
    expect(resolveTrajectorySettings({ env, file }).values.microModel).toBe('cerebras:env');
    expect(
      resolveTrajectorySettings({ flags: { microModel: 'ollama:flag' }, env, file }).values
        .microModel,
    ).toBe('ollama:flag');
  });

  it('ignores empty or blank env values instead of treating them as set', () => {
    const r = resolveTrajectorySettings({
      env: { OMNEXX_TRAJECTORY_MODE: '', OMNEXX_TRAJECTORY_VERIFY: '   ' },
      file: { mode: 'planner' },
    });
    expect(r.sources.mode).toBe('config');
    expect(r.sources.verify).toBe('default');
  });

  it('fails loudly on an invalid env value instead of silently using the default', () => {
    expect(() => resolveTrajectorySettings({ env: { OMNEXX_TRAJECTORY_CONTEXT: 'huge' } })).toThrow(
      ConfigError,
    );
    expect(() => resolveTrajectorySettings({ env: { OMNEXX_TRAJECTORY_CONTEXT: 'huge' } })).toThrow(
      /OMNEXX_TRAJECTORY_CONTEXT/,
    );
    expect(() =>
      resolveTrajectorySettings({ env: { OMNEXX_TRAJECTORY_MICRO_MODEL: 'no-provider' } }),
    ).toThrow(/OMNEXX_TRAJECTORY_MICRO_MODEL/);
  });

  it('names env vars the way the router reads them', () => {
    expect(trajectoryEnvName('mode')).toBe('OMNEXX_TRAJECTORY_MODE');
    expect(trajectoryEnvName('microModel')).toBe('OMNEXX_TRAJECTORY_MICRO_MODEL');
  });
});

describe('withResolvedTrajectory: the env a run hands the router', () => {
  const io = (env: NodeJS.ProcessEnv, cwd: string): CliIO =>
    ({ env, cwd }) as unknown as CliIO;

  it('a [trajectory] table in omnexx.toml reaches the router as OMNEXX_TRAJECTORY_*', async () => {
    const { cwd, env } = await setup(
      '[trajectory]\nmode = "micro"\ncontext = "tight"\nmicro_model = "groq:llama-3.1-8b-instant"\n',
    );
    env.OMNEXX_TRAJECTORY_CONTEXT = 'full';
    const { io: out, trajectory } = await withResolvedTrajectory(io(env, cwd), cwd, {
      verify: 'strict',
    });
    expect(out.env).toMatchObject({
      OMNEXX_TRAJECTORY_MODE: 'micro',
      OMNEXX_TRAJECTORY_CONTEXT: 'full',
      OMNEXX_TRAJECTORY_VERIFY: 'strict',
      OMNEXX_TRAJECTORY_MICRO_MODEL: 'groq:llama-3.1-8b-instant',
    });
    expect(out.env.OMNEXX_TRAJECTORY_PRIORITY).toBeUndefined();
    expect(trajectory.sources).toMatchObject({ mode: 'config', context: 'env', verify: 'flag' });
    // The router, which reads only the env, now sees exactly the resolved toggles.
    expect(trajectoryConfigFromEnv(out.env)).toEqual({
      toggles: {
        mode: 'micro',
        priority: 'fast',
        context: 'full',
        verify: 'strict',
        autonomy: 'interactive',
      },
      microModel: 'groq:llama-3.1-8b-instant',
    });
  });

  it('leaves the env untouched when nothing is set anywhere', async () => {
    const { cwd, env } = await setup('');
    const { io: out } = await withResolvedTrajectory(io(env, cwd), cwd, {});
    expect(Object.keys(out.env).filter((k) => k.startsWith('OMNEXX_TRAJECTORY_'))).toEqual([]);
  });
});

describe('[trajectory] micro-segment keys', () => {
  it('parses segment keys from omnexx.toml', async () => {
    const cwd = await tempDir();
    const env = await isolatedEnv();
    await writeFile(
      join(cwd, 'omnexx.toml'),
      [
        '[trajectory]',
        'enabled = true',
        'mode = "micro"',
        'priority = "deep"',
        'micro_context = "full"',
        'micro_verify = "end-only"',
        'micro_autonomy = "checkpoint"',
        'micro_models = ["groq:llama-4-70b", "mistral:small"]',
        'micro_max_turns = 4',
        'micro_context_budget = 6000',
        '',
      ].join('\n'),
    );
    const { config } = await loadConfig({ cwd, env });
    expect(config.trajectory).toEqual({
      enabled: true,
      mode: 'micro',
      priority: 'deep',
      micro_context: 'full',
      micro_verify: 'end-only',
      micro_autonomy: 'checkpoint',
      micro_models: ['groq:llama-4-70b', 'mistral:small'],
      micro_max_turns: 4,
      micro_context_budget: 6_000,
    });
  });

  it('rejects bad segment values', async () => {
    const cwd = await tempDir();
    const env = await isolatedEnv();
    await writeFile(join(cwd, 'omnexx.toml'), '[trajectory]\nmicro_verify = "sometimes"\n');
    await expect(loadConfig({ cwd, env })).rejects.toBeInstanceOf(ConfigError);
    await writeFile(join(cwd, 'omnexx.toml'), '[trajectory]\nmicro_models = ["no-colon"]\n');
    await expect(loadConfig({ cwd, env })).rejects.toBeInstanceOf(ConfigError);
    await writeFile(join(cwd, 'omnexx.toml'), '[trajectory]\nmicro_max_turns = 99\n');
    await expect(loadConfig({ cwd, env })).rejects.toBeInstanceOf(ConfigError);
  });

  it('maps OMNEXX_TRAJECTORY_* segment env overrides, micro models comma-separated', async () => {
    const layer = envLayer({
      OMNEXX_TRAJECTORY_ENABLED: 'true',
      OMNEXX_TRAJECTORY_MICRO_VERIFY: 'off',
      OMNEXX_TRAJECTORY_MICRO_MODELS: 'groq:llama-4-70b, mistral:small',
      OMNEXX_TRAJECTORY_MICRO_MAX_TURNS: '3',
    });
    expect(layer).toEqual({
      trajectory: {
        enabled: true,
        micro_verify: 'off',
        micro_models: ['groq:llama-4-70b', 'mistral:small'],
        micro_max_turns: 3,
      },
    });

    const cwd = await tempDir();
    const env = await isolatedEnv();
    env.OMNEXX_TRAJECTORY_ENABLED = '1';
    env.OMNEXX_TRAJECTORY_MICRO_MODELS = 'groq:llama-4-70b,mistral:small';
    const { config } = await loadConfig({ cwd, env });
    expect(config.trajectory.enabled).toBe(true);
    expect(config.trajectory.micro_models).toEqual(['groq:llama-4-70b', 'mistral:small']);
  });
});
