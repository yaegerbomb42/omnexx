/**
 * Turn-boundary operator pause + watchdog progress (`src/autonomous/daemon.ts`
 * + `src/autonomous/pause-control.ts`):
 *
 * - A pause written mid-IMPLEMENT aborts the turn via the pause signal,
 *   checkpoints, and parks at PAUSED_BUDGET — no tombstone strike, worktree
 *   preserved, ack written. Resume requeues and the task completes.
 * - Pauses during PLAN and VERIFY land at their boundaries too.
 * - A hung planner (never resolves, ignores its signal) trips the watchdog
 *   stall path: quarantine, and the daemon advances to the next task
 *   instead of wedging forever behind an unconditional heartbeat.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AutonomousDaemon,
  type ArchitectPlanner,
  type TaskExecutor,
  type TurnResult,
} from '../../../src/autonomous/daemon.js';
import { createDaemonBudgetGate } from '../../../src/autonomous/budget-gate.js';
import { readDaemonControlAck } from '../../../src/autonomous/pause-control.js';
import { writeDaemonControl } from '../../../src/autonomous/state.js';
import { AutonomousStateStore, type QueuedTask } from '../../../src/autonomous/state-store.js';
import type { ShippingController } from '../../../src/autonomous/shipping.js';
import {
  fingerprintWorktreeDiff,
  VerificationPipeline,
} from '../../../src/autonomous/verification-pipeline.js';
import {
  DaemonBudgetGovernor,
  daemonContextPath,
  MemoryBudgetLedger,
  type FrozenContext,
} from '../../../src/core/budgetGovernor.js';
import { WorktreeManager } from '../../../src/autonomous/worktree-manager.js';
import { git } from '../../../src/git/git.js';
import { tempRepo } from '../../support/tmp.js';

const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };

const PLAN = {
  filesToTouch: ['a.txt'],
  verificationCommand: 'true',
  subSteps: ['change a.txt'],
  summary: 'change a.txt',
};

// A done turn that actually changes a.txt: the ship path quarantines an
// empty diff, so a read-only "done" can never ship.
const mutatingDone = async (task: QueuedTask): Promise<TurnResult> => {
  await writeFile(join(task.worktreePath as string, 'a.txt'), 'two\n', 'utf8');
  return { done: true, isReadOnly: false, mutatedFiles: ['a.txt'], toolCalls: [] };
};

const passVerifier = {
  // PASS with the real diff fingerprint: the daemon's verify→ship TOCTOU
  // check fails closed on a PASS without one.
  collectDiff: (worktree: string) => new VerificationPipeline().collectDiff(worktree),
  verify: async (_task: unknown, worktree: string) => {
    const diff = await new VerificationPipeline().collectDiff(worktree);
    return {
      outcome: 'PASS',
      diagnostics: [],
      stages: [],
      bloatNeedsHumanReview: false,
      netLoc: 0,
      repairRound: 0,
      failedTestIds: [],
      verifiedDiffFingerprint: fingerprintWorktreeDiff(diff),
      verifiedFiles: diff.files,
    };
  },
} as unknown as VerificationPipeline;

function mergedShipper(counter: { calls: number }): ShippingController {
  return {
    ship: () => {
      counter.calls++;
      return Promise.resolve({ outcome: 'merged', tier: 1, riskScore: 0, branch: 'daemon/fp' });
    },
  } as unknown as ShippingController;
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Rig {
  repo: string;
  head: string;
  store: AutonomousStateStore;
  daemon: AutonomousDaemon;
  task: QueuedTask;
  controlPath: string;
}

async function rig(
  parts: {
    planner?: ArchitectPlanner;
    executor: TaskExecutor;
    verifier?: VerificationPipeline;
    shipper?: ShippingController;
  },
  extra: Partial<ConstructorParameters<typeof AutonomousDaemon>[0]> = {},
  opts: { fileBackedStore?: boolean } = {},
): Promise<Rig> {
  const repo = await tempRepo();
  await writeFile(join(repo, 'a.txt'), 'one\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'init']);
  const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  const store = new AutonomousStateStore({
    repoRoot: repo,
    dbPath: opts.fileBackedStore ? join(repo, '.omnexx', 'autonomous.db') : ':memory:',
  });
  await store.open();
  const task = store.enqueueTask({
    fingerprint: 'fp-pause',
    sourceCollector: 'test-runner',
    priorityScore: 80,
    targetFiles: ['a.txt'],
    findingPayload: { test: 'a.txt' },
    baseCommitSha: head,
  });
  const governor = new DaemonBudgetGovernor({ ledger: new MemoryBudgetLedger(), priceCard: {} });
  const controlPath = join(repo, '.omnexx', 'daemon-control.json');
  const daemon = new AutonomousDaemon({
    repoRoot: repo,
    store,
    controlPath,
    planner: parts.planner ?? { plan: () => Promise.resolve(PLAN) },
    executor: parts.executor,
    worktrees: new WorktreeManager({ repoRoot: repo }),
    ...(parts.verifier ? { verifier: parts.verifier } : {}),
    ...(parts.shipper ? { shipper: parts.shipper } : {}),
    budget: createDaemonBudgetGate(governor, {
      hourTokens: 1_000_000,
      hourUsd: 3,
      dayTokens: 10_000_000,
      dayUsd: 25,
      unproductiveUsd: 2.5,
    }),
    budgetGovernor: governor,
    logger: silent,
    idleSleepBaseMs: 10,
    headPollMs: 10,
    ...extra,
  });
  return { repo, head, store, daemon, task, controlPath };
}

const taskStatus = (r: Rig): string | undefined =>
  r.store.listTasks().find((t) => t.taskId === r.task.taskId)?.status;

describe('turn-boundary operator pause', () => {
  it('pause mid-IMPLEMENT parks PAUSED_BUDGET with no strike; resume completes', async () => {
    let entered = false;
    let turns = 0;
    const executor: TaskExecutor = {
      executeTurn: (_task, _plan, _turn, signal) => {
        turns++;
        if (turns > 1) return mutatingDone(_task);
        entered = true;
        // Block until the pause signal aborts the turn.
        return new Promise<TurnResult>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
            { once: true },
          );
        });
      },
      freezeContext: () => ({ messages: [{ role: 'user', content: 'hi' }], stepCursor: 1 }),
    };
    const ship = { calls: 0 };
    const r = await rig({ executor, verifier: passVerifier, shipper: mergedShipper(ship) });

    const cycle = r.daemon.runCycle();
    await waitFor(() => entered);
    writeDaemonControl(r.controlPath, 'pause', r.task.taskId);
    await cycle;

    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-pause')).toBeNull();
    expect(ship.calls).toBe(0);
    // Ack confirms the park; frozen context carries the operator code.
    const ack = readDaemonControlAck(r.controlPath);
    expect(ack?.state).toBe('parked');
    expect(ack?.taskId).toBe(r.task.taskId);
    const frozen = JSON.parse(
      await readFile(daemonContextPath(r.repo, r.task.taskId), 'utf8'),
    ) as FrozenContext;
    expect(frozen.budgetCode).toBe('OPERATOR_PAUSE');
    expect(frozen.messages).toEqual([{ role: 'user', content: 'hi' }]);

    // A budget-gate-open cycle must NOT auto-resume an operator pause.
    writeDaemonControl(r.controlPath, 'pause', r.task.taskId);
    await r.daemon.runCycle();
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(turns).toBe(1);

    // Operator resume requeues; the task completes and ships.
    writeDaemonControl(r.controlPath, 'resume');
    await r.daemon.resume();
    await r.daemon.runCycle();
    expect(ship.calls).toBe(1);
    expect(taskStatus(r)).toBeUndefined(); // done: row consumed by LEARN
    expect(r.store.getTombstone('fp-pause')).toBeNull();
    r.store.close();
  });

  it('pause during PLAN parks at the boundary; resume completes', async () => {
    let entered = false;
    let plans = 0;
    const planner: ArchitectPlanner = {
      plan: (_task, signal) => {
        plans++;
        if (plans > 1) return Promise.resolve(PLAN);
        entered = true;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
            { once: true },
          );
        });
      },
    };
    const executor: TaskExecutor = { executeTurn: (task) => mutatingDone(task) };
    const ship = { calls: 0 };
    const r = await rig({
      planner,
      executor,
      verifier: passVerifier,
      shipper: mergedShipper(ship),
    });

    const cycle = r.daemon.runCycle();
    await waitFor(() => entered);
    writeDaemonControl(r.controlPath, 'pause', r.task.taskId);
    await cycle;

    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-pause')).toBeNull();
    expect(readDaemonControlAck(r.controlPath)?.state).toBe('parked');

    writeDaemonControl(r.controlPath, 'resume');
    await r.daemon.resume();
    await r.daemon.runCycle();
    expect(ship.calls).toBe(1);
    expect(taskStatus(r)).toBeUndefined();
    r.store.close();
  });

  it('pause during VERIFY parks before SHIP; resume ships', async () => {
    let entered = false;
    let release: (() => void) | undefined;
    let verifyCalls = 0;
    const pass = async (worktree: string) => {
      const diff = await new VerificationPipeline().collectDiff(worktree);
      return {
        outcome: 'PASS',
        diagnostics: [],
        stages: [],
        bloatNeedsHumanReview: false,
        netLoc: 0,
        repairRound: 0,
        failedTestIds: [],
        verifiedDiffFingerprint: fingerprintWorktreeDiff(diff),
        verifiedFiles: diff.files,
      };
    };
    const verifier = {
      collectDiff: (worktree: string) => new VerificationPipeline().collectDiff(worktree),
      verify: (_task: unknown, worktree: string) => {
        verifyCalls++;
        if (verifyCalls > 1) return pass(worktree);
        entered = true;
        return new Promise((resolve) => {
          release = () => resolve(pass(worktree));
        });
      },
    } as unknown as VerificationPipeline;
    const executor: TaskExecutor = { executeTurn: (task) => mutatingDone(task) };
    const ship = { calls: 0 };
    const r = await rig({ executor, verifier, shipper: mergedShipper(ship) });

    const cycle = r.daemon.runCycle();
    await waitFor(() => entered);
    writeDaemonControl(r.controlPath, 'pause', r.task.taskId);
    release?.();
    await cycle;

    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(ship.calls).toBe(0);
    expect(r.store.getTombstone('fp-pause')).toBeNull();

    writeDaemonControl(r.controlPath, 'resume');
    await r.daemon.resume();
    await r.daemon.runCycle();
    expect(ship.calls).toBe(1);
    expect(taskStatus(r)).toBeUndefined();
    r.store.close();
  });
});

describe('watchdog progress', () => {
  it('a hung planner trips the stall path and the daemon advances', async () => {
    const planner: ArchitectPlanner = {
      plan: (task, _signal, onProgress) => {
        onProgress?.();
        if (task.fingerprint === 'fp-pause') {
          // Hung provider: never resolves, ignores its signal entirely.
          return new Promise(() => undefined);
        }
        return Promise.resolve(PLAN);
      },
    };
    const executor: TaskExecutor = { executeTurn: (task) => mutatingDone(task) };
    const ship = { calls: 0 };
    const r = await rig(
      { planner, executor, verifier: passVerifier, shipper: mergedShipper(ship) },
      // 2s stall budget: the hung planner trips it regardless, and the
      // second task's real git work (worktree checkpoints, commit) stays
      // comfortably inside it even under parallel test load.
      { watchdogStallMs: 2_000, watchdogIntervalMs: 25 },
      { fileBackedStore: true },
    );
    const second = r.store.enqueueTask({
      fingerprint: 'fp-second',
      sourceCollector: 'test-runner',
      priorityScore: 80,
      targetFiles: ['a.txt'],
      findingPayload: { test: 'a.txt' },
      baseCommitSha: r.head,
    });

    // Two cycles: the first stalls + quarantines, the second completes.
    await r.daemon.start({ maxCycles: 2 });
    // Daemon shutdown closes the injected store; reopen for assertions.
    await r.store.open();

    const tombstone = r.store.getTombstone('fp-pause');
    expect(tombstone?.failureReason).toMatch(/watchdog_stall/);
    expect(ship.calls).toBe(1);
    expect(r.store.listTasks().find((t) => t.taskId === second.taskId)).toBeUndefined();
    expect(existsSync(join(r.repo, '.omnexx'))).toBe(true);
    r.store.close();
  }, 30_000);
});
