/**
 * Daemon chaos tests (speculative-best-of-n mission, Worker 3).
 *
 * These tests attack the 24/7 autonomous daemon the way production will:
 * hung turns, process-group escapes, FIFO wedges, a corrupted budget
 * ledger, Stage 3 restore failures, crashes mid-ship and mid-implement,
 * operator pause/resume, and a multi-task soak asserting nothing leaks.
 * Ported from the daemon-v2 hardening suite (feat/daemon-v2) and adapted
 * to main's daemon shape: the rig uses the real store, real
 * WorktreeManager, real VerificationPipeline (stubbed command runner),
 * and the real ShippingController pushing to a local bare remote;
 * planner/executor are stubs.
 *
 * Where a test asserts behavior main does not yet have (the daemon-v2
 * branch closed these gaps; Worker 2's wiring lands in parallel), the
 * test is left asserting the safe behavior and the gap is reported —
 * tests are never weakened to match a missing behavior.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../src/git/git.js';
import type { RunCommand, RunCommandResult } from '../../src/autonomous/ast-analysis.js';
import { buildDaemonBudgetGate, createUsageRecorder } from '../../src/autonomous/budget-gate.js';
import {
  AutonomousDaemon,
  type ArchitectPlanner,
  type TaskExecutor,
} from '../../src/autonomous/daemon.js';
import { QualityRatchet } from '../../src/autonomous/quality-ratchet.js';
import { ShippingController } from '../../src/autonomous/shipping.js';
import { writeDaemonControl } from '../../src/autonomous/state.js';
import { AutonomousStateStore } from '../../src/autonomous/state-store.js';
import { VerificationPipeline } from '../../src/autonomous/verification-pipeline.js';
import { WorktreeManager } from '../../src/autonomous/worktree-manager.js';
import { BudgetLedgerCorruptError, JsonFileBudgetLedger } from '../../src/core/budgetGovernor.js';
import { pidAlive } from '../../src/core/lock.js';
import { SandboxSession } from '../../src/sandbox/session.js';
import { checkCommand } from '../../src/security/command-policy.js';
import { readTool } from '../../src/tools/read.js';
import { tempDir, tempRepo } from '../support/tmp.js';
import { toolContext } from '../support/tool-context.js';

const TARGET = 'omnexx/auto-main';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const ok = (stdout = ''): RunCommandResult => ({
  stdout,
  stderr: '',
  exitCode: 0,
  timedOut: false,
  durationMs: 5,
});
const fail = (): RunCommandResult => ({
  stdout: '',
  stderr: '',
  exitCode: 1,
  timedOut: false,
  durationMs: 5,
});

/**
 * Command stub: tsc/eslint pass; the coverage suite writes a green report
 * whose passing count grows with the number of test files present (so the
 * ratchet sees a stable baseline per task); non-coverage vitest runs pass
 * iff every `test/f<i>.test.ts` expectation matches `src/f<i>.ts` (so
 * Stage 3's unpatched run genuinely fails: the reverted src is absent or
 * stale). The a.ts pair is the i=0 case.
 */
const greenCommands: RunCommand = async (_command, args, opts) => {
  if (args[0] === 'tsc') return ok();
  if (args[0] === 'eslint') return ok('[]');
  if (args[0] === '--no-install') return fail(); // knip absent
  if (args[0] === 'vitest') {
    if (args.includes('--coverage')) {
      const out = args.find((a) => a.startsWith('--outputFile='))?.slice(13);
      const testFiles = await readdir(join(opts.cwd, 'test')).catch(() => [] as string[]);
      const passing = 4 + testFiles.filter((f) => f.endsWith('.test.ts')).length;
      if (out) {
        await writeFile(
          out,
          JSON.stringify({
            numTotalTests: passing,
            numPassedTests: passing,
            numFailedTests: 0,
            testResults: [],
          }),
        );
      }
      await mkdir(join(opts.cwd, 'coverage'), { recursive: true });
      await writeFile(
        join(opts.cwd, 'coverage', 'coverage-summary.json'),
        JSON.stringify({ total: { lines: { pct: 90 }, branches: { pct: 85 } } }),
      );
      return ok();
    }
    // Related / Stage 3 runs: every named test file must match its src pair.
    const named = args.filter((a) => /^test\/.*\.test\.ts$/.test(a));
    const pairs: [string, string][] =
      named.length > 0
        ? named.map((t) => [t, t.replace(/^test\//, 'src/').replace(/\.test\.ts$/, '.ts')])
        : [['test/a.test.ts', 'src/a.ts']];
    for (const [testFile, srcFile] of pairs) {
      let test: string;
      try {
        test = await readFile(join(opts.cwd, testFile), 'utf8');
      } catch {
        continue; // nothing to prove for a missing test file
      }
      let src: string;
      try {
        src = await readFile(join(opts.cwd, srcFile), 'utf8');
      } catch {
        return fail(); // src reverted away: the proof fails, as it should
      }
      const srcValue = /= (\d+)/.exec(src)?.[1];
      const expected = /toBe\((\d+)\)/.exec(test)?.[1];
      if (srcValue === undefined || srcValue !== expected) return fail();
    }
    return ok();
  }
  return ok();
};

interface Rig {
  repo: string;
  bare: string;
  store: AutonomousStateStore;
  worktrees: WorktreeManager;
  ghCalls: string[][];
  transitions: string[];
  makeDaemon: (
    extra?: Partial<ConstructorParameters<typeof AutonomousDaemon>[0]>,
  ) => AutonomousDaemon;
  enqueue: (fingerprint: string, targetFiles?: string[]) => string;
  targetTip: () => Promise<string>;
  targetFile: (path: string) => Promise<string>;
}

async function makeRig(opts: { executor?: TaskExecutor } = {}): Promise<Rig> {
  const repo = await tempRepo();
  const bare = join(await tempDir('omnexx-bare-'), 'remote.git');
  await git(bare.replace(/\/remote\.git$/, ''), ['init', '--bare', '-q', bare]);
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  // Pre-existing modules for multi-task tests: modifying an existing export
  // scores as a bug-fix (Tier 1), while a brand-new exported module scores
  // public-api (PR tier) by design.
  for (let i = 0; i < 6; i++) {
    await writeFile(join(repo, 'src', `f${i}.ts`), `export const f${i} = 1;\n`, 'utf8');
  }
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'baseline']);
  await git(repo, ['branch', TARGET]);
  await git(repo, ['remote', 'add', 'origin', bare]);
  await git(repo, ['push', '-q', 'origin', 'main', TARGET]);

  const store = new AutonomousStateStore({ repoRoot: repo });
  await store.open();
  const worktrees = new WorktreeManager({ repoRoot: repo });
  const verifier = new VerificationPipeline({ runCommand: greenCommands });
  const ghCalls: string[][] = [];
  const shipper = new ShippingController({
    repoRoot: repo,
    targetBranch: TARGET,
    remote: 'origin',
    ghAvailable: async () => true,
    runGh: async (args) => {
      ghCalls.push([...args]);
      if (args[0] === 'pr' && args[1] === 'list') return { ok: true, out: '[]' };
      if (args[0] === 'pr' && args[1] === 'create')
        return { ok: true, out: 'https://github.com/example/omnexx/pull/1\n' };
      return { ok: true, out: '' };
    },
  });
  const planner: ArchitectPlanner = {
    plan: async (task) => {
      const files = task.targetFiles.length > 0 ? task.targetFiles : ['src/a.ts'];
      const src = files[0]!;
      const test = src.replace(/^src\//, 'test/').replace(/\.ts$/, '.test.ts');
      return {
        filesToTouch: [src, test],
        verificationCommand: 'true',
        subSteps: ['implement and prove it with a test'],
        summary: `work on ${src}`,
      };
    },
  };
  const producedByTask = new Map<string, number>();
  const executor: TaskExecutor = opts.executor ?? {
    executeTurn: async (task, plan) => {
      const wt = task.worktreePath;
      if (!wt) throw new Error('executor: no worktreePath on task');
      const srcRel = plan.filesToTouch[0]!;
      const testRel = plan.filesToTouch[1]!;
      const name = srcRel.replace(/^src\//, '').replace(/\.ts$/, '');
      let currentValue = 1;
      try {
        const current = await readFile(join(wt, srcRel), 'utf8');
        currentValue = Number(/= (\d+)/.exec(current)?.[1] ?? '1');
      } catch {
        currentValue = 1;
      }
      if (producedByTask.get(task.taskId) === currentValue) {
        return { done: true, isReadOnly: true, mutatedFiles: [], toolCalls: [] };
      }
      const next = currentValue + 1;
      producedByTask.set(task.taskId, next);
      await mkdir(join(wt, 'src'), { recursive: true });
      await writeFile(join(wt, srcRel), `export const ${name} = ${next};\n`, 'utf8');
      await mkdir(join(wt, 'test'), { recursive: true });
      await writeFile(
        join(wt, testRel),
        `import { expect, it } from 'vitest';\nimport { ${name} } from '../src/${name}.js';\n\nit('has the bumped value', () => {\n  expect(${name}).toBe(${next});\n  expect(${name}).toBeGreaterThan(0);\n});\n`,
        'utf8',
      );
      return {
        done: true,
        isReadOnly: false,
        mutatedFiles: [srcRel, testRel],
        toolCalls: [],
      };
    },
  };

  const transitions: string[] = [];
  const makeDaemon: Rig['makeDaemon'] = (extra) =>
    new AutonomousDaemon({
      repoRoot: repo,
      store,
      planner,
      executor,
      verifier,
      shipper,
      worktrees,
      qualityRatchet: new QualityRatchet({ runCommand: greenCommands }),
      idleSleepBaseMs: 10,
      idleSleepMaxMs: 10,
      headPollMs: 3_600_000,
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
      onStateChange: (_from, to) => {
        transitions.push(to);
      },
      ...extra,
    });

  const enqueue = (fingerprint: string, targetFiles: string[] = ['src/a.ts']): string =>
    store.enqueueTask({
      fingerprint,
      sourceCollector: 'test-runner',
      priorityScore: 1,
      targetFiles,
      findingPayload: { kind: 'failing-test' },
    }).taskId;

  return {
    repo,
    bare,
    store,
    worktrees,
    ghCalls,
    transitions,
    makeDaemon,
    enqueue,
    targetTip: async () => (await git(bare, ['rev-parse', TARGET])).stdout.trim(),
    targetFile: async (path) => (await git(bare, ['show', `${TARGET}:${path}`])).stdout,
  };
}

const stopDaemon = async (rig: Rig, daemon: AutonomousDaemon): Promise<void> => {
  await daemon.stop();
  await rig.store.open();
};

async function waitFor(label: string, cond: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

async function waitForDead(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(50);
  }
  return !pidAlive(pid);
}

function mkfifo(path: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile('mkfifo', [path], (err) =>
      err ? reject(new Error(`mkfifo ${path} failed: ${err.message}`)) : resolve(),
    );
  });
}

// ---------------------------------------------------------------------------
// Hung turns
// ---------------------------------------------------------------------------

describe('chaos: hung turns', { timeout: 240_000 }, () => {
  it('a turn that hangs until aborted is quarantined by the watchdog; the daemon advances', async () => {
    const hangingExecutor: TaskExecutor = {
      executeTurn: async (task, _plan, _turn, signal) => {
        if (task.fingerprint === 'hang-task') {
          // Hang until the breaker's abort signal fires (watchdog stall).
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('turn aborted')), {
              once: true,
            });
          });
        }
        const wt = task.worktreePath;
        if (!wt) throw new Error('executor: no worktreePath on task');
        await writeFile(join(wt, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
        await mkdir(join(wt, 'test'), { recursive: true });
        await writeFile(
          join(wt, 'test', 'a.test.ts'),
          `import { expect, it } from 'vitest';\nimport { a } from '../src/a.js';\n\nit('has the bumped value', () => {\n  expect(a).toBe(2);\n  expect(a).toBeGreaterThan(0);\n});\n`,
          'utf8',
        );
        return {
          done: true,
          isReadOnly: false,
          mutatedFiles: ['src/a.ts', 'test/a.test.ts'],
          toolCalls: [],
        };
      },
    };
    const rig = await makeRig({ executor: hangingExecutor });
    rig.enqueue('hang-task');
    rig.enqueue('good-task');
    // 2s stall budget: real git work in the loop stays inside it under load;
    // the watchdog's 30s check interval bounds detection to ~32s.
    const daemon = rig.makeDaemon({ watchdogStallMs: 2_000 });

    const started = Date.now();
    await daemon.start({ maxCycles: 2 });
    await rig.store.open();

    // The hung task was tombstoned (not left wedging the loop) and the
    // next task completed — all in bounded time.
    expect(rig.store.getTombstone('hang-task')).not.toBeNull();
    expect(rig.store.getDoneEntry('good-task')).not.toBeNull();
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
    expect(Date.now() - started).toBeLessThan(120_000);
  });

  it('a bash command that hangs is group-killed on timeout; no grandchild survives', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'omnexx-chaos-')));
    const session = await SandboxSession.create({ workspaceRoot: root });
    try {
      const pidFile = join(root, 'grandchild.pid');
      // Grandchild ignores SIGTERM; only the group SIGKILL escalation reaps it.
      const result = await session.execute({
        command: 'sh',
        args: ['-c', `sh -c 'trap "" TERM; sleep 30' & echo $! > ${pidFile}; sleep 30`],
        timeoutMs: 800,
      });
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(124);
      const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(grandchildPid).toBeGreaterThan(0);
      expect(await waitForDead(grandchildPid)).toBe(true);
    } finally {
      await session.cleanup().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('a bash read blocked on a FIFO is killed on timeout instead of wedging', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'omnexx-chaos-fifo-')));
    const session = await SandboxSession.create({ workspaceRoot: root });
    try {
      await mkfifo(join(root, 'pipe'));
      const pidFile = join(root, 'reader.pid');
      // `read` on a FIFO with no writer blocks forever — the classic daemon
      // wedge. The sandbox timeout must group-kill it.
      const result = await session.execute({
        command: 'sh',
        args: ['-c', `echo $$ > ${pidFile}; read x < pipe; echo never`],
        timeoutMs: 1_000,
      });
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(124);
      expect(result.stdout).not.toContain('never');
      const readerPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(readerPid).toBeGreaterThan(0);
      expect(await waitForDead(readerPid)).toBe(true);
    } finally {
      await session.cleanup().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('a shell-string command runs through the sandbox (daemon bash passes shell strings)', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'omnexx-chaos-shell-')));
    const session = await SandboxSession.create({ workspaceRoot: root });
    try {
      // The daemon's bash tool hands the sandbox a shell string, not argv.
      // Both PTY backends must run it (spawn without a shell ENOENTs).
      const result = await session.execute({ command: 'echo shell-string-ok', timeoutMs: 5_000 });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('shell-string-ok');
      expect(result.timedOut).toBe(false);
    } finally {
      await session.cleanup().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('reading a FIFO with the read tool fails fast instead of wedging the turn', async () => {
    const root = await tempDir('omnexx-fifo-');
    await mkfifo(join(root, 'pipe'));
    const ctx = await toolContext(root);
    const raced = await Promise.race([
      readTool.run({ path: 'pipe' }, ctx),
      sleep(3_000).then(() => 'WEDGED' as const),
    ]);
    expect(raced).not.toBe('WEDGED');
    if (raced !== 'WEDGED') {
      expect(raced.isError).toBe(true);
      expect(raced.content).toMatch(/not a regular file/);
    }
  });

  it('mkfifo is denied by command policy', async () => {
    const root = await tempDir('omnexx-fifo-policy-');
    const ctx = await toolContext(root);
    const verdict = checkCommand('mkfifo pipe', ctx.policy);
    expect(verdict.allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Corrupt budget ledger
// ---------------------------------------------------------------------------

const GENEROUS_CAPS = {
  max_tokens_per_task_soft: 1_000_000,
  max_tokens_per_task_hard: 2_000_000,
  max_cost_usd_per_task: 100,
  max_tokens_per_hour: 100_000_000,
  max_cost_usd_per_hour: 10_000,
  max_tokens_per_day: 1_000_000_000,
  max_cost_usd_per_day: 100_000,
  max_unproductive_spend_usd: 10_000,
};

it('a checkpoint that blocks the event loop does not false-stall a healthy task', async () => {
  class BlockingWorktrees extends WorktreeManager {
    override async checkpointTree(
      taskId: string,
      message?: string,
    ): Promise<{ commitSha: string; treeHash: string }> {
      const until = Date.now() + 1200;
      while (Date.now() < until) {
        // Synchronous CPU work: no timer (watchdog, heartbeat) can fire.
      }
      return super.checkpointTree(taskId, message);
    }
  }
  const rig = await makeRig();
  rig.enqueue('good-task');
  const daemon = rig.makeDaemon({
    watchdogStallMs: 400,
    worktrees: new BlockingWorktrees({ repoRoot: rig.repo }),
  });
  await daemon.boot();
  await daemon.runCycle();
  await stopDaemon(rig, daemon);

  // TEMP CI DIAG (remove after diagnosis): surface why the task did not finish.
  const diag = JSON.stringify({
    tombstone: rig.store.getTombstone('good-task'),
    status: rig.store.getTask('good-task')?.status,
    task: rig.store.getTask('good-task'),
  });
  expect(rig.store.getDoneEntry('good-task'), `CI-DIAG ${diag}`).not.toBeNull();
  expect(rig.store.getTombstone('good-task')).toBeNull();
  expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
});

it('slow checkpoint and diff re-collection do not false-stall a healthy task', async () => {
  class SlowWorktrees extends WorktreeManager {
    override async checkpointTree(
      taskId: string,
      message?: string,
    ): Promise<{ commitSha: string; treeHash: string }> {
      await sleep(1200);
      return super.checkpointTree(taskId, message);
    }
  }
  class SlowVerifier extends VerificationPipeline {
    override async collectDiff(worktreePath: string) {
      await sleep(1200);
      return super.collectDiff(worktreePath);
    }
  }
  const rig = await makeRig();
  rig.enqueue('good-task');
  const daemon = rig.makeDaemon({
    watchdogStallMs: 400,
    worktrees: new SlowWorktrees({ repoRoot: rig.repo }),
    verifier: new SlowVerifier({ runCommand: greenCommands }),
  });
  await daemon.boot();
  await daemon.runCycle();
  await stopDaemon(rig, daemon);

  expect(rig.store.getDoneEntry('good-task')).not.toBeNull();
  expect(rig.store.getTombstone('good-task')).toBeNull();
  expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
});

describe('chaos: corrupt budget ledger fails closed', { timeout: 180_000 }, () => {
  it('gate refuses, recording throws, history is quarantined, restart stays closed', async () => {
    const dir = await tempDir('omnexx-ledger-');
    const ledgerPath = join(dir, 'budget_ledger.json');
    const { gate, ledger } = buildDaemonBudgetGate({
      repoRoot: dir,
      budget: GENEROUS_CAPS,
      ledgerPath,
    });
    const record = createUsageRecorder(ledger);
    record({ taskId: 't1', inputTokens: 100, outputTokens: 50, usd: 0.01 });
    record({ taskId: 't1', inputTokens: 200, outputTokens: 50, usd: 0.02 });
    expect((await gate.check(Date.now())).ok).toBe(true);
    // Ledger totals match recorded spend.
    const entries = ledger.entries();
    expect(entries).toHaveLength(2);
    expect(entries.reduce((s, e) => s + e.usd, 0)).toBeCloseTo(0.03, 10);
    expect(entries.reduce((s, e) => s + e.tokens, 0)).toBe(400);

    // Corrupt the ledger mid-run (torn write / truncation).
    await writeFile(ledgerPath, '[{"at":1,"usd":0.01', 'utf8');

    // The gate fails closed; recording refuses instead of zeroing history.
    expect((await gate.check(Date.now())).ok).toBe(false);
    expect(() => record({ taskId: 't1', inputTokens: 1, outputTokens: 1, usd: 0.01 })).toThrow(
      BudgetLedgerCorruptError,
    );
    // JSON-store specifics: the corrupt file was quarantined, not overwritten.
    const names = await readdir(dir);
    expect(names.some((n) => n.startsWith('budget_ledger.json.corrupt-'))).toBe(true);

    // Restart: a fresh ledger instance over the same path stays fail-closed
    // (the .corrupt marker) until a human inspects and removes it.
    const restarted = new JsonFileBudgetLedger(ledgerPath);
    expect(() => restarted.entries()).toThrow(BudgetLedgerCorruptError);

    // Human recovery: restore the quarantined history, remove the marker.
    const quarantined = names.find((n) => n.startsWith('budget_ledger.json.corrupt-'))!;
    const history = await readFile(join(dir, quarantined), 'utf8');
    expect(history).toContain('"usd":0.01'); // pre-corruption bytes preserved
    await writeFile(
      ledgerPath,
      JSON.stringify([
        { at: 1, usd: 0.01, tokens: 150, taskId: 't1', shipped: false },
        { at: 2, usd: 0.02, tokens: 250, taskId: 't1', shipped: false },
      ]),
      'utf8',
    );
    await rm(`${ledgerPath}.corrupt`, { force: true });
    expect(restarted.entries()).toHaveLength(2);
  });

  it('the daemon parks in budget_pause on a corrupt ledger and spends nothing', async () => {
    let executorCalls = 0;
    const countingExecutor: TaskExecutor = {
      executeTurn: async () => {
        executorCalls++;
        return { done: true, isReadOnly: true, mutatedFiles: [], toolCalls: [] };
      },
    };
    const rig = await makeRig({ executor: countingExecutor });
    const ledgerPath = join(rig.repo, '.omnexx', 'budget_ledger.json');
    const { gate, ledger } = buildDaemonBudgetGate({
      repoRoot: rig.repo,
      budget: GENEROUS_CAPS,
      ledgerPath,
    });
    const record = createUsageRecorder(ledger);
    record({ taskId: 'seed', inputTokens: 10, outputTokens: 10, usd: 0.01 });
    await writeFile(ledgerPath, 'not json at all', 'utf8');

    const taskId = rig.enqueue('budget-task');
    const daemon = rig.makeDaemon({ budget: gate });
    await daemon.start({ maxCycles: 1 });
    await rig.store.open();

    // Spend safety: the task was never claimed for work, the executor
    // (provider path) never ran, nothing shipped.
    expect(rig.store.getTask(taskId)?.status).toBe('QUEUED');
    expect(executorCalls).toBe(0);
    expect(rig.store.getDoneEntry('budget-task')).toBeNull();
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 1;');
    // Parked, not crashed: the daemon entered budget_pause for the cycle.
    expect(rig.transitions).toContain('budget_pause');
  });
});

// ---------------------------------------------------------------------------
// Stage 3: modified-file restoration on early failure
// ---------------------------------------------------------------------------

/**
 * Stage 3's revert-test proof backs up src files, reverts them to HEAD,
 * runs the tests unpatched, then restores. The historical bug: on the
 * early-failure path the restore only recreated MISSING files, leaving
 * modified src files reverted to HEAD with the backup deleted — the
 * implementation was destroyed and the repair loop could ship a gamed
 * test-only no-op. These tests pin byte-for-byte restoration on every
 * exit path: tautological early-fail, a throwing test run, added files,
 * and deleted files.
 */
describe('chaos: Stage 3 restoration', { timeout: 180_000 }, () => {
  async function stage3Repo(): Promise<string> {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'test'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(repo, 'src', 'old.ts'), 'export const old = 1;\n', 'utf8');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-qm', 'baseline']);
    return repo;
  }

  const testFile = (expected: number): string =>
    `import { expect, it } from 'vitest';\nimport { a } from '../src/a.js';\n\nit('has the value', () => {\n  expect(a).toBe(${expected});\n});\n`;

  it('tautological early failure restores the modified src file byte-for-byte', async () => {
    const repo = await stage3Repo();
    const implementation = 'export const a = 2;\n';
    await writeFile(join(repo, 'src', 'a.ts'), implementation, 'utf8');
    // Test expects the OLD value: it passes on unpatched src → early fail.
    await writeFile(join(repo, 'test', 'a.test.ts'), testFile(1), 'utf8');

    const pipeline = new VerificationPipeline({ runCommand: greenCommands });
    const diff = await pipeline.collectDiff(repo);
    const result = await pipeline.runStage3(repo, diff);

    expect(result.status).toBe('fail');
    const after = await readFile(join(repo, 'src', 'a.ts'), 'utf8');
    expect(after).toBe(implementation);
    expect(sha256(after)).toBe(sha256(implementation));
  });

  it('a throwing test run still restores the modified src file byte-for-byte', async () => {
    const repo = await stage3Repo();
    const implementation = 'export const a = 2;\n';
    await writeFile(join(repo, 'src', 'a.ts'), implementation, 'utf8');
    await writeFile(join(repo, 'test', 'a.test.ts'), testFile(2), 'utf8');

    const throwing: RunCommand = async () => {
      throw new Error('runner exploded');
    };
    const pipeline = new VerificationPipeline({ runCommand: throwing });
    const diff = await pipeline.collectDiff(repo);
    // The proof fails closed as a FAIL result (never a pass, never a
    // crash that skips restoration): the runner error is the diagnostic.
    const result = await pipeline.runStage3(repo, diff);
    expect(result.status).toBe('fail');
    expect(result.diagnostics.join(' ')).toContain('runner exploded');

    const after = await readFile(join(repo, 'src', 'a.ts'), 'utf8');
    expect(after).toBe(implementation);
    expect(sha256(after)).toBe(sha256(implementation));
  });

  it('an added src file survives the proof byte-for-byte', async () => {
    const repo = await stage3Repo();
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const added = 'export const fresh = 42;\n';
    await writeFile(join(repo, 'src', 'fresh.ts'), added, 'utf8');
    await writeFile(join(repo, 'test', 'a.test.ts'), testFile(2), 'utf8');

    const pipeline = new VerificationPipeline({ runCommand: greenCommands });
    const diff = await pipeline.collectDiff(repo);
    const result = await pipeline.runStage3(repo, diff);

    expect(result.status).toBe('pass');
    expect(await readFile(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    const after = await readFile(join(repo, 'src', 'fresh.ts'), 'utf8');
    expect(after).toBe(added);
    expect(sha256(after)).toBe(sha256(added));
  });

  it('a deleted src file stays deleted after the proof', async () => {
    const repo = await stage3Repo();
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    await rm(join(repo, 'src', 'old.ts'));
    await writeFile(join(repo, 'test', 'a.test.ts'), testFile(2), 'utf8');

    const pipeline = new VerificationPipeline({ runCommand: greenCommands });
    const diff = await pipeline.collectDiff(repo);
    const result = await pipeline.runStage3(repo, diff);

    expect(result.status).toBe('pass');
    expect(await readFile(join(repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    // The revert recreated old.ts from HEAD to run the proof; the restore
    // must re-apply the deletion, not resurrect the file.
    expect(existsSync(join(repo, 'src', 'old.ts'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

describe('chaos: crash recovery', { timeout: 240_000 }, () => {
  it('crash after branch push, before the outcome write: boot marks done branch-only, no duplicate PR', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('crash-ship-task');
    rig.store.popNextTask();
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const shippedSha = await rig.worktrees.commit(taskId, 'fix a');
    // The push landed; the daemon died before recording the outcome.
    await git(info.path, [
      'push',
      '-q',
      'origin',
      `${shippedSha}:refs/heads/omnexx/auto/${taskId}`,
    ]);
    rig.store.updateTaskStatus(taskId, 'VERIFYING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    const tipBefore = await rig.targetTip();

    const daemon = rig.makeDaemon();
    await daemon.boot();
    await stopDaemon(rig, daemon);

    const done = rig.store.getDoneEntry('crash-ship-task');
    expect(done).not.toBeNull();
    expect(done?.deliveryMode).toBe('auto:branch-only');
    expect(rig.store.getTask(taskId)).toBeNull();
    // No second ship attempt: target untouched, gh never asked to create.
    expect(await rig.targetTip()).toBe(tipBefore);
    expect(rig.ghCalls.filter((c) => c[1] === 'create')).toHaveLength(0);
    expect(existsSync(info.path)).toBe(false);
  });

  it('crash mid-implement with a stale lease: boot requeues and the task completes', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('crash-impl-stale');
    rig.store.popNextTask();
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    await writeFile(
      join(info.path, 'src', 'a.ts'),
      'export const a = 999; // half-written\n',
      'utf8',
    );
    rig.store.updateTaskStatus(taskId, 'IMPLEMENTING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    await sleep(10);

    const daemon = rig.makeDaemon({ staleLeaseMs: 0 });
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    expect(rig.store.getDoneEntry('crash-impl-stale')).not.toBeNull();
    expect(rig.store.getTombstone('crash-impl-stale')).toBeNull();
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
  });

  it('boot resets a diverged worktree to the journaled checkpoint tree', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('crash-impl-journal');
    rig.store.popNextTask();
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    // Journal a checkpoint the way the daemon does (index tree), then
    // diverge the index the way a crash after staging would.
    const checkpointContent = 'export const a = 5;\n';
    await writeFile(join(info.path, 'src', 'a.ts'), checkpointContent, 'utf8');
    await git(info.path, ['add', '-A']);
    const treeHash = (await git(info.path, ['write-tree'])).stdout.trim();
    rig.store.recordStep(taskId, { phase: 'implement', gitTreeHash: treeHash });
    rig.store.updateTaskStatus(taskId, 'IMPLEMENTING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    await writeFile(
      join(info.path, 'src', 'a.ts'),
      'export const a = 999; // half-written\n',
      'utf8',
    );
    await git(info.path, ['add', '-A']);

    // Fresh lease: boot's tree-hash reconciliation (not lease reclaim)
    // is the mechanism under test.
    const daemon = rig.makeDaemon();
    await expect(daemon.boot()).resolves.toBeUndefined();
    const after = await readFile(join(info.path, 'src', 'a.ts'), 'utf8');
    expect(after).toBe(checkpointContent);
    expect(sha256(after)).toBe(sha256(checkpointContent));
    await stopDaemon(rig, daemon);
  });

  it('after a journal reset, the daemon resumes and completes the task', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('crash-impl-resume');
    rig.store.popNextTask();
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 5;\n', 'utf8');
    await git(info.path, ['add', '-A']);
    const treeHash = (await git(info.path, ['write-tree'])).stdout.trim();
    rig.store.recordStep(taskId, { phase: 'implement', gitTreeHash: treeHash });
    rig.store.updateTaskStatus(taskId, 'IMPLEMENTING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    await writeFile(
      join(info.path, 'src', 'a.ts'),
      'export const a = 999; // half-written\n',
      'utf8',
    );
    await git(info.path, ['add', '-A']);

    const daemon = rig.makeDaemon();
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    // Reset alone is not recovery: the task must be resumed and finished,
    // not left sitting in IMPLEMENTING.
    expect(rig.store.getDoneEntry('crash-impl-resume')).not.toBeNull();
    expect(rig.store.getTombstone('crash-impl-resume')).toBeNull();
  });

  it('boot resets unstaged worktree divergence (executor writes are unstaged)', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('crash-impl-unstaged');
    rig.store.popNextTask();
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    const checkpointContent = 'export const a = 5;\n';
    await writeFile(join(info.path, 'src', 'a.ts'), checkpointContent, 'utf8');
    await git(info.path, ['add', '-A']);
    const treeHash = (await git(info.path, ['write-tree'])).stdout.trim();
    rig.store.recordStep(taskId, { phase: 'implement', gitTreeHash: treeHash });
    rig.store.updateTaskStatus(taskId, 'IMPLEMENTING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    // The realistic crash: the executor wrote files but never staged them.
    await writeFile(
      join(info.path, 'src', 'a.ts'),
      'export const a = 999; // half-written\n',
      'utf8',
    );

    const daemon = rig.makeDaemon();
    await expect(daemon.boot()).resolves.toBeUndefined();
    const after = await readFile(join(info.path, 'src', 'a.ts'), 'utf8');
    expect(after).toBe(checkpointContent);
    await stopDaemon(rig, daemon);
  });
});

// ---------------------------------------------------------------------------
// Pause / resume
// ---------------------------------------------------------------------------

describe('chaos: pause/resume via control file', { timeout: 240_000 }, () => {
  it('pause stops new work without tombstoning; resume continues it', async () => {
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let gateEntered = false;
    let task2Entered = false;
    const gatedExecutor: TaskExecutor = {
      executeTurn: async (task, plan) => {
        if (task.fingerprint === 'pause-task-1') {
          gateEntered = true;
          await gate;
        }
        if (task.fingerprint === 'pause-task-2') task2Entered = true;
        const wt = task.worktreePath;
        if (!wt) throw new Error('executor: no worktreePath on task');
        const srcRel = plan.filesToTouch[0]!;
        const testRel = plan.filesToTouch[1]!;
        const name = srcRel.replace(/^src\//, '').replace(/\.ts$/, '');
        await mkdir(join(wt, 'src'), { recursive: true });
        await writeFile(join(wt, srcRel), `export const ${name} = 2;\n`, 'utf8');
        await mkdir(join(wt, 'test'), { recursive: true });
        await writeFile(
          join(wt, testRel),
          `import { expect, it } from 'vitest';\nimport { ${name} } from '../src/${name}.js';\n\nit('has the bumped value', () => {\n  expect(${name}).toBe(2);\n  expect(${name}).toBeGreaterThan(0);\n});\n`,
          'utf8',
        );
        return { done: true, isReadOnly: false, mutatedFiles: [srcRel, testRel], toolCalls: [] };
      },
    };
    const rig = await makeRig({ executor: gatedExecutor });
    const controlPath = join(rig.repo, '.omnexx', 'daemon-control.json');
    const task1Id = rig.enqueue('pause-task-1');
    rig.enqueue('pause-task-2', ['src/f2.ts']);
    const daemon = rig.makeDaemon({ controlPath });
    const running = daemon.start();
    try {
      await waitFor('task 1 inside executor', () => gateEntered);
      writeDaemonControl(controlPath, 'pause');
      releaseGate();
      // Wait until task 1 settles (done under cycle-boundary pause, parked
      // under turn-boundary pause), then give a would-be task-2 cycle ample
      // time to betray itself: its executor entry is the tell. A pause that
      // is only polled at idle boundaries never stops task 2 here.
      await waitFor(
        'task 1 settled',
        () =>
          rig.store.getDoneEntry('pause-task-1') !== null ||
          rig.store.getTask(task1Id)?.status === 'PAUSED_BUDGET',
        60_000,
      );
      await sleep(6_000);
      expect(task2Entered).toBe(false);
      expect(rig.store.getTombstone('pause-task-1')).toBeNull();
      expect(rig.store.getTombstone('pause-task-2')).toBeNull();
      expect(rig.store.getDoneEntry('pause-task-2')).toBeNull();

      writeDaemonControl(controlPath, 'resume');
      await waitFor(
        'both tasks done after resume',
        () =>
          rig.store.getDoneEntry('pause-task-1') !== null &&
          rig.store.getDoneEntry('pause-task-2') !== null,
        60_000,
      );
      expect(rig.store.getTombstone('pause-task-1')).toBeNull();
      expect(rig.store.getTombstone('pause-task-2')).toBeNull();
    } finally {
      await daemon.stop().catch(() => undefined);
      await running.catch(() => undefined);
      await rig.store.open();
    }
  });
});

// ---------------------------------------------------------------------------
// Soak
// ---------------------------------------------------------------------------

describe('chaos: multi-task soak', { timeout: 300_000 }, () => {
  it('six tasks ship end-to-end with no leaked worktrees, tmp dirs, or ledger drift', async () => {
    const rig = await makeRig();
    // Dedicated TMPDIR so tmp-dir leak assertions are race-free.
    const soakTmp = await mkdtemp(join(tmpdir(), 'omnexx-soak-tmp-'));
    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = soakTmp;
    try {
      const ledgerPath = join(rig.repo, '.omnexx', 'budget_ledger.json');
      const { gate, ledger } = buildDaemonBudgetGate({
        repoRoot: rig.repo,
        budget: GENEROUS_CAPS,
        ledgerPath,
      });
      const record = createUsageRecorder(ledger);
      const daemon = rig.makeDaemon({ budget: gate });
      await daemon.boot();

      const N = 6;
      for (let i = 0; i < N; i++) {
        rig.enqueue(`soak-${i}`, [`src/f${i}.ts`]);
      }
      for (let i = 0; i < N; i++) {
        await daemon.runCycle();
        record({ taskId: `soak-${i}`, inputTokens: 100, outputTokens: 50, usd: 0.01 });
      }
      // One extra cycle on an empty queue: the daemon idles cleanly.
      await daemon.runCycle();
      await stopDaemon(rig, daemon);

      for (let i = 0; i < N; i++) {
        expect(rig.store.getDoneEntry(`soak-${i}`)).not.toBeNull();
        expect(await rig.targetFile(`src/f${i}.ts`)).toBe(`export const f${i} = 2;`);
      }
      expect(rig.store.listTasks()).toHaveLength(0);
      // Target advanced exactly once per task.
      const log = (await git(rig.bare, ['log', '--oneline', TARGET])).stdout.trim().split('\n');
      expect(log).toHaveLength(N + 1); // baseline + N daemon commits
      // No leaked worktrees: only the main checkout remains registered.
      const worktrees = (await git(rig.repo, ['worktree', 'list', '--porcelain'])).stdout;
      expect(worktrees.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1);
      // No leaked verification/health tmp dirs.
      const leftovers = (await readdir(soakTmp)).filter((n) =>
        /^(omnexx-verify-|omnexx-health-|omnexx-flake-|omnexx-revert-proof-)/.test(n),
      );
      expect(leftovers).toEqual([]);
      // Ledger totals match recorded spend exactly.
      const entries = ledger.entries();
      expect(entries).toHaveLength(N);
      expect(entries.reduce((s, e) => s + e.usd, 0)).toBeCloseTo(N * 0.01, 10);
      expect(entries.reduce((s, e) => s + e.tokens, 0)).toBe(N * 150);
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      await rm(soakTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
