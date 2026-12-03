import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig, envLayer, loadConfig } from '../../../src/config/load.js';
import { ConfigError } from '../../../src/errors.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

describe('[trajectory] config', () => {
  it('defaults to disabled with the designed toggles', () => {
    expect(defaultConfig().trajectory).toEqual({
      enabled: false,
      mode: 'auto',
      priority: 'speed',
      context: 'pinned',
      verify: 'every-turn',
      autonomy: 'full',
      micro_models: [],
      micro_max_turns: 6,
      micro_context_budget: 8_000,
    });
  });

  it('parses a [trajectory] table from omnexx.toml', async () => {
    const cwd = await tempDir();
    const env = await isolatedEnv();
    await writeFile(
      join(cwd, 'omnexx.toml'),
      [
        '[trajectory]',
        'enabled = true',
        'mode = "micro"',
        'priority = "cost"',
        'context = "full"',
        'verify = "end-only"',
        'autonomy = "checkpoint"',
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
      priority: 'cost',
      context: 'full',
      verify: 'end-only',
      autonomy: 'checkpoint',
      micro_models: ['groq:llama-4-70b', 'mistral:small'],
      micro_max_turns: 4,
      micro_context_budget: 6_000,
    });
  });

  it('rejects unknown keys and bad toggle values', async () => {
    const cwd = await tempDir();
    const env = await isolatedEnv();
    await writeFile(join(cwd, 'omnexx.toml'), '[trajectory]\nenabled = true\nbogus = 1\n');
    await expect(loadConfig({ cwd, env })).rejects.toBeInstanceOf(ConfigError);
    await writeFile(join(cwd, 'omnexx.toml'), '[trajectory]\nverify = "sometimes"\n');
    await expect(loadConfig({ cwd, env })).rejects.toBeInstanceOf(ConfigError);
    await writeFile(join(cwd, 'omnexx.toml'), '[trajectory]\nmicro_models = ["no-colon"]\n');
    await expect(loadConfig({ cwd, env })).rejects.toBeInstanceOf(ConfigError);
  });

  it('maps OMNEXX_TRAJECTORY_* env overrides, micro models comma-separated', async () => {
    const layer = envLayer({
      OMNEXX_TRAJECTORY_ENABLED: 'true',
      OMNEXX_TRAJECTORY_MODE: 'planner',
      OMNEXX_TRAJECTORY_VERIFY: 'off',
      OMNEXX_TRAJECTORY_MICRO_MODELS: 'groq:llama-4-70b, mistral:small',
      OMNEXX_TRAJECTORY_MICRO_MAX_TURNS: '3',
    });
    expect(layer).toEqual({
      trajectory: {
        enabled: true,
        mode: 'planner',
        verify: 'off',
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
