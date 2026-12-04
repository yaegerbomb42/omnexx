import { describe, expect, it } from 'vitest';
import {
  VmRuntime,
  VmUnavailableError,
  formatColimaExec,
  formatLimactlExec,
  type RunBinary,
  type VmProbe,
} from '../../../src/sandbox/runtime/vm-runtime.js';
import type { ISandboxRuntime, SandboxRunResult } from '../../../src/sandbox/runtime/types.js';

describe('Step 8.4: Apple Silicon / Colima MicroVM Runtime', () => {
  it('formats colima and limactl command argv properly', () => {
    const colimaArgv = formatColimaExec('ls', ['-la', '/workspace']);
    expect(colimaArgv).toEqual(['colima', 'ssh', '--', 'ls', '-la', '/workspace']);

    const limaArgv = formatLimactlExec('default', 'python3', ['-m', 'pytest']);
    expect(limaArgv).toEqual(['limactl', 'shell', 'default', '--', 'python3', '-m', 'pytest']);
  });

  it('runs command inside Colima VM when probe detects Colima available', async () => {
    let executedArgv: readonly string[] = [];

    const mockRunBinary: RunBinary = async (argv) => {
      await Promise.resolve();
      executedArgv = argv;
      return {
        exitCode: 0,
        stdout: 'total 0\n',
        stderr: '',
        timedOut: false,
        durationMs: 42,
      };
    };

    const mockProbe: VmProbe = async () => {
      await Promise.resolve();
      return {
        available: true,
        driver: 'colima',
        instance: 'default',
      };
    };

    const vm = new VmRuntime({
      runBinary: mockRunBinary,
      probe: mockProbe,
    });

    const isAvail = await vm.isAvailable();
    expect(isAvail).toBe(true);

    const res = await vm.run({ command: 'echo', args: ['hello'] });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('total 0\n');
    expect(executedArgv).toEqual(['colima', 'ssh', '--', 'echo', 'hello']);
  });

  it('delegates to fallback runtime when VM is unavailable', async () => {
    let fallbackCalled = false;
    const fallback: ISandboxRuntime = {
      kind: 'worktree',
      isAvailable: async () => {
        await Promise.resolve();
        return true;
      },
      run: async (): Promise<SandboxRunResult> => {
        await Promise.resolve();
        fallbackCalled = true;
        return {
          exitCode: 0,
          stdout: 'from-fallback',
          stderr: '',
          timedOut: false,
          durationMs: 10,
        };
      },
      cleanup: async () => {
        await Promise.resolve();
      },
    };

    const mockProbe: VmProbe = async () => {
      await Promise.resolve();
      return {
        available: false,
        instance: 'default',
        reason: 'colima daemon not running',
      };
    };

    const vm = new VmRuntime({
      probe: mockProbe,
      fallback,
    });

    const isAvail = await vm.isAvailable();
    expect(isAvail).toBe(false);

    const res = await vm.run({ command: 'test' });
    expect(fallbackCalled).toBe(true);
    expect(res.stdout).toBe('from-fallback');
  });

  it('throws VmUnavailableError when unavailable and no fallback runtime is configured', async () => {
    const mockProbe: VmProbe = async () => {
      await Promise.resolve();
      return {
        available: false,
        instance: 'default',
        reason: 'no VM daemon installed',
      };
    };

    const vm = new VmRuntime({
      probe: mockProbe,
    });

    await expect(vm.run({ command: 'test' })).rejects.toThrow(VmUnavailableError);
  });
});

describe('VmRuntime hardening (daemon-v2)', () => {
  const availableProbe =
    (counter: { calls: number }): VmProbe =>
    async () => {
      counter.calls++;
      await Promise.resolve();
      return { available: true, driver: 'colima', instance: 'default' };
    };

  it('caches the availability probe within the TTL', async () => {
    const counter = { calls: 0 };
    const vm = new VmRuntime({
      probe: availableProbe(counter),
      runBinary: async () => ({
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        durationMs: 1,
      }),
    });
    expect(await vm.isAvailable()).toBe(true);
    expect(await vm.isAvailable()).toBe(true);
    await vm.run({ command: 'true' });
    expect(counter.calls).toBe(1);
  });

  it('forwards timeout/cwd/env/stdin/signal to the binary runner', async () => {
    let seenOpts: Parameters<RunBinary>[1];
    const ac = new AbortController();
    const vm = new VmRuntime({
      probe: availableProbe({ calls: 0 }),
      runBinary: async (_argv, opts) => {
        seenOpts = opts;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
      },
    });
    await vm.run({
      command: 'cat',
      timeoutMs: 1234,
      cwd: '/work/tree',
      env: { FOO: 'bar' },
      stdin: 'input-data',
      signal: ac.signal,
    });
    expect(seenOpts?.timeoutMs).toBe(1234);
    expect(seenOpts?.cwd).toBe('/work/tree');
    expect(seenOpts?.env).toEqual({ FOO: 'bar' });
    expect(seenOpts?.stdin).toBe('input-data');
    expect(seenOpts?.signal).toBe(ac.signal);
  });

  it('honors the configured driver over probe detection', async () => {
    let executedArgv: readonly string[] = [];
    const vm = new VmRuntime({
      driver: 'lima',
      instance: 'omnexx-vm',
      probe: async () => ({ available: true, driver: 'colima', instance: 'default' }),
      runBinary: async (argv) => {
        executedArgv = argv;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
      },
    });
    await vm.run({ command: 'echo', args: ['hi'] });
    expect(executedArgv).toEqual(['limactl', 'shell', 'omnexx-vm', '--', 'echo', 'hi']);
  });

  it('defaultRunBinary enforces the timeout and kills the group', async () => {
    if (process.platform === 'win32') return;
    const { defaultRunBinary } = await import('../../../src/sandbox/runtime/vm-runtime.js');
    let spawnedPid = 0;
    const started = Date.now();
    const r = await defaultRunBinary(['sleep', '30'], {
      timeoutMs: 150,
      onSpawn: (info) => {
        spawnedPid = info.pid;
      },
    });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(spawnedPid).toBeGreaterThan(0);
    const { pidAlive } = await import('../../../src/core/lock.js');
    const deadline = Date.now() + 5_000;
    while (pidAlive(spawnedPid) && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 50));
    }
    expect(pidAlive(spawnedPid)).toBe(false);
  });

  it('defaultRunBinary delivers stdin and reports spawn/exit', async () => {
    const { defaultRunBinary } = await import('../../../src/sandbox/runtime/vm-runtime.js');
    const events: string[] = [];
    const r = await defaultRunBinary(['cat'], {
      stdin: 'vm-stdin\n',
      timeoutMs: 5_000,
      onSpawn: (info) => events.push(`spawn:${info.pgid}`),
      onExit: (info) => events.push(`exit:${info.pgid}`),
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('vm-stdin');
    expect(r.pgid).toBeGreaterThan(0);
    expect(events).toEqual([`spawn:${r.pgid}`, `exit:${r.pgid}`]);
  });
});
