/**
 * Daemon process-control hardening (daemon-v2 Mission 1):
 *  - stop() aborts the in-flight turn's breaker before releasing the lock;
 *  - a watchdog stall aborts first and destroys the worktree only after the
 *    turn settles (bounded escalation for signal-blind turns), exactly one
 *    tombstone;
 *  - task contexts are disposed before worktree destruction;
 *  - per-task run binding registers children so task end / boot reaps them;
 *  - shutdown leaves no live shell children.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskExecutor, TurnResult } from '../../src/autonomous/daemon.js';
import { runShell } from '../../src/core/exec.js';
import { pidAlive } from '../../src/core/lock.js';
import {
  bindRun,
  registerChild,
  unbindRun,
} from '../../src/core/process-registry.js';
import { RunStore } from '../../src/core/run-store.js';
import { acquireLock } from '../../src/core/lock.js';
import { createDaemonHarness, type DaemonHarness } from './daemon-harness.js';
import { FakeClock } from './fake-clock.js';
import { createSyntheticRepo, type SyntheticRepo } from './fixtures/synthetic-repo/index.js';

const POLL_MS = 25;

async function waitFor(
  label: string,
  check: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForDead(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !pidAlive(pid);
}

const turnResult = (done = false): TurnResult => ({
  done,
  isReadOnly: true,
  mutatedFiles: [],
  toolCalls: [],
});

let repo: SyntheticRepo | undefined;
let harness: DaemonHarness | undefined;

afterEach(async () => {
  await harness?.daemon.stop().catch(() => undefined);
  harness = undefined;
  await repo?.cleanup();
  repo = undefined;
  vi.restoreAllMocks();
});

async function makeHarness(
  executor: TaskExecutor,
  opts: { stallSettleMs?: number } = {},
): Promise<DaemonHarness> {
  repo = await createSyntheticRepo();
  const clock = new FakeClock(Date.now());
  harness = createDaemonHarness({
    repoRoot: repo.root,
    clock,
    scenarios: ['fix-adder'],
    executorOverride: executor,
    watchdogStallMs: 30_000,
    watchdogIntervalMs: 10,
    ...(opts.stallSettleMs !== undefined ? { stallSettleMs: opts.stallSettleMs } : {}),
    shutdownGraceMs: 2_000,
  });
  return harness;
}

/** Executor that blocks until its turn signal aborts, then returns. */
function abortAwareExecutor(state: {
  entered: boolean;
  sawAbort: boolean;
  order: string[];
  fingerprint?: string;
}): TaskExecutor {
  return {
    async executeTurn(task, _plan, _turn, signal): Promise<TurnResult> {
      state.entered = true;
      state.fingerprint = task.fingerprint;
      while (!signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      state.sawAbort = true;
      state.order.push('turn-settled');
      return turnResult(false);
    },
    disposeTaskContext: () => {
      state.order.push('dispose');
    },
  };
}

describe('daemon stop aborts the in-flight turn', () => {
  it('stop() aborts the breaker, the turn settles, then the lock is released', async () => {
    const state = { entered: false, sawAbort: false, order: [] as string[] };
    const h = await makeHarness(abortAwareExecutor(state));
    await h.daemon.boot();
    const running = h.daemon.start();
    await waitFor('turn to start', () => state.entered);
    await h.daemon.stop();
    await running;
    expect(state.sawAbort).toBe(true);
    expect(h.daemon.isRunning).toBe(false);
    expect(existsSync(join(repo!.root, '.omnexx', 'daemon.lock'))).toBe(false);
  });
});

describe('watchdog stall ordering', () => {
  it('destroys the worktree only after the stalled turn settles; one tombstone', async () => {
    const state = { entered: false, sawAbort: false, order: [] as string[], fingerprint: '' };
    const h = await makeHarness(abortAwareExecutor(state));
    // WorktreeManager.create() also calls destroy() (stale-tree cleanup)
    // before the turn starts; only post-entry destroys count here.
    const realDestroy = h.worktrees!.destroy.bind(h.worktrees!);
    const destroySpy = vi
      .spyOn(h.worktrees!, 'destroy')
      .mockImplementation(async (taskId: string) => {
        if (state.entered) state.order.push('destroy');
        await realDestroy(taskId);
      });
    await h.daemon.boot();
    const running = h.daemon.start();
    await waitFor('turn to start', () => state.entered);
    // Freeze progress: jump the fake clock past the stall window. The real
    // watchdog interval ticks and sees the stall.
    h.clock.advance(31_000);
    await waitFor('worktree destroy', () => state.order.includes('destroy'));
    expect(state.sawAbort).toBe(true);
    const settledIdx = state.order.indexOf('turn-settled');
    const disposeIdx = state.order.indexOf('dispose');
    const destroyIdx = state.order.indexOf('destroy');
    expect(settledIdx).toBeGreaterThanOrEqual(0);
    expect(settledIdx).toBeLessThan(destroyIdx);
    expect(disposeIdx).toBeGreaterThanOrEqual(0);
    expect(disposeIdx).toBeLessThan(destroyIdx);
    expect(h.store.getTombstone(state.fingerprint ?? '')?.strikeCount).toBe(1);
    await h.daemon.stop();
    await running;
    expect(state.order.filter((o) => o === 'destroy')).toHaveLength(1);
    expect(destroySpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    await h.store.open();
    expect(h.store.getTombstone(state.fingerprint ?? '')?.strikeCount).toBe(1);
  });

  it('escalates against a signal-blind turn after the settle bound, still one tombstone', async () => {
    let release: (() => void) | undefined;
    let entered = false;
    let fingerprint = '';
    const order: string[] = [];
    const executor: TaskExecutor = {
      async executeTurn(task): Promise<TurnResult> {
        entered = true;
        fingerprint = task.fingerprint;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push('turn-settled');
        return turnResult(false);
      },
    };
    const h = await makeHarness(executor, { stallSettleMs: 150 });
    const realDestroy = h.worktrees!.destroy.bind(h.worktrees!);
    vi.spyOn(h.worktrees!, 'destroy').mockImplementation(async (taskId: string) => {
      if (entered) order.push('destroy');
      await realDestroy(taskId);
    });
    await h.daemon.boot();
    const running = h.daemon.start();
    await waitFor('turn to start', () => entered);
    h.clock.advance(31_000);
    // Escalation: quarantine + destroy happen while the turn is still wedged.
    await waitFor('escalated destroy', () => order.includes('destroy'));
    expect(order).not.toContain('turn-settled');
    expect(h.store.getTombstone(fingerprint)?.strikeCount).toBe(1);
    release?.();
    await waitFor('turn settle', () => order.includes('turn-settled'));
    await h.daemon.stop();
    await running;
    // The late settle must not double-tombstone or re-destroy.
    await h.store.open();
    expect(h.store.getTombstone(fingerprint)?.strikeCount).toBe(1);
    expect(order.filter((o) => o === 'destroy')).toHaveLength(1);
  });
});

describe('per-task run binding and orphan reaping', () => {
  it('binds the task run (children.json) and kills registered children at task end', async () => {
    let sleepPid = 0;
    let childrenFileSeen = false;
    let fingerprint = '';
    const executor: TaskExecutor = {
      async executeTurn(task): Promise<TurnResult> {
        fingerprint = task.fingerprint;
        const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
        child.unref();
        sleepPid = child.pid ?? 0;
        registerChild({
          pid: sleepPid,
          pgid: sleepPid,
          kind: 'task',
          command: 'sleep 30',
        });
        childrenFileSeen = existsSync(
          join(harness!.registryHome, 'runs', `r_daemon-${task.taskId}`, 'children.json'),
        );
        throw new Error('executor boom');
      },
    };
    const h = await makeHarness(executor);
    await h.daemon.boot();
    await h.daemon.start({ maxCycles: 1 });
    expect(sleepPid).toBeGreaterThan(0);
    expect(childrenFileSeen).toBe(true);
    expect(await waitForDead(sleepPid)).toBe(true);
    // start() shut the daemon down and closed its store; re-open to assert.
    await h.store.open();
    expect(h.store.getTombstone(fingerprint)).not.toBeNull();
  });

  it('boot reaps orphaned children of a dead supervisor', async () => {
    const h = await makeHarness({
      executeTurn: () => Promise.resolve(turnResult(true)),
    });
    const paths = {
      home: h.registryHome,
      configHome: join(repo!.root, '.omnexx', 'registry-config'),
    };
    // Plant a dead supervisor's run: lock held by a dead pid + a live child.
    const store = new RunStore(paths, 'r_daemon-old');
    await store.init();
    const dead = spawn('true', [], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    await acquireLock(store.dir, {
      pid: dead.pid ?? 999_999,
      host: 'test',
      bootId: 'old-boot',
      now: Date.now() - 3_600_000,
      isAlive: pidAlive,
    });
    const orphan = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    orphan.unref();
    const orphanPid = orphan.pid ?? 0;
    expect(orphanPid).toBeGreaterThan(0);
    bindRun(paths, 'r_daemon-old');
    registerChild({ pid: orphanPid, pgid: orphanPid, kind: 'task', command: 'sleep 30' });
    unbindRun();
    expect(pidAlive(orphanPid)).toBe(true);
    await h.daemon.boot();
    expect(await waitForDead(orphanPid)).toBe(true);
    await h.daemon.stop();
  });
});

describe('shutdown leaves no live shell children', () => {
  it('stop() kills the task shell session and its foreground child', async () => {
    let shellPgid = 0;
    let sleepPid = 0;
    const executor: TaskExecutor = {
      async executeTurn(task, _plan, _turn, signal): Promise<TurnResult> {
        const cwd = task.worktreePath ?? repo!.root;
        const pidFile = join(cwd, 'sleep.pid');
        const running = runShell(`sleep 30 & echo $! > '${pidFile}'; wait`, {
          cwd,
          env: { ...process.env } as Record<string, string>,
          timeoutMs: 60_000,
          session: 'main',
          signal,
          onSpawn: (info) => {
            shellPgid = info.pgid;
          },
        });
        await waitFor('sleep pid file', () => existsSync(pidFile));
        sleepPid = Number(readFileSync(pidFile, 'utf8').trim());
        await running.catch(() => undefined);
        return turnResult(false);
      },
    };
    const h = await makeHarness(executor);
    await h.daemon.boot();
    const running = h.daemon.start();
    await waitFor('sleep started', () => sleepPid > 0);
    expect(pidAlive(sleepPid)).toBe(true);
    await h.daemon.stop();
    await running;
    expect(await waitForDead(sleepPid)).toBe(true);
    expect(await waitForDead(shellPgid)).toBe(true);
  });
});
