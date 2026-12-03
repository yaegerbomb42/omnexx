import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseTrajectoryFile,
  resolveTrajectory,
  trajectoryEnv,
} from '../../../src/cli/commands/run-trajectory.js';
import { withTrajectory } from '../../../src/cli/commands/run.js';
import { UsageError } from '../../../src/errors.js';
import { cli } from '../../support/cli.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

describe('run trajectory toggles', () => {
  it('short flags alias the long ones; both agreeing is fine, disagreeing is an error', () => {
    expect(resolveTrajectory({ mode: 'micro', verify: 'strict' })).toEqual({
      mode: 'micro',
      verify: 'strict',
    });
    expect(resolveTrajectory({ mode: 'micro', trajectoryMode: 'micro' })).toEqual({
      mode: 'micro',
    });
    expect(() => resolveTrajectory({ mode: 'micro', trajectoryMode: 'planner' })).toThrow(
      UsageError,
    );
    expect(() => resolveTrajectory({ trajectoryPriority: 'slow' })).toThrow(/fast, deep/);
  });

  it('autonomy and micro-model have long forms only; micro-model must be provider:model', () => {
    expect(
      resolveTrajectory({ trajectoryAutonomy: 'daemon', microModel: 'groq:llama-3.1-8b-instant' }),
    ).toEqual({ autonomy: 'daemon', microModel: 'groq:llama-3.1-8b-instant' });
    expect(() => resolveTrajectory({ microModel: 'llama' })).toThrow(/provider:model/);
  });

  it('maps onto OMNEXX_TRAJECTORY_* env vars and onto the io the run uses', () => {
    const choice = resolveTrajectory({
      context: 'tight',
      trajectoryAutonomy: 'daemon',
      microModel: 'local:qwen',
    });
    expect(trajectoryEnv(choice)).toEqual({
      OMNEXX_TRAJECTORY_CONTEXT: 'tight',
      OMNEXX_TRAJECTORY_AUTONOMY: 'daemon',
      OMNEXX_TRAJECTORY_MICRO_MODEL: 'local:qwen',
    });
    const io = { env: { A: '1' } } as unknown as Parameters<typeof withTrajectory>[0];
    expect(withTrajectory(io, choice).env).toMatchObject({
      A: '1',
      OMNEXX_TRAJECTORY_CONTEXT: 'tight',
    });
    expect(withTrajectory(io, {})).toBe(io);
  });

  it('a saved trajectory.json round-trips and ignores junk', () => {
    const saved = { mode: 'planner', priority: 'deep', microModel: 'x:y' };
    expect(parseTrajectoryFile(JSON.stringify(saved))).toEqual(saved);
    expect(parseTrajectoryFile('{"mode":"nope"}')).toEqual({});
    expect(parseTrajectoryFile('not json')).toEqual({});
  });

  it('the CLI rejects a bad toggle before doing anything', async () => {
    const env = await isolatedEnv();
    const cwd = await tempDir();
    await mkdir(join(cwd, 'src'), { recursive: true });
    await writeFile(join(cwd, 'src', 'a.ts'), '');
    const r = await cli(['run', 'goal', '--context', 'huge'], { cwd, env });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/tight, balanced, full/);
    const both = await cli(['run', 'goal', '--mode', 'auto', '--trajectory-mode', 'micro'], {
      cwd,
      env,
    });
    expect(both.code).toBe(1);
    expect(both.stderr).toMatch(/conflicts/);
  });
});
