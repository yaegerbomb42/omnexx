/**
 * Daemon budget-freeze behavior (`src/autonomous/daemon.ts` +
 * `src/autonomous/budget-gate.ts` + `src/core/budgetGovernor.ts`):
 *
 * - A typed `BudgetRefusalError` from the call path freezes the task to
 *   PAUSED_BUDGET — checkpoint + frozen context persisted, NO tombstone
 *   strike, no failure-streak increment — instead of counting as a
 *   read-stall/task failure.
 * - When the gate reopens, frozen tasks requeue and resume; a per-task
 *   hard-cap freeze stays parked for a human.
 * - The budget gate is re-checked per turn, not only per cycle.
 * - A SHIP records the ship marker that resets unproductive spend.
 * - `[autonomous.circuit_breakers]` fields reach the TaskCircuitBreaker.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AutonomousDaemon,
  type ArchitectPlanner,
  type BudgetGate,
  type TaskExecutor,
  type TurnResult,
} from '../../../src/autonomous/daemon.js';
import {
  BudgetRefusalError,
  createBudgetEnforcer,
  createDaemonBudgetGate,
} from '../../../src/autonomous/budget-gate.js';
import { AutonomousStateStore, type QueuedTask } from '../../../src/autonomous/state-store.js';
import type { ShippingController } from '../../../src/autonomous/shipping.js';
import {
  fingerprintWorktreeDiff,
  VerificationPipeline,
} from '../../../src/autonomous/verification-pipeline.js';
import {
  DaemonBudgetGovernor,
  DEFAULT_DAEMON_CAPS,
  daemonContextPath,
  MemoryBudgetLedger,
  type FrozenContext,
} from '../../../src/core/budgetGovernor.js';
import { WorktreeManager } from '../../../src/autonomous/worktree-manager.js';
import { git } from '../../../src/git/git.js';
import { FakeClock } from '../../support/clock.js';
import { tempRepo } from '../../support/tmp.js';

const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };

const PLAN = {
  filesToTouch: ['a.txt'],
  verificationCommand: 'true',
  subSteps: ['change a.txt'],
  summary: 'change a.txt',
};

const planner: ArchitectPlanner = { plan: () => Promise.resolve(PLAN) };

async function seededRepo(): Promise<{ repo: string; head: string }> {
  const repo = await tempRepo();
  await writeFile(join(repo, 'a.txt'), 'one\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'init']);
  const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repo, head };
}

interface Rig {
  repo: string;
  store: AutonomousStateStore;
  governor: DaemonBudgetGovernor;
  ledger: MemoryBudgetLedger;
  daemon: AutonomousDaemon;
  task: QueuedTask;
}

async function rig(
  executor: TaskExecutor,
  extra: Partial<ConstructorParameters<typeof AutonomousDaemon>[0]> = {},
): Promise<Rig> {
  const { repo, head } = await seededRepo();
  const store = new AutonomousStateStore({ repoRoot: repo, dbPath: ':memory:' });
  await store.open();
  const task = store.enqueueTask({
    fingerprint: 'fp-budget',
    sourceCollector: 'test-runner',
    priorityScore: 80,
    targetFiles: ['a.txt'],
    findingPayload: { test: 'a.txt' },
    baseCommitSha: head,
  });
  const ledger = new MemoryBudgetLedger();
  const governor = new DaemonBudgetGovernor({ ledger, priceCard: {} });
  const gate = createDaemonBudgetGate(governor, {
    hourTokens: 1_000_000,
    hourUsd: 3,
    dayTokens: 10_000_000,
    dayUsd: 25,
    unproductiveUsd: 2.5,
  });
  const daemon = new AutonomousDaemon({
    repoRoot: repo,
    store,
    clock: new FakeClock(),
    planner,
    executor,
    worktrees: new WorktreeManager({ repoRoot: repo }),
    budget: gate,
    budgetGovernor: governor,
    logger: silent,
    idleSleepBaseMs: 10,
    headPollMs: 10,
    ...extra,
  });
  return { repo, store, governor, ledger, daemon, task };
}

const taskStatus = (r: Rig): string | undefined =>
  r.store.listTasks().find((t) => t.taskId === r.task.taskId)?.status;

describe('budget refusal → PAUSED_BUDGET freeze', () => {
  it('freezes without a tombstone and persists the frozen context', async () => {
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: () => {
        calls++;
        return Promise.reject(
          new BudgetRefusalError({
            code: 'BUDGET_WINDOW_EXCEEDED',
            action: 'BUDGET_PAUSE',
            detail: 'hourly rolling window cap reached',
          }),
        );
      },
      freezeContext: () => ({ messages: [{ role: 'user', content: 'hi' }], stepCursor: 3 }),
    };
    const r = await rig(executor);
    await r.daemon.runCycle();

    expect(calls).toBe(1);
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    // No tombstone strike: a budget pause is not a task failure.
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    // Frozen context persisted with the refusal code + conversation.
    const contextPath = daemonContextPath(r.repo, r.task.taskId);
    expect(existsSync(contextPath)).toBe(true);
    const frozen = JSON.parse(await readFile(contextPath, 'utf8')) as FrozenContext;
    expect(frozen.status).toBe('PAUSED_BUDGET');
    expect(frozen.budgetCode).toBe('BUDGET_WINDOW_EXCEEDED');
    expect(frozen.messages).toEqual([{ role: 'user', content: 'hi' }]);
    r.store.close();
  });

  it('requeues the frozen task when the gate is open again', async () => {
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: () => {
        calls++;
        return Promise.reject(
          new BudgetRefusalError({
            code: 'BUDGET_WINDOW_EXCEEDED',
            action: 'BUDGET_PAUSE',
            detail: 'hourly rolling window cap reached',
          }),
        );
      },
    };
    const r = await rig(executor);
    await r.daemon.runCycle();
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');

    // Second cycle: gate open → requeued → processed again (and frozen
    // again by the still-refusing executor), never tombstoned.
    await r.daemon.runCycle();
    expect(calls).toBe(2);
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    const steps = r.store.getSteps(r.task.taskId);
    expect(steps.some((s) => (s.errorSignature ?? '').includes('requeued'))).toBe(true);
    r.store.close();
  });

  it('a per-task hard-cap freeze stays parked for a human', async () => {
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: () => {
        calls++;
        return Promise.reject(
          new BudgetRefusalError({
            code: 'BUDGET_TASK_EXCEEDED',
            action: 'QUARANTINE',
            detail: 'per-task hard cap exceeded',
          }),
        );
      },
    };
    const r = await rig(executor);
    await r.daemon.runCycle();
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');

    await r.daemon.runCycle();
    // Not requeued: resuming would refuse again on the task's own spend.
    expect(calls).toBe(1);
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    r.store.close();
  });

  it('re-checks the budget gate per turn and freezes mid-task', async () => {
    let checks = 0;
    const gate: BudgetGate = {
      check: () => {
        checks++;
        // Open for the cycle check, closed by the first turn.
        return Promise.resolve(
          checks === 1 ? { ok: true } : { ok: false, reason: 'window closed mid-task' },
        );
      },
    };
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: () => {
        calls++;
        return Promise.resolve({
          done: true,
          isReadOnly: true,
          mutatedFiles: [],
          toolCalls: [],
        } satisfies TurnResult);
      },
    };
    const r = await rig(executor, { budget: gate });
    await r.daemon.runCycle();
    expect(calls).toBe(0);
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    const frozen = JSON.parse(
      await readFile(daemonContextPath(r.repo, r.task.taskId), 'utf8'),
    ) as FrozenContext;
    expect(frozen.budgetCode).toBe('BUDGET_GATE');
    r.store.close();
  });
});

describe('ship resets unproductive spend', () => {
  it('recordShip fires on a merged ship outcome', async () => {
    const executor: TaskExecutor = {
      // Mutating done turn: the ship path quarantines an empty diff.
      executeTurn: async (task) => {
        await writeFile(join(task.worktreePath as string, 'a.txt'), 'two\n', 'utf8');
        return {
          done: true,
          isReadOnly: false,
          mutatedFiles: ['a.txt'],
          toolCalls: [],
        } satisfies TurnResult;
      },
    };
    const verifier = {
      // PASS with the real diff fingerprint: the daemon's verify→ship
      // TOCTOU check fails closed on a PASS without one.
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
    const shipper = {
      ship: () =>
        Promise.resolve({ outcome: 'merged', tier: 1, riskScore: 0, branch: 'daemon/fp-budget' }),
    } as unknown as ShippingController;
    const r = await rig(executor, { verifier, shipper });
    // Prior unproductive spend on the books.
    r.governor.settle('earlier-task', { tokens: 100, usd: 1.5 });
    expect(r.governor.unproductiveSpend()).toBeCloseTo(1.5);

    await r.daemon.runCycle();

    expect(r.governor.unproductiveSpend()).toBe(0);
    expect(r.ledger.entries().some((e) => e.shipped && e.taskId === r.task.taskId)).toBe(true);
    r.store.close();
  });
});

describe('corrupt budget ledger', () => {
  class CorruptRecordLedger extends MemoryBudgetLedger {
    override record(): never {
      const err = new Error('budget ledger is corrupt');
      err.name = 'BudgetLedgerCorruptError';
      throw err;
    }
  }

  it('a ship still lands when recordShip throws on a corrupt ledger', async () => {
    const executor: TaskExecutor = {
      // Mutating done turn: the ship path quarantines an empty diff.
      executeTurn: async (task) => {
        await writeFile(join(task.worktreePath as string, 'a.txt'), 'two\n', 'utf8');
        return {
          done: true,
          isReadOnly: false,
          mutatedFiles: ['a.txt'],
          toolCalls: [],
        } satisfies TurnResult;
      },
    };
    const verifier = {
      // PASS with the real diff fingerprint: the daemon's verify→ship
      // TOCTOU check fails closed on a PASS without one.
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
    const shipper = {
      ship: () =>
        Promise.resolve({ outcome: 'merged', tier: 1, riskScore: 0, branch: 'daemon/fp-budget' }),
    } as unknown as ShippingController;
    const r = await rig(executor, { verifier, shipper });
    // Swap in a governor whose ledger fails closed on record (recordShip).
    const corruptGovernor = new DaemonBudgetGovernor({
      ledger: new CorruptRecordLedger(),
      priceCard: {},
    });
    const daemon = new AutonomousDaemon({
      repoRoot: r.repo,
      store: r.store,
      clock: new FakeClock(),
      planner,
      executor,
      verifier,
      shipper,
      worktrees: new WorktreeManager({ repoRoot: r.repo }),
      budget: createDaemonBudgetGate(corruptGovernor, {
        hourTokens: 1_000_000,
        hourUsd: 3,
        dayTokens: 10_000_000,
        dayUsd: 25,
        unproductiveUsd: 2.5,
      }),
      budgetGovernor: corruptGovernor,
      logger: silent,
      idleSleepBaseMs: 10,
      headPollMs: 10,
    });
    await daemon.runCycle();
    // The ship landed and LEARN completed: no tombstone, task done.
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    expect(taskStatus(r)).toBeUndefined();
    const steps = r.store.getSteps(r.task.taskId);
    expect(steps.some((s) => (s.errorSignature ?? '').includes('learned + done'))).toBe(true);
    r.store.close();
  });

  it('enforcer converts ledger corruption to a refusal on every method', () => {
    class CorruptEntriesLedger extends MemoryBudgetLedger {
      override entries(): never {
        const err = new Error('budget ledger is corrupt');
        err.name = 'BudgetLedgerCorruptError';
        throw err;
      }
    }
    const ledger = new CorruptEntriesLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
    });
    const enforcer = createBudgetEnforcer(governor, DEFAULT_DAEMON_CAPS, ledger);
    const decision = enforcer.reserve('task-1', { tokens: 1, usd: 0.01 });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('BUDGET_LEDGER_CORRUPT');
    expect(() => enforcer.settle('task-1', { tokens: 1, usd: 0.01 })).toThrow(BudgetRefusalError);
    expect(() => enforcer.taskUsage('task-1')).toThrow(BudgetRefusalError);
    expect(() => enforcer.spentTodayUsd(Date.now())).toThrow(BudgetRefusalError);
  });

  it('a corrupt-ledger refusal freezes instead of tombstoning', async () => {
    const executor: TaskExecutor = {
      executeTurn: () =>
        Promise.reject(
          new BudgetRefusalError({
            code: 'BUDGET_LEDGER_CORRUPT',
            action: 'BUDGET_PAUSE',
            detail: 'budget ledger is corrupt; refusing spend until a human repairs it',
          }),
        ),
    };
    const r = await rig(executor);
    await r.daemon.runCycle();
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    r.store.close();
  });
});

describe('circuit-breaker config forwarding', () => {
  it('maxReadOnlyStreak trips a read-only task at the configured streak', async () => {
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: () => {
        calls++;
        return Promise.resolve({
          done: false,
          isReadOnly: true,
          mutatedFiles: [],
          toolCalls: [],
        } satisfies TurnResult);
      },
    };
    const r = await rig(executor, { maxReadOnlyStreak: 2, maxTurnsPerTask: 25 });
    await r.daemon.runCycle();
    expect(calls).toBe(2);
    const tombstone = r.store.getTombstone('fp-budget');
    expect(tombstone).not.toBeNull();
    expect(tombstone?.failureReason).toMatch(/read_stall/);
    r.store.close();
  });

  it('maxIdenticalToolErrors trips on the configured identical-error streak', async () => {
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: () => {
        calls++;
        return Promise.resolve({
          done: false,
          isReadOnly: false,
          mutatedFiles: [],
          toolCalls: [],
          error: { message: 'boom', toolName: 'bash', inputSummary: 'make' },
        } satisfies TurnResult);
      },
    };
    const r = await rig(executor, { maxIdenticalToolErrors: 2, maxTurnsPerTask: 25 });
    await r.daemon.runCycle();
    expect(calls).toBe(2);
    expect(r.store.getTombstone('fp-budget')?.failureReason).toMatch(/identical_tool_errors/);
    r.store.close();
  });

  it('treeCycleWindowSize bounds the tree-hash cycle window', async () => {
    // A→B→C→A: the repeat of A is 3 mutations back. With the configured
    // window of 2 it has already aged out (no trip); the default window
    // of 6 would trip tree_cycle on turn 4. The executor writes real
    // contents so the daemon's own tree hashing sees the cycle.
    const contents = ['A', 'B', 'C', 'A', 'D'];
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: async (task) => {
        calls++;
        const content = contents[calls - 1] as string;
        await writeFile(join(task.worktreePath as string, 'a.txt'), `${content}\n`, 'utf8');
        return {
          done: calls === contents.length,
          isReadOnly: false,
          mutatedFiles: ['a.txt'],
          toolCalls: [],
        } satisfies TurnResult;
      },
    };
    const r = await rig(executor, { treeCycleWindowSize: 2, maxTurnsPerTask: 25 });
    await r.daemon.runCycle();
    expect(calls).toBe(5);
    expect(r.store.getTombstone('fp-budget')?.failureReason ?? '').not.toMatch(/tree_cycle/);
    r.store.close();
  });

  it('maxWallClockPerTaskSec bounds the task lease', async () => {
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: async () => {
        calls++;
        // Real elapsed time: the wall-clock lease compares against
        // Date.now, so an instant turn can land inside the same
        // millisecond as beginTask and legitimately not trip yet.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          done: false,
          isReadOnly: false,
          mutatedFiles: [],
          toolCalls: [],
        } satisfies TurnResult;
      },
    };
    const r = await rig(executor, { maxWallClockPerTaskSec: 0, maxTurnsPerTask: 25 });
    await r.daemon.runCycle();
    expect(calls).toBe(1);
    const tombstone = r.store.getTombstone('fp-budget');
    expect(tombstone?.failureReason).toMatch(/wall_clock_lease/);
    r.store.close();
  });
});
