/**
 * Daemon wiring tests (feat/speculative-best-of-n wiring worker):
 *
 * - Gap 2: a typed `BudgetRefusalError` from the call path freezes the task
 *   to PAUSED_BUDGET (checkpoint + frozen context, NO tombstone), frozen
 *   tasks requeue when the gate reopens, per-task hard-cap freezes stay
 *   parked, a SHIP records the ship marker, and ledger corruption converts
 *   to refusals instead of task failures.
 * - Gap 4: VERIFY receives baselineHealth + criticFn + quarantinedFlakes +
 *   recentBlobHistory (the ratchet/critic gates used to be dead because the
 *   daemon called verify() with only { repairRound }).
 * - Gap 1: the executor attaches a per-task SandboxSession and daemon bash
 *   runs through it; a configured-but-unavailable runtime fails the task
 *   closed before any provider call.
 * - Gap 3: a turn timeout CANCELS the provider call (AbortSignal), settles
 *   the reserved estimate, and does not fail over; the planner enforces the
 *   same reserve→settle + timeout contract.
 * - Chaos findings (Worker 3): gate throws park instead of crashing (#4),
 *   boot resets unstaged divergence and requeues (#6/#7), control-file
 *   pause is polled between tasks and at turn boundaries (#8), sandbox
 *   shell strings run honestly (#1), Stage 3 keeps deletions deleted (#5).
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/load.js';
import {
  AutonomousDaemon,
  type ArchitectPlanner,
  type TaskExecutor,
  type TurnResult,
} from '../../../src/autonomous/daemon.js';
import {
  BudgetRefusalError,
  budgetContextPath,
  createBudgetEnforcer,
  createDaemonBudgetGate,
  type DaemonBudgetEnforcer,
  type FrozenBudgetContext,
} from '../../../src/autonomous/budget-gate.js';
import { AutonomousStateStore, type QueuedTask } from '../../../src/autonomous/state-store.js';
import type { ShippingController } from '../../../src/autonomous/shipping.js';
import {
  fingerprintWorktreeDiff,
  VerificationPipeline,
  type VerificationOptions,
} from '../../../src/autonomous/verification-pipeline.js';
import type { RunCommand } from '../../../src/autonomous/ast-analysis.js';
import { writeDaemonControl } from '../../../src/autonomous/state.js';
import type { QualityRatchet, RepoHealthVector } from '../../../src/autonomous/quality-ratchet.js';
import {
  DaemonBudgetGovernor,
  DEFAULT_DAEMON_CAPS,
  MemoryBudgetLedger,
  type DaemonBudgetCaps,
} from '../../../src/core/budgetGovernor.js';
import { WorktreeManager } from '../../../src/autonomous/worktree-manager.js';
import { AgentTaskExecutor } from '../../../src/autonomous/executor.js';
import { LlmArchitectPlanner } from '../../../src/autonomous/planner.js';
import { SandboxRuntimeUnavailableError, SandboxSession } from '../../../src/sandbox/session.js';
import type { ISandboxRuntime, SandboxRunResult } from '../../../src/sandbox/runtime/types.js';
import { git } from '../../../src/git/git.js';
import {
  emptyUsage,
  type CompletionRequest,
  type CompletionResponse,
  type Provider,
} from '../../../src/providers/types.js';
import { FakeClock } from '../../support/clock.js';
import { tempRepo } from '../../support/tmp.js';

const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };

/** Caps tight enough that any priced estimate trips the per-task hard cap. */
const TIGHT_CAPS: DaemonBudgetCaps = {
  ...DEFAULT_DAEMON_CAPS,
  taskSoftTokens: 10,
  taskHardTokens: 10,
  taskHardUsd: 0.0001,
};

const price = (id: string, per = 0) => ({
  id,
  input: per,
  output: per,
  cache_write_5m: per,
  cache_write_1h: per,
  cache_read: per,
});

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
  enforcer: DaemonBudgetEnforcer;
  ledger: MemoryBudgetLedger;
  daemon: AutonomousDaemon;
  task: QueuedTask;
  transitions: string[];
}

async function rig(
  executor: TaskExecutor,
  extra:
    | Partial<ConstructorParameters<typeof AutonomousDaemon>[0]>
    | ((repo: string) => Partial<ConstructorParameters<typeof AutonomousDaemon>[0]>) = {},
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
  const governor = new DaemonBudgetGovernor({ ledger, priceCard: {}, caps: DEFAULT_DAEMON_CAPS });
  const enforcer = createBudgetEnforcer(governor, DEFAULT_DAEMON_CAPS, ledger);
  const gate = createDaemonBudgetGate(governor, DEFAULT_DAEMON_CAPS);
  const transitions: string[] = [];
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
    onStateChange: (_from, to) => {
      transitions.push(to);
    },
    ...(typeof extra === 'function' ? extra(repo) : extra),
  });
  return { repo, store, governor, enforcer, ledger, daemon, task, transitions };
}

const taskStatus = (r: Rig): string | undefined =>
  r.store.listTasks().find((t) => t.taskId === r.task.taskId)?.status;

const mutatingExecutor: TaskExecutor = {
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

// PASS with the real diff fingerprint: the daemon's verify→ship TOCTOU
// check quarantines a PASS that carries no verified diff.
const passingVerifier = {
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
      verifiedDiffFingerprint: fingerprintWorktreeDiff(diff),
      verifiedFiles: diff.files,
      failedTestIds: [],
    };
  },
} as unknown as VerificationPipeline;

const mergedShipper = {
  ship: () =>
    Promise.resolve({ outcome: 'merged', tier: 1, riskScore: 0, branch: 'daemon/fp-budget' }),
} as unknown as ShippingController;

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
    const contextPath = budgetContextPath(r.repo, r.task.taskId);
    expect(existsSync(contextPath)).toBe(true);
    const frozen = JSON.parse(await readFile(contextPath, 'utf8')) as FrozenBudgetContext;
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
});

describe('ship resets unproductive spend', () => {
  it('recordShip fires on a merged ship outcome', async () => {
    const r = await rig(mutatingExecutor, { verifier: passingVerifier, shipper: mergedShipper });
    // Prior unproductive spend on the books.
    r.enforcer.settle('earlier-task', { tokens: 100, usd: 1.5 });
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
    const r = await rig(mutatingExecutor, { verifier: passingVerifier, shipper: mergedShipper });
    // Swap in a governor whose ledger fails closed on record (recordShip).
    const corruptGovernor = new DaemonBudgetGovernor({
      ledger: new CorruptRecordLedger(),
      priceCard: {},
      caps: DEFAULT_DAEMON_CAPS,
    });
    const daemon = new AutonomousDaemon({
      repoRoot: r.repo,
      store: r.store,
      clock: new FakeClock(),
      planner,
      executor: mutatingExecutor,
      verifier: passingVerifier,
      shipper: mergedShipper,
      worktrees: new WorktreeManager({ repoRoot: r.repo }),
      budget: createDaemonBudgetGate(corruptGovernor, DEFAULT_DAEMON_CAPS),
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
    // A corrupt ledger fails reads AND writes closed.
    class CorruptLedger extends MemoryBudgetLedger {
      override entries(): never {
        const err = new Error('budget ledger is corrupt');
        err.name = 'BudgetLedgerCorruptError';
        throw err;
      }
      override record(): never {
        const err = new Error('budget ledger is corrupt');
        err.name = 'BudgetLedgerCorruptError';
        throw err;
      }
    }
    const ledger = new CorruptLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: DEFAULT_DAEMON_CAPS,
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

describe('verify wiring (Gap 4)', () => {
  it('verify receives baselineHealth, criticFn, quarantinedFlakes, recentBlobHistory', async () => {
    const baseline: RepoHealthVector = {
      tscErrorCount: 0,
      lintErrorCount: 1,
      lintWarningCount: 2,
      passingTestCount: 100,
      totalAssertionCount: 300,
      lineCoveragePct: 80,
      branchCoveragePct: 70,
      maxCyclomaticComplexity: 5,
      testSuiteDurationMs: 1000,
    };
    const qualityRatchet = {
      captureBaseline: () => Promise.resolve(baseline),
      getDurationHistory: () => [],
      recordDuration: () => undefined,
    } as unknown as QualityRatchet;
    const criticFn = () => Promise.resolve({ verdict: 'APPROVE' });
    let captured: VerificationOptions | undefined;
    const verifier = {
      collectDiff: (worktree: string) => new VerificationPipeline().collectDiff(worktree),
      verify: async (_task: unknown, worktree: string, options: VerificationOptions) => {
        captured = options;
        const diff = await new VerificationPipeline().collectDiff(worktree);
        return {
          outcome: 'PASS',
          diagnostics: [],
          stages: [],
          bloatNeedsHumanReview: false,
          netLoc: 0,
          repairRound: 0,
          verifiedDiffFingerprint: fingerprintWorktreeDiff(diff),
          verifiedFiles: diff.files,
          failedTestIds: [],
        };
      },
    } as unknown as VerificationPipeline;
    const r = await rig(mutatingExecutor, {
      verifier,
      shipper: mergedShipper,
      qualityRatchet,
      criticFn,
    });
    // A quarantined flake + a done entry with blob history on the books.
    r.store.recordFlakyTest('test/flaky.test.ts > sometimes', 0.5);
    const other = r.store.enqueueTask({
      fingerprint: 'fp-done',
      sourceCollector: 'test-runner',
      priorityScore: 10,
      targetFiles: ['a.txt'],
      findingPayload: {},
      baseCommitSha: 'abc123',
    });
    r.store.markDone(other.taskId, {
      shippedCommitSha: 'abc123',
      deliveryMode: 'auto',
      targetBlobHashes: { 'a.txt': 'deadbeefcafe' },
    });

    await r.daemon.runCycle();

    expect(captured).toBeDefined();
    expect(captured?.baselineHealth).toEqual(baseline);
    expect(captured?.criticFn).toBe(criticFn);
    expect(captured?.quarantinedFlakes).toEqual(new Set(['test/flaky.test.ts > sometimes']));
    expect(captured?.recentBlobHistory).toContain('deadbeefcafe');
    r.store.close();
  });
});

// ---------------------------------------------------------------------------
// Executor: sandbox attach + cancelling turn timeout
// ---------------------------------------------------------------------------

const toolUse = (
  id: string,
  name: string,
  input: unknown,
): Extract<CompletionResponse['content'][number], { type: 'tool_use' }> => ({
  type: 'tool_use',
  id,
  name,
  input,
});

const textReply = (text: string): CompletionResponse => ({
  content: [{ type: 'text', text }],
  stopReason: 'end_turn',
  usage: emptyUsage(),
  model: 'scripted',
});

describe('executor sandbox + turn timeout wiring', () => {
  let repo: string;
  let omnexxHome: string;
  let prevOmnexxHome: string | undefined;
  let task: QueuedTask;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'omnexx-wiring-'));
    omnexxHome = await mkdtemp(join(tmpdir(), 'omnexx-home-'));
    prevOmnexxHome = process.env.OMNEXX_HOME;
    process.env.OMNEXX_HOME = omnexxHome;
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src/adder.ts'), 'export const add = 1;\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init']);
    task = {
      taskId: 'task-1',
      fingerprint: 'fp-1',
      sourceCollector: 'test_runner',
      priorityScore: 0.9,
      status: 'IMPLEMENTING',
      targetFiles: ['src/adder.ts'],
      findingPayload: 'add() is wrong',
      plan: null,
      worktreePath: repo,
      baseCommitSha: null,
      attemptCount: 0,
      tokensSpent: 0,
      turnsSpent: 0,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
    await rm(omnexxHome, { recursive: true, force: true });
    if (prevOmnexxHome === undefined) delete process.env.OMNEXX_HOME;
    else process.env.OMNEXX_HOME = prevOmnexxHome;
  });

  const plan = {
    filesToTouch: ['src/adder.ts'],
    verificationCommand: 'true',
    subSteps: ['fix it'],
    summary: 'fix',
  };

  it('attaches a per-task SandboxSession and runs daemon bash through the runtime', async () => {
    const runs: string[] = [];
    const runtime: ISandboxRuntime = {
      kind: 'vm',
      isAvailable: () => Promise.resolve(true),
      run: (options): Promise<SandboxRunResult> => {
        runs.push(options.command);
        return Promise.resolve({
          exitCode: 0,
          stdout: 'sandboxed-output\n',
          stderr: '',
          timedOut: false,
          durationMs: 1,
        });
      },
      cleanup: () => Promise.resolve(),
    };
    let call = 0;
    const provider: Provider = {
      name: 'scripted',
      complete: () => {
        call++;
        return Promise.resolve(
          call === 1
            ? {
                content: [toolUse('c1', 'bash', { command: 'echo hi' })],
                stopReason: 'tool_use',
                usage: emptyUsage(),
                model: 'scripted',
              }
            : textReply('done'),
        );
      },
    };
    const config = defaultConfig({});
    const executor = new AgentTaskExecutor({
      repoRoot: repo,
      provider,
      models: [{ provider: 'scripted', alias: 'm', id: 'm1', price: price('m1') }],
      config,
      logger: silent,
      sandboxRuntimeFactory: () => runtime,
    });
    const result = await executor.executeTurn(task, plan, 1, signal, () => undefined);
    expect(result.error).toBeUndefined();
    expect(runs).toEqual(['echo hi']);
    expect(result.toolCalls[0]?.errorContent).toBeUndefined();
    await executor.disposeTaskContext('task-1');
  });

  it('fails closed before any provider call when the configured runtime is unavailable', async () => {
    let providerCalls = 0;
    const provider: Provider = {
      name: 'scripted',
      complete: () => {
        providerCalls++;
        return Promise.resolve(textReply('done'));
      },
    };
    const runtime: ISandboxRuntime = {
      kind: 'container',
      isAvailable: () => Promise.resolve(false),
      run: () => Promise.reject(new Error('must not run')),
      cleanup: () => Promise.resolve(),
    };
    const config = defaultConfig({});
    const executor = new AgentTaskExecutor({
      repoRoot: repo,
      provider,
      models: [{ provider: 'scripted', alias: 'm', id: 'm1', price: price('m1') }],
      config,
      logger: silent,
      sandboxRuntimeFactory: () => runtime,
    });
    await expect(
      executor.executeTurn(task, plan, 1, signal, () => undefined),
    ).rejects.toBeInstanceOf(SandboxRuntimeUnavailableError);
    expect(providerCalls).toBe(0);
  });

  it('turn timeout cancels the provider call, settles the estimate, and does not fail over', async () => {
    let providerCalls = 0;
    let sawAbort = false;
    const provider: Provider = {
      name: 'hanging',
      complete: (req: CompletionRequest) => {
        providerCalls++;
        return new Promise<CompletionResponse>((_resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => {
              sawAbort = true;
              reject(new Error('request aborted'));
            },
            { once: true },
          );
        });
      },
    };
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: DEFAULT_DAEMON_CAPS,
    });
    const enforcer = createBudgetEnforcer(governor, DEFAULT_DAEMON_CAPS, ledger);
    const config = defaultConfig({});
    const executor = new AgentTaskExecutor({
      repoRoot: repo,
      provider,
      models: [
        { provider: 'hanging', alias: 'm', id: 'm1', price: price('m1', 0.001) },
        { provider: 'hanging', alias: 'm2', id: 'm2', price: price('m2', 0.001) },
      ],
      config,
      logger: silent,
      budget: enforcer,
      turnTimeoutMs: 60,
    });
    const result = await executor.executeTurn(task, plan, 1, signal, () => undefined);
    expect(sawAbort).toBe(true);
    expect(providerCalls).toBe(1); // no failover replay of a possibly-billing call
    expect(result.error?.message).toMatch(/timed out/);
    // The reserved estimate was settled so the ledger never under-counts.
    const settled = ledger.entries().filter((e) => e.taskId === 'task-1' && !e.shipped);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.tokens).toBeGreaterThan(0);
    await executor.disposeTaskContext('task-1');
  });

  it('a budget denial refuses the call before the provider runs', async () => {
    let providerCalls = 0;
    const provider: Provider = {
      name: 'scripted',
      complete: () => {
        providerCalls++;
        return Promise.resolve(textReply('done'));
      },
    };
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: TIGHT_CAPS,
    });
    const config = defaultConfig({});
    const executor = new AgentTaskExecutor({
      repoRoot: repo,
      provider,
      models: [{ provider: 'scripted', alias: 'm', id: 'm1', price: price('m1', 0.001) }],
      config,
      logger: silent,
      budget: createBudgetEnforcer(governor, TIGHT_CAPS, ledger),
    });
    await expect(
      executor.executeTurn(task, plan, 1, signal, () => undefined),
    ).rejects.toBeInstanceOf(BudgetRefusalError);
    expect(providerCalls).toBe(0);
    await executor.disposeTaskContext('task-1');
  });
});

// ---------------------------------------------------------------------------
// Planner: reserve→settle + cancelling timeout
// ---------------------------------------------------------------------------

describe('planner budget + timeout wiring', () => {
  const plannerTask = {
    taskId: 'task-1',
    fingerprint: 'fp-1',
    sourceCollector: 'test_runner',
    priorityScore: 0.9,
    status: 'QUEUED',
    targetFiles: ['src/adder.ts'],
    findingPayload: 'add() is wrong',
    plan: null,
    worktreePath: null,
    baseCommitSha: null,
    attemptCount: 0,
    tokensSpent: 0,
    turnsSpent: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  } satisfies QueuedTask;

  it('a budget denial throws BudgetRefusalError before any provider call', async () => {
    let providerCalls = 0;
    const provider: Provider = {
      name: 'scripted',
      complete: () => {
        providerCalls++;
        return Promise.resolve(textReply('{}'));
      },
    };
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: TIGHT_CAPS,
    });
    const planner = new LlmArchitectPlanner({
      provider,
      models: [{ provider: 'scripted', alias: 'm', id: 'm1', price: price('m1', 0.001) }],
      logger: silent,
      budget: createBudgetEnforcer(governor, TIGHT_CAPS, ledger),
      timeoutMs: 1000,
    });
    await expect(planner.plan(plannerTask)).rejects.toBeInstanceOf(BudgetRefusalError);
    expect(providerCalls).toBe(0);
  });

  it('a hung attempt is cancelled and its estimate settled', async () => {
    let sawAbort = false;
    const provider: Provider = {
      name: 'hanging',
      complete: (req: CompletionRequest) =>
        new Promise<CompletionResponse>((_resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => {
              sawAbort = true;
              reject(new Error('request aborted'));
            },
            { once: true },
          );
        }),
    };
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: DEFAULT_DAEMON_CAPS,
    });
    const planner = new LlmArchitectPlanner({
      provider,
      models: [{ provider: 'hanging', alias: 'm', id: 'm1', price: price('m1', 0.001) }],
      logger: silent,
      budget: createBudgetEnforcer(governor, DEFAULT_DAEMON_CAPS, ledger),
      timeoutMs: 40,
    });
    await expect(planner.plan(plannerTask)).rejects.toThrow(/no valid plan/);
    expect(sawAbort).toBe(true);
    // Each of the 3 timed-out attempts settled its estimate.
    const settled = ledger.entries().filter((e) => e.taskId === 'task-1');
    expect(settled).toHaveLength(3);
    expect(settled.every((e) => e.tokens > 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Chaos findings (Worker 3): gate park, boot reconciliation, pause polling,
// sandbox shell strings, Stage 3 deletion restore
// ---------------------------------------------------------------------------

describe('corrupt ledger parks the daemon (chaos #4)', () => {
  it('a corrupt-ledger budget gate parks in budget_pause instead of crashing the cycle', async () => {
    let executorCalls = 0;
    const executor: TaskExecutor = {
      executeTurn: async () => {
        executorCalls++;
        return { done: true, isReadOnly: true, mutatedFiles: [], toolCalls: [] };
      },
    };
    const r = await rig(executor);
    class CorruptEntriesLedger extends MemoryBudgetLedger {
      override entries(): never {
        throw new Error('Fail-closed: budget ledger is corrupt');
      }
    }
    const corruptGovernor = new DaemonBudgetGovernor({
      ledger: new CorruptEntriesLedger(),
      priceCard: {},
      caps: DEFAULT_DAEMON_CAPS,
    });
    const gate = createDaemonBudgetGate(corruptGovernor, DEFAULT_DAEMON_CAPS);
    // The gate itself fails closed: not-ok with a corruption reason,
    // never a $0 read that would let spend continue.
    const gateResult = await gate.check(Date.now());
    expect(gateResult.ok).toBe(false);
    expect(gateResult.reason).toMatch(/fail-closed/i);

    const daemon = new AutonomousDaemon({
      repoRoot: r.repo,
      store: r.store,
      clock: new FakeClock(),
      planner,
      executor,
      worktrees: new WorktreeManager({ repoRoot: r.repo }),
      budget: gate,
      budgetGovernor: corruptGovernor,
      logger: silent,
      idleSleepBaseMs: 10,
      headPollMs: 10,
      onStateChange: (_from, to) => {
        r.transitions.push(to);
      },
    });
    // The cycle survives the corrupt gate and parks: no work claimed, nothing spent.
    await expect(daemon.runCycle()).resolves.toBeUndefined();
    expect(r.transitions).toContain('budget_pause');
    expect(taskStatus(r)).toBe('QUEUED');
    expect(executorCalls).toBe(0);
    r.store.close();
  });
});

describe('boot reconciliation (chaos #6/#7)', () => {
  it('resets unstaged divergence to the journal checkpoint, requeues, and completes', async () => {
    const r = await rig(mutatingExecutor, { verifier: passingVerifier, shipper: mergedShipper });
    // Simulate a crashed IMPLEMENTING task with a journaled checkpoint.
    r.store.popNextTask();
    const worktrees = new WorktreeManager({ repoRoot: r.repo });
    const info = await worktrees.create(r.task.taskId, r.task.baseCommitSha ?? 'HEAD');
    const checkpointContent = 'two\n';
    await writeFile(join(info.path, 'a.txt'), checkpointContent, 'utf8');
    await git(info.path, ['add', '-A']);
    const treeHash = (await git(info.path, ['write-tree'])).stdout.trim();
    r.store.recordStep(r.task.taskId, { phase: 'implement', gitTreeHash: treeHash });
    r.store.updateTaskStatus(r.task.taskId, 'IMPLEMENTING', { worktreePath: info.path });
    // The realistic crash: the executor wrote files but never staged them.
    await writeFile(join(info.path, 'a.txt'), 'half-written\n', 'utf8');

    await r.daemon.boot();

    // Unstaged divergence was detected and reset; the task is resumable.
    expect(await readFile(join(info.path, 'a.txt'), 'utf8')).toBe(checkpointContent);
    expect(taskStatus(r)).toBe('QUEUED');

    // And the daemon actually resumes and completes it (not wedged).
    await r.daemon.runCycle();
    expect(taskStatus(r)).toBeUndefined();
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    r.store.close();
  });
});

describe('operator pause via control file (chaos #8)', () => {
  const controlExtra = (repo: string) => ({
    verifier: passingVerifier,
    shipper: mergedShipper,
    controlPath: join(repo, '.omnexx', 'daemon-control.json'),
  });

  it('pause written before a cycle stops new work; resume continues it', async () => {
    let executorCalls = 0;
    const executor: TaskExecutor = {
      executeTurn: async (task) => {
        executorCalls++;
        await writeFile(join(task.worktreePath as string, 'a.txt'), 'two\n', 'utf8');
        return { done: true, isReadOnly: false, mutatedFiles: ['a.txt'], toolCalls: [] };
      },
    };
    const r = await rig(executor, controlExtra);
    const controlPath = join(r.repo, '.omnexx', 'daemon-control.json');

    writeDaemonControl(controlPath, 'pause');
    await r.daemon.runCycle();
    expect(executorCalls).toBe(0);
    expect(taskStatus(r)).toBe('QUEUED');
    expect(r.store.getTombstone('fp-budget')).toBeNull();

    writeDaemonControl(controlPath, 'resume');
    await r.daemon.runCycle();
    expect(executorCalls).toBeGreaterThan(0);
    expect(taskStatus(r)).toBeUndefined();
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    r.store.close();
  });

  it('pause mid-task freezes at the next turn boundary without a tombstone', async () => {
    const controlPathRef = { path: '' };
    let calls = 0;
    const executor: TaskExecutor = {
      executeTurn: async (task) => {
        calls++;
        if (calls === 1) {
          // Operator pauses while turn 1 is in flight.
          writeDaemonControl(controlPathRef.path, 'pause');
          return { done: false, isReadOnly: false, mutatedFiles: [], toolCalls: [] };
        }
        await writeFile(join(task.worktreePath as string, 'a.txt'), 'two\n', 'utf8');
        return { done: true, isReadOnly: false, mutatedFiles: ['a.txt'], toolCalls: [] };
      },
    };
    const r = await rig(executor, controlExtra);
    controlPathRef.path = join(r.repo, '.omnexx', 'daemon-control.json');

    await r.daemon.runCycle();
    // Turn 2 never ran: the task froze at the boundary.
    expect(calls).toBe(1);
    expect(taskStatus(r)).toBe('PAUSED_BUDGET');
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    const frozen = JSON.parse(
      await readFile(budgetContextPath(r.repo, r.task.taskId), 'utf8'),
    ) as FrozenBudgetContext;
    expect(frozen.budgetCode).toBe('OPERATOR_PAUSE');

    writeDaemonControl(controlPathRef.path, 'resume');
    await r.daemon.runCycle();
    expect(taskStatus(r)).toBeUndefined();
    expect(r.store.getTombstone('fp-budget')).toBeNull();
    r.store.close();
  });
});

describe('sandbox shell strings (chaos #1)', () => {
  it('runs a shell-string command and reports its output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'omnexx-wiring-shell-'));
    const session = await SandboxSession.create({ workspaceRoot: root });
    try {
      const result = await session.execute({ command: 'echo shell-string-ok', timeoutMs: 5_000 });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('shell-string-ok');
      expect(result.timedOut).toBe(false);
    } finally {
      await session.cleanup().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('a spawn failure is never reported as success', async () => {
    const root = await mkdtemp(join(tmpdir(), 'omnexx-wiring-shell-'));
    const session = await SandboxSession.create({ workspaceRoot: root });
    try {
      const result = await session.execute({
        command: '/nonexistent/omnexx-binary-xyz',
        timeoutMs: 5_000,
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe('');
    } finally {
      await session.cleanup().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('Stage 3 restoration (chaos #5)', () => {
  it('a deleted src file stays deleted after the revert proof', async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'test'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(repo, 'src', 'old.ts'), 'export const old = 1;\n', 'utf8');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-qm', 'baseline']);
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    await rm(join(repo, 'src', 'old.ts'));
    await writeFile(
      join(repo, 'test', 'a.test.ts'),
      `import { expect, it } from 'vitest';\nimport { a } from '../src/a.js';\n\nit('has the value', () => {\n  expect(a).toBe(2);\n});\n`,
      'utf8',
    );
    // Stub runner: the tests pass iff src/a.ts carries the patched value.
    const runner: RunCommand = async (_command, _args, opts) => {
      const src = await readFile(join(opts.cwd, 'src', 'a.ts'), 'utf8').catch(() => '');
      return {
        stdout: '',
        stderr: '',
        exitCode: src.includes('= 2') ? 0 : 1,
        timedOut: false,
        durationMs: 1,
      };
    };
    const pipeline = new VerificationPipeline({ runCommand: runner });
    const diff = await pipeline.collectDiff(repo);
    const result = await pipeline.runStage3(repo, diff);

    expect(result.status).toBe('pass');
    expect(await readFile(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    // The revert recreated old.ts from HEAD to run the proof; the restore
    // must re-apply the deletion, not resurrect the file.
    expect(existsSync(join(repo, 'src', 'old.ts'))).toBe(false);
  });
});
