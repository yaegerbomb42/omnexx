import { describe, expect, it } from 'vitest';
import { storeKey } from '../../../src/auth/keys.js';
import {
  runDoctorChecks,
  versionAtLeast,
  type DoctorDeps,
} from '../../../src/cli/commands/doctor.js';
import { defaultConfig } from '../../../src/config/load.js';
import type { ConfigInput } from '../../../src/config/schema.js';
import { resolvePaths } from '../../../src/core/paths.js';
import { cli } from '../../support/cli.js';
import { secretCorpus } from '../../support/secrets.js';
import { isolatedEnv, tempRepo } from '../../support/tmp.js';

function deps(env: NodeJS.ProcessEnv, config: ConfigInput = {}): DoctorDeps {
  return {
    env,
    paths: resolvePaths(env),
    config: defaultConfig(config),
    offline: true,
    nodeVersion: 'v24.1.0',
    versionOf: (b) => Promise.resolve(b === 'docker' ? undefined : `${b} 1.0`),
    fetch: globalThis.fetch,
    now: Date.now,
  };
}

describe('doctor never prints a key', () => {
  it('masks a key from env and from the credentials file, in text and --json', async () => {
    const key = secretCorpus().anthropic;
    for (const source of ['env', 'file'] as const) {
      const env = await isolatedEnv(source === 'env' ? { ANTHROPIC_API_KEY: key } : {});
      if (source === 'file') await storeKey(resolvePaths(env), 'anthropic', key);
      const cwd = await tempRepo();
      for (const args of [
        ['doctor', '--offline'],
        ['doctor', '--offline', '--json'],
      ]) {
        const r = await cli(args, { cwd, env });
        const all = r.stdout + r.stderr;
        expect(all).not.toContain(key);
        expect(all).not.toContain(key.slice(7, 30));
        expect(all).toContain(`present (sk-ant-…${key.slice(-4)})`);
      }
    }
  });

  it('fails with an actionable message when no key exists', async () => {
    const env = await isolatedEnv();
    const r = await cli(['doctor', '--offline'], { cwd: await tempRepo(), env });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/omnexx auth set anthropic/);
  });
});

describe('doctor checks', () => {
  it('flags old node, missing git, docker only when configured, enabled workers', async () => {
    const d = deps(await isolatedEnv(), {
      sandbox: 'docker',
      workers: { aider: { enabled: true } },
    });
    d.nodeVersion = 'v20.0.0';
    d.versionOf = () => Promise.resolve(undefined);
    const byName = Object.fromEntries((await runDoctorChecks(d)).map((c) => [c.name, c]));
    expect(byName.node?.status).toBe('fail');
    expect(byName.git?.status).toBe('fail');
    expect(byName.ripgrep?.status).toBe('warn');
    expect(byName.docker?.status).toBe('fail');
    expect(byName['worker aider']?.detail).toMatch(/not available until M3/);
    expect(byName['provider network']?.status).toBe('skip');
  });
});

describe('doctor: provider endpoints', () => {
  it('reports each endpoint and whether its key is set, masked', async () => {
    const key = 'sk-or-' + 'v1-' + 'q'.repeat(30);
    const d = deps(await isolatedEnv({ OPENROUTER_API_KEY: key }), {
      providers: {
        endpoints: {
          openrouter: {
            base_url: 'https://openrouter.ai/api/v1',
            api_key_env: 'OPENROUTER_API_KEY',
          },
          groq: { base_url: 'https://api.groq.com/openai/v1', api_key_env: 'GROQ_API_KEY' },
          ollama: { base_url: 'http://localhost:11434/v1', free: true },
        },
      },
    });
    const byName = Object.fromEntries((await runDoctorChecks(d)).map((c) => [c.name, c]));
    expect(byName['provider openrouter']).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('key present (sk-…qqqq)') as string,
    });
    expect(JSON.stringify(byName)).not.toContain(key);
    expect(byName['provider groq']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('GROQ_API_KEY is not set') as string,
    });
    expect(byName['provider ollama']?.detail).toContain('no key needed; free');
  });
});

describe('doctor: anthropic key is optional when no role uses it', () => {
  it('skips instead of failing', async () => {
    const d = deps(await isolatedEnv(), {
      models: { planner: 'local:m', worker: 'local:m', cheap: 'local:m' },
      providers: { endpoints: { local: { base_url: 'http://localhost:11434/v1', free: true } } },
    });
    const byName = Object.fromEntries((await runDoctorChecks(d)).map((c) => [c.name, c]));
    expect(byName['anthropic key']?.status).toBe('skip');
  });
});

describe('helpers', () => {
  it('versionAtLeast', () => {
    expect(versionAtLeast('0.35.0', [0, 35, 0])).toBe(true);
    expect(versionAtLeast('v0.36.1', [0, 35, 0])).toBe(true);
    expect(versionAtLeast('0.34.99', [0, 35, 0])).toBe(false);
    expect(versionAtLeast('garbage', [0, 35, 0])).toBe(false);
  });
});
