import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pidAlive } from '../../../src/core/lock.js';
import { SandboxRuntimeUnavailableError, SandboxSession } from '../../../src/sandbox/session.js';
import type { ISandboxRuntime, SandboxRunResult } from '../../../src/sandbox/runtime/types.js';
import { PathJailViolationError } from '../../../src/security/path-jail.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(50);
  }
  return !pidAlive(pid);
}

const unavailableRuntime: ISandboxRuntime = {
  kind: 'container',
  isAvailable: async () => {
    await Promise.resolve();
    return false;
  },
  run: async (): Promise<SandboxRunResult> => {
    await Promise.resolve();
    throw new Error('unavailable runtime must never run');
  },
  cleanup: async () => {
    // no-op
  },
};

describe('Step 8.6: SandboxSession and Execution Loop Wiring', () => {
  let tempRoot: string;

  beforeEach(async () => {
    const raw = await mkdtemp(join(tmpdir(), 'omnexx-session-test-'));
    tempRoot = realpathSync.native(raw);
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('initializes session and asserts paths within root', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    expect(session.jailRoot).toBe(tempRoot);

    const valid = session.assertPath('src/file.ts');
    expect(valid).toBe(join(tempRoot, 'src/file.ts'));

    expect(() => session.assertPath('../../etc/passwd')).toThrow(PathJailViolationError);
    await session.cleanup();
  });

  it('delegates execute to active ISandboxRuntime when available', async () => {
    let runtimeCalledWith: unknown = null;
    const mockRuntime: ISandboxRuntime = {
      kind: 'vm',
      isAvailable: async () => {
        await Promise.resolve();
        return true;
      },
      run: async (opts): Promise<SandboxRunResult> => {
        await Promise.resolve();
        runtimeCalledWith = opts;
        return {
          exitCode: 0,
          stdout: 'output from vm',
          stderr: '',
          timedOut: false,
          durationMs: 15,
        };
      },
      cleanup: async () => {
        // no-op
      },
    };

    const session = await SandboxSession.create({
      workspaceRoot: tempRoot,
      runtime: mockRuntime,
    });

    const res = await session.execute({
      command: 'pytest',
      args: ['-v'],
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('output from vm');
    expect(res.executionPath).toBe('runtime');
    expect(runtimeCalledWith).toMatchObject({
      command: 'pytest',
      args: ['-v'],
      cwd: tempRoot,
    });

    await session.cleanup();
  });

  it('fails closed when the configured runtime is unavailable (no silent host run)', async () => {
    const session = await SandboxSession.create({
      workspaceRoot: tempRoot,
      runtime: unavailableRuntime,
    });

    // The command would leave a marker if it ever ran on the host.
    await expect(
      session.execute({ command: 'touch host-ran-marker', timeoutMs: 5_000 }),
    ).rejects.toBeInstanceOf(SandboxRuntimeUnavailableError);
    expect(existsSync(join(tempRoot, 'host-ran-marker'))).toBe(false);

    await session.cleanup();
  });

  it('runs on the host behind allowHostFallback and names the path', async () => {
    const session = await SandboxSession.create({
      workspaceRoot: tempRoot,
      runtime: unavailableRuntime,
      allowHostFallback: true,
    });

    const res = await session.execute({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("on-host")'],
      timeoutMs: 5_000,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('on-host');
    expect(res.executionPath).toBe('host');

    await session.cleanup();
  });

  it('execute timeout reports 124/timedOut and the process is gone', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    const pidFile = join(tempRoot, 'child.pid');
    const started = Date.now();
    const res = await session.execute({
      // Shell string (also exercises the /bin/sh -c fallback wrap): record
      // the pid, then sleep far past the timeout.
      command: `echo $$ > '${pidFile}'; sleep 60`,
      timeoutMs: 250,
    });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(res.executionPath).toBe('host');
    expect(res.durationMs).toBeGreaterThanOrEqual(250);
    expect(res.durationMs).toBeLessThan(10_000);
    expect(Date.now() - started).toBeLessThan(10_000);

    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(pid).toBeGreaterThan(0);
    expect(await waitForDead(pid)).toBe(true);

    await session.cleanup();
  });

  it('execute maps a signal death to 128+signo, never to success', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    const res = await session.execute({
      command: process.execPath,
      args: ['-e', "process.kill(process.pid, 'SIGTERM')"],
      timeoutMs: 5_000,
    });
    expect(res.exitCode).toBe(143); // 128 + 15 (SIGTERM)
    expect(res.timedOut).toBe(false);

    await session.cleanup();
  });

  it('execute runs a multi-word shell string with no args', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    const res = await session.execute({
      command: 'echo alpha && echo beta',
      timeoutMs: 5_000,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('alpha');
    expect(res.stdout).toContain('beta');

    await session.cleanup();
  });

  it('execute scrubs secret env vars by default', async () => {
    process.env.OMNEXX_SESSION_TEST_SECRET = 'do-not-leak';
    try {
      const session = await SandboxSession.create({ workspaceRoot: tempRoot });
      const res = await session.execute({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(process.env.OMNEXX_SESSION_TEST_SECRET ?? "absent")'],
        timeoutMs: 5_000,
      });
      expect(res.stdout).toContain('absent');
      expect(res.stdout).not.toContain('do-not-leak');
      await session.cleanup();
    } finally {
      delete process.env.OMNEXX_SESSION_TEST_SECRET;
    }
  });

  it('spawns interactive PTY bridge bound to the session root', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    const pty = session.spawnPty({
      command: 'echo',
      args: ['sandbox-online'],
    });

    expect(pty).toBeDefined();
    const exitInfo = await pty.waitForExit(5000);
    expect(exitInfo.exitCode).toBe(0);

    await session.cleanup();
  });

  it('creates and cleans up isolated shadow workspace when useShadow is true', async () => {
    const session = await SandboxSession.create({
      workspaceRoot: tempRoot,
      useShadow: true,
    });

    expect(session.jailRoot).not.toBe(tempRoot);
    expect(session.jailRoot).toContain('omnexx-shadow-');

    await session.cleanup();
  });
});

describe('SandboxSession stdin / abort / spawn tracking (daemon wiring)', () => {
  let tempRoot: string;

  beforeEach(async () => {
    const raw = await mkdtemp(join(tmpdir(), 'omnexx-session-io-'));
    tempRoot = realpathSync.native(raw);
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('delivers stdin and closes it so stdin-reading commands terminate', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    try {
      const r = await session.execute({ command: 'cat', stdin: 'hello-stdin\n', timeoutMs: 5_000 });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('hello-stdin');
      expect(r.timedOut).toBe(false);
    } finally {
      await session.cleanup();
    }
  });

  it('abort kills the running command group and reports aborted', async () => {
    if (process.platform === 'win32') return;
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    try {
      const ac = new AbortController();
      let spawnedPid = 0;
      const p = session.execute({
        command: 'sleep 30',
        signal: ac.signal,
        timeoutMs: 60_000,
        onSpawn: (info) => {
          spawnedPid = info.pid;
        },
      });
      const deadline = Date.now() + 5_000;
      while (spawnedPid === 0 && Date.now() < deadline) await sleep(10);
      expect(spawnedPid).toBeGreaterThan(0);
      ac.abort();
      const r = await p;
      expect(r.aborted).toBe(true);
      expect(r.timedOut).toBe(false);
      expect(r.exitCode).toBe(124);
      expect(await waitForDead(spawnedPid)).toBe(true);
    } finally {
      await session.cleanup();
    }
  });

  it('reports onSpawn/onExit and pgid for host execution', async () => {
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    try {
      const events: string[] = [];
      const r = await session.execute({
        command: 'echo tracked',
        timeoutMs: 5_000,
        onSpawn: (info) => events.push(`spawn:${info.pid}:${info.pgid}`),
        onExit: (info) => events.push(`exit:${info.pid}:${info.pgid}`),
      });
      expect(r.exitCode).toBe(0);
      expect(r.pgid).toBeGreaterThan(0);
      expect(events).toEqual([`spawn:${r.pgid}:${r.pgid}`, `exit:${r.pgid}:${r.pgid}`]);
    } finally {
      await session.cleanup();
    }
  });

  it('cleanup disposes an in-flight command', async () => {
    if (process.platform === 'win32') return;
    const session = await SandboxSession.create({ workspaceRoot: tempRoot });
    let spawnedPid = 0;
    const p = session.execute({
      command: 'sleep 30',
      timeoutMs: 60_000,
      onSpawn: (info) => {
        spawnedPid = info.pid;
      },
    });
    const deadline = Date.now() + 5_000;
    while (spawnedPid === 0 && Date.now() < deadline) await sleep(10);
    expect(spawnedPid).toBeGreaterThan(0);
    await session.cleanup();
    const r = await p;
    expect(r.exitCode).not.toBe(0);
    expect(await waitForDead(spawnedPid)).toBe(true);
  });
});
