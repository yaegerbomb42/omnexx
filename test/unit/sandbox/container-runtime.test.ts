/**
 * ContainerRuntime (daemon-v2): the daemon's container sandbox runtime over
 * DockerSandbox. The allow_network_in_bash knob is authoritative for the
 * container network; availability is probe-cached; run options and results
 * map faithfully.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/load.js';
import type { ExecOptions, ExecResult } from '../../../src/core/exec.js';
import type { DockerSandbox, SandboxSpec } from '../../../src/security/sandbox-docker.js';
import {
  ContainerRuntime,
  resolveGitCommonDir,
} from '../../../src/sandbox/runtime/container-runtime.js';
import { tempDir } from '../../support/tmp.js';

interface FakeSandbox {
  spec: SandboxSpec;
  started: number;
  stopped: number;
  execCalls: { command: string; opts: ExecOptions }[];
  exec: (command: string, opts: ExecOptions) => Promise<ExecResult>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

function fakeFactory(created: FakeSandbox[]): (spec: SandboxSpec) => DockerSandbox {
  return (spec) => {
    const fake: FakeSandbox = {
      spec,
      started: 0,
      stopped: 0,
      execCalls: [],
      start: () => {
        fake.started++;
        return Promise.resolve();
      },
      stop: () => {
        fake.stopped++;
        return Promise.resolve();
      },
      exec: (command, opts) => {
        fake.execCalls.push({ command, opts });
        opts.onSpawn?.({ pid: 777, pgid: 777 });
        opts.onExit?.({ pid: 777, pgid: 777 });
        return Promise.resolve({
          exitCode: 0,
          timedOut: false,
          output: 'container-out',
          durationMs: 3,
          cwd: opts.cwd,
          pgid: 777,
        });
      },
    };
    created.push(fake);
    return fake as unknown as DockerSandbox;
  };
}

const dockerConfig = () => ({ ...defaultConfig({}).docker, network: 'bridge' as const });

describe('ContainerRuntime', () => {
  it('forces --network=none when the daemon network knob is off', async () => {
    const created: FakeSandbox[] = [];
    const runtime = new ContainerRuntime({
      worktree: '/work/tree',
      tmpDir: '/work/tmp',
      gitDir: '/work/.git',
      docker: dockerConfig(),
      allowNetwork: false,
      probe: () => Promise.resolve(true),
      sandboxFactory: fakeFactory(created),
    });
    await runtime.run({ command: 'echo hi' });
    expect(created).toHaveLength(1);
    expect(created[0]?.spec.docker.network).toBe('none');
  });

  it('keeps the configured network when the knob is on', async () => {
    const created: FakeSandbox[] = [];
    const runtime = new ContainerRuntime({
      worktree: '/work/tree',
      tmpDir: '/work/tmp',
      gitDir: '/work/.git',
      docker: dockerConfig(),
      allowNetwork: true,
      probe: () => Promise.resolve(true),
      sandboxFactory: fakeFactory(created),
    });
    await runtime.run({ command: 'echo hi' });
    expect(created[0]?.spec.docker.network).toBe('bridge');
  });

  it('maps argv runs to a quoted shell command and forwards run options', async () => {
    const created: FakeSandbox[] = [];
    const runtime = new ContainerRuntime({
      worktree: '/work/tree',
      tmpDir: '/work/tmp',
      gitDir: '/work/.git',
      docker: dockerConfig(),
      allowNetwork: false,
      probe: () => Promise.resolve(true),
      sandboxFactory: fakeFactory(created),
    });
    const spawns: number[] = [];
    const result = await runtime.run({
      command: 'echo',
      args: ['a b', "it's"],
      cwd: '/work/tree/sub',
      env: { FOO: 'bar' },
      timeoutMs: 999,
      stdin: 'data',
      onSpawn: (info) => spawns.push(info.pgid),
    });
    expect(result.stdout).toBe('container-out');
    expect(result.pgid).toBe(777);
    expect(spawns).toEqual([777]);
    const call = created[0]?.execCalls[0];
    expect(call?.command).toContain('echo');
    expect(call?.command).toContain("'a b'");
    expect(call?.opts.cwd).toBe('/work/tree/sub');
    expect(call?.opts.env).toEqual({ FOO: 'bar' });
    expect(call?.opts.timeoutMs).toBe(999);
    expect(call?.opts.stdin).toBe('data');
  });

  it('caches the availability probe and reports unavailable honestly', async () => {
    let probes = 0;
    const runtime = new ContainerRuntime({
      worktree: '/work/tree',
      tmpDir: '/work/tmp',
      docker: dockerConfig(),
      allowNetwork: false,
      probe: () => {
        probes++;
        return Promise.resolve(false);
      },
      sandboxFactory: fakeFactory([]),
    });
    expect(await runtime.isAvailable()).toBe(false);
    expect(await runtime.isAvailable()).toBe(false);
    expect(probes).toBe(1);
  });

  it('cleanup stops the container; a later run starts a fresh one', async () => {
    const created: FakeSandbox[] = [];
    const runtime = new ContainerRuntime({
      worktree: '/work/tree',
      tmpDir: '/work/tmp',
      gitDir: '/work/.git',
      docker: dockerConfig(),
      allowNetwork: false,
      probe: () => Promise.resolve(true),
      sandboxFactory: fakeFactory(created),
    });
    await runtime.run({ command: 'true' });
    await runtime.cleanup();
    expect(created[0]?.stopped).toBe(1);
    await runtime.run({ command: 'true' });
    expect(created).toHaveLength(2);
    expect(created[1]?.started).toBe(1);
  });
});

describe('resolveGitCommonDir', () => {
  it('resolves the main .git dir for a linked worktree', async () => {
    const repo = await tempDir();
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'T']);
    await writeFile(join(repo, 'a.txt'), 'x\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init']);
    const linked = join(repo, 'linked');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', linked]);
    const common = await resolveGitCommonDir(linked);
    expect(common).toBe(join(repo, '.git'));
  });

  it('returns undefined outside a git repo', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'sub'), { recursive: true });
    expect(await resolveGitCommonDir(join(dir, 'sub'))).toBeUndefined();
  });
});
