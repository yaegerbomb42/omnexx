import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pidAlive } from '../../../src/core/lock.js';
import {
  bindRun,
  readChildren,
  unbindRun,
  type ChildEntry,
} from '../../../src/core/process-registry.js';
import type { OmnexxPaths } from '../../../src/core/paths.js';
import {
  PtyBridge,
  spawnPty,
  type PtyBackend,
  type PtyExitInfo,
  type PtyRegistry,
} from '../../../src/sandbox/pty-bridge.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForAllDead(pids: readonly number[], timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !pidAlive(pid))) return true;
    await sleep(50);
  }
  return pids.every((pid) => !pidAlive(pid));
}

/** A deterministic spy backend so resize/write/event/registration semantics are testable. */
class FakeBackend implements PtyBackend {
  pid = 4242;
  exitCode: number | null = null;
  readonly written: string[] = [];
  readonly resizes: { cols: number; rows: number }[] = [];
  private readonly dataCbs = new Set<(chunk: string) => void>();
  private readonly exitCbs = new Set<(info: PtyExitInfo) => void>();

  write(data: string): void {
    this.written.push(data);
  }

  endInput(): void {
    this.written.push('\x04');
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  onData(cb: (chunk: string) => void): () => void {
    this.dataCbs.add(cb);
    return () => {
      this.dataCbs.delete(cb);
    };
  }

  onExit(cb: (info: PtyExitInfo) => void): () => void {
    this.exitCbs.add(cb);
    return () => {
      this.exitCbs.delete(cb);
    };
  }

  kill(): void {
    // Emulating a coerced teardown so dispose() resolves promptly in tests.
    this.emitExit({ exitCode: null, signal: 'SIGTERM' });
  }

  emitData(chunk: string): void {
    for (const cb of this.dataCbs) cb(chunk);
  }

  emitExit(info: PtyExitInfo): void {
    this.exitCode = info.exitCode;
    for (const cb of this.exitCbs) cb(info);
  }
}

const runNode = (script: string) => ({
  command: process.execPath,
  args: ['-e', script],
});

describe('PtyBridge spawn and exit codes', () => {
  it('spawns a process and reports its pid and clean exit code', async () => {
    const bridge = spawnPty(runNode('process.exit(0)'));
    expect(bridge.pid).toBeGreaterThan(0);
    const info = await bridge.waitForExit(5_000);
    expect(info.exitCode).toBe(0);
    expect(bridge.exited).toBe(true);
    expect(bridge.exitCode).toBe(0);
  });

  it('propagates a non-zero exit code', async () => {
    const bridge = spawnPty(runNode('process.exit(7)'));
    await expect(bridge.waitForExit(5_000)).resolves.toMatchObject({ exitCode: 7 });
  });
});

describe('PtyBridge streaming', () => {
  it('forwards stdout as data chunks', async () => {
    const chunks: string[] = [];
    const bridge = spawnPty(runNode('process.stdout.write("ping")'));
    bridge.onData((chunk) => chunks.push(chunk));
    await bridge.waitForExit(5_000);
    expect(chunks.join('')).toContain('ping');
  });

  it('merges stderr into the data stream (ANSI propagation)', async () => {
    const chunks: string[] = [];
    const bridge = spawnPty(runNode('process.stderr.write("\\u001b[31merr\\u001b[0m")'));
    bridge.onData((chunk) => chunks.push(chunk));
    await bridge.waitForExit(5_000);
    expect(chunks.join('')).toContain('err');
  });
});

describe('PtyBridge backend surface (spy backend)', () => {
  let backend: FakeBackend;
  let entries: ChildEntry[];
  let unregistered: number[];
  let registry: PtyRegistry;

  beforeEach(() => {
    backend = new FakeBackend();
    entries = [];
    unregistered = [];
    registry = {
      register: (entry) => entries.push(entry),
      unregister: (pid) => unregistered.push(pid),
    };
  });

  it('registers on start and unregisters on dispose', async () => {
    const bridge = new PtyBridge({
      command: 'fake',
      kind: 'shell',
      backend: () => backend,
      registry,
    }).start();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.pid).toBe(4242);
    expect(entries[0]?.kind).toBe('shell');
    expect(entries[0]?.command).toBe('fake');
    expect(bridge.pid).toBe(4242);
    await bridge.dispose();
    expect(unregistered).toEqual([4242]);
  });

  it('start is idempotent and does not double-register', () => {
    const bridge = new PtyBridge({
      command: 'fake',
      backend: () => backend,
      registry,
    });
    bridge.start();
    bridge.start();
    expect(entries).toHaveLength(1);
  });

  it('forwards writes and resizes to the backend', () => {
    const bridge = new PtyBridge({ command: 'fake', backend: () => backend, registry }).start();
    bridge.write('hello');
    bridge.resize(100, 40);
    expect(backend.written).toEqual(['hello']);
    expect(backend.resizes).toEqual([{ cols: 100, rows: 40 }]);
  });

  it('delivers data and exit events, and unsubscribe stops delivery', () => {
    const bridge = new PtyBridge({ command: 'fake', backend: () => backend, registry }).start();
    const seen: string[] = [];
    const off = bridge.onData((chunk) => seen.push(chunk));
    backend.emitData('a');
    backend.emitData('b');
    off();
    backend.emitData('c');
    expect(seen).toEqual(['a', 'b']);

    const exited: PtyExitInfo[] = [];
    bridge.onExit((info) => exited.push(info));
    backend.emitExit({ exitCode: 3, signal: null });
    expect(bridge.exitCode).toBe(3);
    expect(exited[0]).toEqual({ exitCode: 3, signal: null });
  });
});

describe('PtyBridge dispose (real process group)', () => {
  // The detached spawn makes the child a group leader; killing the group must
  // also take down grandchildren (background jobs) of the child.
  it('terminates the whole process group on dispose', async () => {
    if (process.platform === 'win32') return; // process groups behave differently here
    const chunks: string[] = [];
    const bridge = spawnPty({
      command: '/bin/sh',
      args: ['-c', 'sleep 60 & echo $!; wait'],
    });
    bridge.onData((chunk) => chunks.push(chunk));

    let grandchild = 0;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && grandchild === 0) {
      const match = /(\d+)/.exec(chunks.join(''));
      if (match !== null) {
        const parsed = Number(match[1]);
        if (parsed > 0) grandchild = parsed;
      }
      await sleep(40);
    }
    expect(grandchild).toBeGreaterThan(0);

    const childPid = bridge.pid;
    await bridge.dispose();
    expect(await waitForAllDead([childPid, grandchild])).toBe(true);
  });
});

describe('PtyBridge registration with the process registry', () => {
  let home: string;
  let paths: OmnexxPaths;
  const runId = 'pty-test-run';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'omnexx-pty-reg-'));
    paths = { home, configHome: join(home, 'config') };
    bindRun(paths, runId);
  });

  afterEach(() => {
    unbindRun();
  });

  it('registers a spawned child and removes it on natural exit', async () => {
    const bridge = spawnPty({
      ...runNode('setTimeout(() => process.exit(0), 200)'),
      kind: 'shell',
    });
    const pid = bridge.pid;
    expect(pid).toBeGreaterThan(0);
    const whileRunning = readChildren(paths, runId);
    expect(whileRunning.some((entry) => entry.pid === pid && entry.kind === 'shell')).toBe(true);

    await bridge.waitForExit(5_000);
    // The exit itself unregisters: no dispose needed for the entry to vanish.
    const afterExit = readChildren(paths, runId);
    expect(afterExit.some((entry) => entry.pid === pid)).toBe(false);
  });

  it('unregisters a naturally-exited child at once (a dead pid must never be signaled)', async () => {
    const bridge = spawnPty({ ...runNode('process.exit(0)'), kind: 'shell' });
    await bridge.waitForExit(5_000);
    // The pid may already be recycled; the registry must not keep it.
    const entries = readChildren(paths, runId);
    expect(entries.some((entry) => entry.pid === bridge.pid)).toBe(false);
    await bridge.dispose();
  });

  it('registers a spawned child while it runs and removes it on dispose', async () => {
    const bridge = spawnPty({ ...runNode('setInterval(() => {}, 1000)'), kind: 'shell' });
    const entries = readChildren(paths, runId);
    expect(entries.some((entry) => entry.pid === bridge.pid && entry.kind === 'shell')).toBe(true);

    await bridge.dispose();
    const afterDispose = readChildren(paths, runId);
    expect(afterDispose.some((entry) => entry.pid === bridge.pid)).toBe(false);
  });
});

describe('PtyBridge timeout kills (honest results)', () => {
  it('waitForExit timeout kills the process and reports 124/timedOut', async () => {
    const bridge = spawnPty(runNode('setTimeout(() => {}, 60_000)'));
    const pid = bridge.pid;
    expect(pid).toBeGreaterThan(0);
    const started = Date.now();
    const info = await bridge.waitForExit(150);
    expect(info.timedOut).toBe(true);
    expect(info.exitCode).toBe(124);
    expect(bridge.exited).toBe(true);
    // The process is actually dead, not merely reported dead.
    expect(await waitForAllDead([pid])).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    await bridge.dispose();
  });

  it('a TERM-ignoring process is SIGKILLed after the grace', async () => {
    const chunks: string[] = [];
    const bridge = spawnPty(
      runNode(
        "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setTimeout(() => {}, 60_000)",
      ),
    );
    bridge.onData((chunk) => chunks.push(chunk));
    const pid = bridge.pid;
    // Wait until the SIGTERM handler is actually installed, so the TERM
    // below is genuinely ignored rather than racing node startup.
    const deadline = Date.now() + 5_000;
    while (!chunks.join('').includes('ready') && Date.now() < deadline) {
      await sleep(20);
    }
    expect(chunks.join('')).toContain('ready');
    const info = await bridge.waitForExit(150);
    expect(info.timedOut).toBe(true);
    expect(info.exitCode).toBe(124);
    expect(info.signal).toBe('SIGKILL');
    expect(await waitForAllDead([pid])).toBe(true);
    await bridge.dispose();
  });

  it('reports a signal death honestly (null code + signal, not timed out)', async () => {
    const bridge = spawnPty(runNode("process.kill(process.pid, 'SIGTERM')"));
    const info = await bridge.waitForExit(5_000);
    expect(info.exitCode).toBeNull();
    expect(info.signal).toBe('SIGTERM');
    expect(info.timedOut).toBeUndefined();
    await bridge.dispose();
  });

  it('a natural exit before the deadline is not marked timed out', async () => {
    const bridge = spawnPty(runNode('process.exit(3)'));
    const info = await bridge.waitForExit(5_000);
    expect(info).toEqual({ exitCode: 3, signal: null });
    await bridge.dispose();
  });
});

describe('PtyBridge dispose semantics', () => {
  it('start/write/resize after dispose throw instead of resurrecting a backend', async () => {
    const bridge = spawnPty(runNode('setTimeout(() => {}, 60_000)'));
    await bridge.dispose();
    expect(() => bridge.start()).toThrow('disposed');
    expect(() => bridge.write('x')).toThrow('disposed');
    expect(() => bridge.resize(80, 24)).toThrow('disposed');
    // dispose is idempotent and every call awaits the same teardown.
    await expect(bridge.dispose()).resolves.toBeUndefined();
  });

  it('write after natural exit is a no-op, not a crash (EPIPE guard)', async () => {
    const bridge = spawnPty(runNode('process.exit(0)'));
    await bridge.waitForExit(5_000);
    expect(() => bridge.write('too late')).not.toThrow();
    expect(() => bridge.resize(100, 40)).not.toThrow();
    await bridge.dispose();
  });

  it('a large write racing the child exit does not crash the host (EPIPE)', async () => {
    // The child exits immediately; the write lands on a closing stdin pipe.
    // Without permanent error listeners this raises an uncaught EPIPE.
    const bridge = spawnPty(runNode('process.exit(0)'));
    bridge.write('x'.repeat(1_000_000));
    const info = await bridge.waitForExit(5_000);
    expect(info.exitCode).toBe(0);
    await sleep(50);
    await bridge.dispose();
  });
});

describe('PtyBridge shell strings and environment', () => {
  it('runs a multi-word shell string with no args (no ENOENT landmine)', async () => {
    const chunks: string[] = [];
    const bridge = spawnPty({ command: 'echo hello-from-shell && echo second-line' });
    bridge.onData((chunk) => chunks.push(chunk));
    const info = await bridge.waitForExit(5_000);
    expect(info.exitCode).toBe(0);
    expect(chunks.join('')).toContain('hello-from-shell');
    expect(chunks.join('')).toContain('second-line');
    await bridge.dispose();
  });

  it('scrubs secret-looking env vars by default and passes them only on opt-in', async () => {
    process.env.OMNEXX_TEST_API_KEY = 'should-not-leak';
    process.env.OMNEXX_TEST_PLAIN = 'also-not-allowlisted';
    try {
      const printEnv = runNode(
        'process.stdout.write(JSON.stringify({ key: process.env.OMNEXX_TEST_API_KEY ?? null, plain: process.env.OMNEXX_TEST_PLAIN ?? null, explicit: process.env.EXPLICIT_VAR ?? null, path: typeof process.env.PATH }))',
      );
      const scrubbedChunks: string[] = [];
      const scrubbed = spawnPty({ ...printEnv, env: { EXPLICIT_VAR: 'yes' } });
      scrubbed.onData((chunk) => scrubbedChunks.push(chunk));
      await scrubbed.waitForExit(5_000);
      const scrubbedEnv = JSON.parse(scrubbedChunks.join('')) as Record<string, unknown>;
      expect(scrubbedEnv.key).toBeNull();
      expect(scrubbedEnv.plain).toBeNull();
      expect(scrubbedEnv.explicit).toBe('yes');
      expect(scrubbedEnv.path).toBe('string');
      await scrubbed.dispose();

      const passthroughChunks: string[] = [];
      const passthrough = spawnPty({ ...printEnv, envPassthrough: true });
      passthrough.onData((chunk) => passthroughChunks.push(chunk));
      await passthrough.waitForExit(5_000);
      const passthroughEnv = JSON.parse(passthroughChunks.join('')) as Record<string, unknown>;
      expect(passthroughEnv.key).toBe('should-not-leak');
      expect(passthroughEnv.plain).toBe('also-not-allowlisted');
      await passthrough.dispose();
    } finally {
      delete process.env.OMNEXX_TEST_API_KEY;
      delete process.env.OMNEXX_TEST_PLAIN;
    }
  });
});

describe('PtyBridge stdin EOF and spawn tracking', () => {
  it('endInput delivers EOF so cat terminates with its input', async () => {
    const bridge = spawnPty({ command: 'cat' });
    let out = '';
    bridge.onData((chunk) => {
      out += chunk;
    });
    bridge.write('eof-check\n');
    bridge.endInput();
    const r = await bridge.waitForExit(5_000);
    expect(r.exitCode).toBe(0);
    expect(out).toContain('eof-check');
    await bridge.dispose();
  });

  it('onSpawn fires with the backend pid at start', async () => {
    const spawns: { pid: number; pgid: number }[] = [];
    const bridge = new PtyBridge({
      command: 'true',
      onSpawn: (info) => spawns.push(info),
    });
    bridge.start();
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.pid).toBeGreaterThan(0);
    expect(spawns[0]?.pgid).toBe(spawns[0]?.pid);
    await bridge.waitForExit(5_000);
    await bridge.dispose();
  });
});
