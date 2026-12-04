/**
 * Daemon-level hardening tests (verification/shipping/supervision fixes):
 * verify-options wiring through the production path, the verify→ship TOCTOU
 * re-verify, ship-phase crash idempotency, moved-target rebase + re-verify
 * (and PR fallback on conflict), boot reconciliation with a pruned journal
 * tree, baseline fail-closed requeue/quarantine, and the macro-audit
 * cadence.
 *
 * Rig: real store, real WorktreeManager, real ShippingController pushing to
 * a local bare remote; planner/executor are stubs; the verifier is the real
 * VerificationPipeline with a stubbed command runner.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../../src/git/git.js';
import { workingTreeHash } from '../../../src/git/repo.js';
import type { RunCommand, RunCommandResult } from '../../../src/autonomous/ast-analysis.js';
import {
  AutonomousDaemon,
  type ArchitectPlanner,
  type TaskExecutor,
} from '../../../src/autonomous/daemon.js';
import { BaselineCaptureError, QualityRatchet } from '../../../src/autonomous/quality-ratchet.js';
import { ShippingController } from '../../../src/autonomous/shipping.js';
import { AutonomousStateStore } from '../../../src/autonomous/state-store.js';
import {
  VerificationPipeline,
  type CriticFn,
  type VerificationOptions,
  type VerificationResult,
  type VerificationTask,
} from '../../../src/autonomous/verification-pipeline.js';
import { FlakeIsolationController } from '../../../src/autonomous/flake-detector.js';
import { WorktreeManager } from '../../../src/autonomous/worktree-manager.js';
import { tempDir, tempRepo } from '../../support/tmp.js';

const TARGET = 'omnexx/auto-main';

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
 * Command stub: tsc/eslint pass; vitest writes a green report + coverage.
 * Non-coverage vitest runs (Stage 2 related / Stage 3 revert proof) pass
 * iff the test's expected value matches the src value — so Stage 3's
 * unpatched run genuinely fails and the patched run passes.
 */
const greenCommands: RunCommand = async (_command, args, opts) => {
  if (args[0] === 'tsc') return ok();
  if (args[0] === 'eslint') return ok('[]');
  if (args[0] === '--no-install') return fail(); // knip absent
  if (args[0] === 'vitest') {
    const out = args.find((a) => a.startsWith('--outputFile='))?.slice(13);
    if (out) {
      await writeFile(
        out,
        JSON.stringify({ numTotalTests: 5, numPassedTests: 5, numFailedTests: 0, testResults: [] }),
      );
    }
    if (args.includes('--coverage')) {
      await mkdir(join(opts.cwd, 'coverage'), { recursive: true });
      await writeFile(
        join(opts.cwd, 'coverage', 'coverage-summary.json'),
        JSON.stringify({ total: { lines: { pct: 90 }, branches: { pct: 85 } } }),
      );
      return ok();
    }
    try {
      const src = await readFile(join(opts.cwd, 'src', 'a.ts'), 'utf8');
      const test = await readFile(join(opts.cwd, 'test', 'a.test.ts'), 'utf8');
      const srcValue = /a = (\d+)/.exec(src)?.[1];
      const expected = /toBe\((\d+)\)/.exec(test)?.[1];
      return srcValue !== undefined && srcValue === expected ? ok() : fail();
    } catch {
      return ok();
    }
  }
  return ok();
};

class SpyVerifier extends VerificationPipeline {
  readonly calls: { task: VerificationTask; options: VerificationOptions }[] = [];
  onVerify: ((callIndex: number, worktree: string) => Promise<void>) | undefined;

  override async verify(
    task: VerificationTask,
    worktree: string,
    options: VerificationOptions = {},
  ): Promise<VerificationResult> {
    const index = this.calls.length;
    this.calls.push({ task, options });
    const result = await super.verify(task, worktree, options);
    if (this.onVerify) await this.onVerify(index, worktree);
    return result;
  }
}

interface Rig {
  repo: string;
  bare: string;
  store: AutonomousStateStore;
  worktrees: WorktreeManager;
  verifier: SpyVerifier;
  ghCalls: string[][];
  makeDaemon: (
    extra?: Partial<ConstructorParameters<typeof AutonomousDaemon>[0]>,
  ) => AutonomousDaemon;
  enqueue: (fingerprint: string) => string;
  targetTip: () => Promise<string>;
  targetFile: (path: string) => Promise<string>;
  advanceTarget: (path: string, content: string) => Promise<void>;
}

async function makeRig(
  opts: {
    qualityRatchet?: QualityRatchet;
    commands?: RunCommand;
    baselineFiles?: Record<string, string>;
  } = {},
): Promise<Rig> {
  const repo = await tempRepo();
  const bare = join(await tempDir('omnexx-bare-'), 'remote.git');
  await git(bare.replace(/\/remote\.git$/, ''), ['init', '--bare', '-q', bare]);
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  for (const [path, content] of Object.entries(opts.baselineFiles ?? {})) {
    await mkdir(join(repo, path, '..'), { recursive: true });
    await writeFile(join(repo, path), content, 'utf8');
  }
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'baseline']);
  await git(repo, ['branch', TARGET]);
  await git(repo, ['remote', 'add', 'origin', bare]);
  await git(repo, ['push', '-q', 'origin', 'main', TARGET]);

  // File-backed (not :memory:): the daemon closes the store on stop, and
  // the tests reopen it to assert post-stop state.
  const store = new AutonomousStateStore({ repoRoot: repo });
  await store.open();
  const worktrees = new WorktreeManager({ repoRoot: repo });
  const commands = opts.commands ?? greenCommands;
  const verifier = new SpyVerifier({ runCommand: commands });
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
    plan: async () => ({
      filesToTouch: ['src/a.ts', 'test/a.test.ts'],
      verificationCommand: 'true',
      subSteps: ['increment a and prove it with a test'],
      summary: 'bump a',
    }),
  };
  // Per-task record of the value this task already produced, so a
  // post-rebase confirmation round (same task, change already applied)
  // finishes without re-applying — while a fresh task whose base happens
  // to contain an identical earlier fix still does its own bump.
  const producedByTask = new Map<string, number>();
  const executor: TaskExecutor = {
    executeTurn: async (task) => {
      const wt = task.worktreePath;
      if (!wt) throw new Error('executor: no worktreePath on task');
      const current = await readFile(join(wt, 'src', 'a.ts'), 'utf8');
      const currentValue = Number(/a = (\d+)/.exec(current)?.[1] ?? '1');
      if (producedByTask.get(task.taskId) === currentValue) {
        return { done: true, isReadOnly: true, mutatedFiles: [], toolCalls: [] };
      }
      const next = currentValue + 1;
      producedByTask.set(task.taskId, next);
      await writeFile(join(wt, 'src', 'a.ts'), `export const a = ${next};\n`, 'utf8');
      await mkdir(join(wt, 'test'), { recursive: true });
      await writeFile(
        join(wt, 'test', 'a.test.ts'),
        `import { expect, it } from 'vitest';\nimport { a } from '../src/a.js';\n\nit('has the bumped value', () => {\n  expect(a).toBe(${next});\n  expect(a).toBeGreaterThan(0);\n});\n`,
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
  const criticFn: CriticFn = async () => ({
    logic_soundness: 5,
    minimal_diff: 5,
    convention_compliance: 5,
    unintended_side_effects: 5,
    verdict: 'APPROVE',
  });
  const qualityRatchet = opts.qualityRatchet ?? new QualityRatchet({ runCommand: commands });

  const makeDaemon: Rig['makeDaemon'] = (extra) =>
    new AutonomousDaemon({
      repoRoot: repo,
      store,
      planner,
      executor,
      verifier,
      shipper,
      worktrees,
      qualityRatchet,
      criticFn,
      targetBranch: TARGET,
      idleSleepBaseMs: 10,
      idleSleepMaxMs: 10,
      headPollMs: 3_600_000,
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
      ...extra,
    });

  const enqueue = (fingerprint: string): string =>
    store.enqueueTask({
      fingerprint,
      sourceCollector: 'test-runner',
      priorityScore: 1,
      targetFiles: ['src/a.ts'],
      findingPayload: { kind: 'failing-test' },
    }).taskId;

  const targetTip = async (): Promise<string> =>
    (await git(bare, ['rev-parse', TARGET])).stdout.trim();
  const targetFile = async (path: string): Promise<string> =>
    (await git(bare, ['show', `${TARGET}:${path}`])).stdout;
  const advanceTarget = async (path: string, content: string): Promise<void> => {
    const clone = await tempDir('omnexx-clone-');
    await git(clone, ['clone', '-q', bare, '.']);
    await git(clone, ['config', 'user.name', 'Omnexx Test']);
    await git(clone, ['config', 'user.email', 'test@omnexx.invalid']);
    await git(clone, ['checkout', '-q', TARGET]);
    await mkdir(join(clone, 'src'), { recursive: true });
    await writeFile(join(clone, path), content, 'utf8');
    await git(clone, ['add', '-A']);
    await git(clone, ['commit', '-qm', 'advance target']);
    await git(clone, ['push', '-q', 'origin', TARGET]);
  };

  return {
    repo,
    bare,
    store,
    worktrees,
    verifier,
    ghCalls,
    makeDaemon,
    enqueue,
    targetTip,
    targetFile,
    advanceTarget,
  };
}

/** Stop the daemon (which closes the store) and reopen the store for assertions. */
const stopDaemon = async (rig: Rig, daemon: AutonomousDaemon): Promise<void> => {
  await daemon.stop();
  await rig.store.open();
};

/** Done tasks leave the queue: assert via the done-set. */
const expectDone = (rig: Rig, fingerprint: string): void => {
  expect(rig.store.getDoneEntry(fingerprint)).not.toBeNull();
};
/** Quarantined tasks are tombstoned and leave the queue. */
const expectQuarantined = (rig: Rig, fingerprint: string): void => {
  expect(rig.store.getTombstone(fingerprint)).not.toBeNull();
};

describe('daemon verify-options wiring + happy-path ship', { timeout: 90_000 }, () => {
  it('passes baselineHealth/criticFn/quarantinedFlakes/planFiles/recentBlobHistory to verify, ships Tier 1', async () => {
    const rig = await makeRig();
    // Seed: a quarantined flake and a done entry with a target blob hash.
    rig.store.recordFlakyTest('test/a.test.ts › flaky one', 0.5);
    const prior = rig.enqueue('prior-task');
    // Real blob hash: boot step 6 prunes done entries whose blobs moved.
    const realBlob = (
      await git(rig.repo, ['rev-parse', `${await rig.targetTip()}:src/a.ts`])
    ).stdout.trim();
    rig.store.markDone(prior, {
      shippedCommitSha: await rig.targetTip(),
      deliveryMode: 'auto',
      targetBlobHashes: { 'src/a.ts': realBlob },
    });

    const taskId = rig.enqueue('bump-a');
    const daemon = rig.makeDaemon();
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    expectDone(rig, 'bump-a');
    expect(rig.store.getTask(taskId)).toBeNull();
    expect(rig.verifier.calls).toHaveLength(1);
    const options = rig.verifier.calls[0]!.options;
    expect(options.baselineHealth?.passingTestCount).toBe(5);
    expect(options.criticFn).toBeDefined();
    expect([...(options.quarantinedFlakes ?? [])]).toContain('test/a.test.ts › flaky one');
    expect(options.planFiles).toEqual(['src/a.ts', 'test/a.test.ts']);
    expect(options.recentBlobHistory).toContain(realBlob);
    expect(options.durationHistory?.length).toBeGreaterThan(0);

    // Tier 1 FF: the target branch on the remote carries the fix.
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
    // Ship outcome was recorded at push and cleared by markDone.
    expect(rig.store.getShipOutcome(taskId)).toBeNull();
    // Worktree destroyed after ship.
    expect(existsSync(rig.worktrees.pathFor(taskId))).toBe(false);
  });
});

describe('verify→ship TOCTOU', { timeout: 90_000 }, () => {
  it('re-verifies when the worktree drifts after a PASS, then ships the drifted content', async () => {
    const rig = await makeRig();
    rig.verifier.onVerify = async (index, worktree) => {
      if (index === 0) {
        // Drift: something changed the verified file after PASS.
        await writeFile(join(worktree, 'src', 'a.ts'), 'export const a = 2; // drifted\n', 'utf8');
      }
    };
    rig.enqueue('drift-task');
    const daemon = rig.makeDaemon();
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    expectDone(rig, 'drift-task');
    expect(rig.verifier.calls.length).toBeGreaterThanOrEqual(2);
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2; // drifted');
  });
});

describe('ship-phase crash idempotency', { timeout: 90_000 }, () => {
  it('boot reconciles a VERIFYING task with a recorded ship outcome — no duplicate ship, no quarantine', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('crash-task');
    const popped = rig.store.popNextTask()!;
    expect(popped.taskId).toBe(taskId);

    // Simulate: worktree created, fix committed, Tier-1 push landed, ship
    // outcome recorded — then the daemon died before learn/markDone.
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const shippedSha = await rig.worktrees.commit(taskId, 'fix a', ['src/a.ts']);
    await git(info.path, ['push', '-q', 'origin', `${shippedSha}:refs/heads/${TARGET}`]);
    rig.store.updateTaskStatus(taskId, 'VERIFYING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    rig.store.recordShipOutcome(taskId, {
      outcome: 'merged',
      tier: 1,
      branch: TARGET,
      shippedCommitSha: shippedSha,
      deliveryMode: 'auto',
    });
    const tipBefore = await rig.targetTip();

    const daemon = rig.makeDaemon();
    await daemon.boot();
    await stopDaemon(rig, daemon);

    expectDone(rig, 'crash-task');
    expect(rig.store.getTask(taskId)).toBeNull();
    // No second ship: target unchanged, gh never asked to create a PR.
    expect(await rig.targetTip()).toBe(tipBefore);
    expect(rig.ghCalls.filter((c) => c[1] === 'create')).toHaveLength(0);
    expect(existsSync(info.path)).toBe(false);
  });
});

describe('moved target', { timeout: 90_000 }, () => {
  it('rebases and re-verifies when the target advances mid-task, then ships FF', async () => {
    const rig = await makeRig();
    rig.verifier.onVerify = async (index) => {
      if (index === 0) {
        // Target moves (different file) between verify and ship.
        await rig.advanceTarget('src/b.ts', 'export const b = 1;\n');
      }
    };
    rig.enqueue('moved-task');
    const daemon = rig.makeDaemon();
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    expectDone(rig, 'moved-task');
    expect(rig.verifier.calls.length).toBeGreaterThanOrEqual(2);
    // Both the target advance and the task fix are on the target branch.
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
    expect(await rig.targetFile('src/b.ts')).toBe('export const b = 1;');
  });

  it('falls back to a PR when the rebase conflicts (target stays untouched by the task)', async () => {
    const rig = await makeRig();
    rig.verifier.onVerify = async (index) => {
      if (index === 0) {
        // Target moves with a conflicting edit to the same line.
        await rig.advanceTarget('src/a.ts', 'export const a = 99;\n');
      }
    };
    rig.enqueue('conflict-task');
    const daemon = rig.makeDaemon();
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    expectDone(rig, 'conflict-task');
    // The task did NOT land on the target; it went to a PR instead.
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 99;');
    expect(rig.ghCalls.some((c) => c[0] === 'pr' && c[1] === 'create')).toBe(true);
  });
});

describe('boot reconciliation', { timeout: 90_000 }, () => {
  it('requeues (does not brick) when the journal tree was pruned', async () => {
    const rig = await makeRig();
    const taskId = rig.enqueue('pruned-tree-task');
    rig.store.popNextTask();
    const baseSha = await rig.targetTip();
    const info = await rig.worktrees.create(taskId, baseSha);
    // Journal a tree hash with production (stageTree) semantics, then prune
    // the object so resetToCheckpoint throws. The stageTree object is
    // unreferenced (throwaway index, no wip ref pinned it), so gc prunes it.
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 7;\n', 'utf8');
    const treeHash = await workingTreeHash(info.path, baseSha);
    rig.store.recordStep(taskId, { phase: 'implement', gitTreeHash: treeHash });
    rig.store.updateTaskStatus(taskId, 'IMPLEMENTING', {
      worktreePath: info.path,
      baseCommitSha: baseSha,
    });
    // Diverge the worktree from the journaled tree and prune the tree object.
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 8;\n', 'utf8');
    await git(rig.repo, ['reflog', 'expire', '--expire=now', '--all']);
    await git(rig.repo, ['gc', '--prune=now', '-q']);
    // Premise check: the journaled tree is really gone.
    const probe = await git(rig.repo, ['cat-file', '-e', treeHash], { allowFailure: true });
    expect(probe.exitCode).not.toBe(0);

    const daemon = rig.makeDaemon();
    await expect(daemon.boot()).resolves.toBeUndefined();
    await stopDaemon(rig, daemon);

    expect(rig.store.getTask(taskId)?.status).toBe('QUEUED');
  });

  it('sweeps a worktree whose task no longer exists', async () => {
    const rig = await makeRig();
    const orphanId = 'task-orphan-0001';
    const info = await rig.worktrees.create(orphanId, await rig.targetTip());
    expect(existsSync(info.path)).toBe(true);

    const daemon = rig.makeDaemon();
    await daemon.boot();
    await stopDaemon(rig, daemon);

    expect(existsSync(info.path)).toBe(false);
  });
});

describe('baseline capture fails closed', { timeout: 90_000 }, () => {
  it('requeues on BaselineCaptureError, quarantines after 3 attempts', async () => {
    const failingRatchet = new QualityRatchet({
      runCommand: async (_command, args) => {
        if (args[0] === 'vitest') return ok('not a json report');
        if (args[0] === 'eslint') return ok('[]');
        return ok();
      },
    });
    const rig = await makeRig({ qualityRatchet: failingRatchet });
    const taskId = rig.enqueue('baseline-task');
    const daemon = rig.makeDaemon();
    await daemon.boot();
    await daemon.runCycle();
    expect(rig.store.getTask(taskId)?.status).toBe('QUEUED');
    expect(rig.store.getTask(taskId)?.attemptCount).toBe(1);

    await daemon.runCycle();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    expectQuarantined(rig, 'baseline-task');
    expect(rig.store.getTask(taskId)).toBeNull();
  });

  it('BaselineCaptureError is the thrown type for an unparsable report', async () => {
    const ratchet = new QualityRatchet({
      runCommand: async (_command, args) => {
        if (args[0] === 'vitest') return ok('garbage');
        if (args[0] === 'eslint') return ok('[]');
        return ok();
      },
    });
    const repo = await tempRepo();
    await expect(ratchet.captureBaseline(repo)).rejects.toBeInstanceOf(BaselineCaptureError);
  });
});

describe('macro-audit cadence', { timeout: 90_000 }, () => {
  it('fires runMacroAudit after every N ships', async () => {
    const rig = await makeRig();
    let audits = 0;
    const ratchet = new QualityRatchet({ runCommand: greenCommands });
    const original = ratchet.runMacroAudit.bind(ratchet);
    ratchet.runMacroAudit = async (opts) => {
      audits++;
      return original(opts);
    };
    const daemon = rig.makeDaemon({ qualityRatchet: ratchet, macroAuditEveryShips: 2 });
    rig.enqueue('audit-task-1');
    rig.enqueue('audit-task-2');
    await daemon.boot();
    await daemon.runCycle();
    expect(audits).toBe(0);
    await daemon.runCycle();
    await stopDaemon(rig, daemon);
    expect(audits).toBe(1);
  });
});

/**
 * Full-suite stub whose report always fails one unrelated test
 * (`test/flaky.test.ts › is flaky`, absolute path like real vitest).
 * Everything else behaves like greenCommands.
 */
const flakyCommands: RunCommand = async (command, args, opts) => {
  if (args[0] === 'vitest' && args.includes('--coverage')) {
    const out = args.find((a) => a.startsWith('--outputFile='))?.slice(13);
    if (out) {
      await writeFile(
        out,
        JSON.stringify({
          numTotalTests: 5,
          numPassedTests: 4,
          numFailedTests: 1,
          testResults: [
            {
              name: join(opts.cwd, 'test', 'flaky.test.ts'),
              assertionResults: [{ status: 'failed', fullName: 'is flaky', title: 'is flaky' }],
            },
          ],
        }),
      );
    }
    await mkdir(join(opts.cwd, 'coverage'), { recursive: true });
    await writeFile(
      join(opts.cwd, 'coverage', 'coverage-summary.json'),
      JSON.stringify({ total: { lines: { pct: 90 }, branches: { pct: 85 } } }),
    );
    return fail();
  }
  return greenCommands(command, args, opts);
};

/**
 * The isolation controller fails closed when the clean worktree has no
 * node_modules/vitest; WorktreeManager links the repo's node_modules into
 * worktrees, so give the temp rig repo the real one.
 */
const symlinkNodeModules = async (repo: string): Promise<void> => {
  const { symlink } = await import('node:fs/promises');
  await symlink(join(process.cwd(), 'node_modules'), join(repo, 'node_modules'), 'dir');
};

const FLAKE_BASELINE = {
  'test/flaky.test.ts':
    "import { expect, it } from 'vitest';\n\nit('is flaky', () => {\n  expect(Math.random()).toBeGreaterThan(0);\n});\n",
};

describe('flake isolation wiring', { timeout: 90_000 }, () => {
  it('reclassifies a pre-existing flake, re-verifies, and ships', async () => {
    const rig = await makeRig({ commands: flakyCommands, baselineFiles: FLAKE_BASELINE });
    await symlinkNodeModules(rig.repo);
    // Isolation stub: the test fails on the clean base worktree too.
    const flakeController = new FlakeIsolationController({
      runCommand: async (_command, _args, opts) =>
        opts.cwd.includes('task-flake-') ? fail() : ok(),
    });
    const taskId = rig.enqueue('flake-task');
    const daemon = rig.makeDaemon({ flakeController });
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    // The flake was quarantined, a remediation task enqueued, and the
    // original task shipped after the re-verify.
    const flake = rig.store
      .getFlakyTests()
      .find((f) => f.testId === 'test/flaky.test.ts › is flaky');
    expect(flake?.quarantinedAtMs).not.toBeNull();
    expect(
      rig.store.getTaskByFingerprint('flake-remediation:test/flaky.test.ts › is flaky'),
    ).not.toBeNull();
    expectDone(rig, 'flake-task');
    expect(rig.store.getTask(taskId)).toBeNull();
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 2;');
    // Two verify calls: the blocked one and the post-quarantine re-verify.
    expect(rig.verifier.calls.length).toBe(2);
    expect([...(rig.verifier.calls[1]!.options.quarantinedFlakes ?? [])]).toContain(
      'test/flaky.test.ts › is flaky',
    );
  });

  it('keeps the failure when isolation passes on clean HEAD (real regression)', async () => {
    const rig = await makeRig({ commands: flakyCommands, baselineFiles: FLAKE_BASELINE });
    await symlinkNodeModules(rig.repo);
    // Isolation stub: the test passes 3/3 on clean HEAD → real regression.
    const flakeController = new FlakeIsolationController({
      runCommand: async () => ok(),
    });
    rig.enqueue('regression-task');
    const daemon = rig.makeDaemon({ flakeController });
    await daemon.boot();
    await daemon.runCycle();
    await stopDaemon(rig, daemon);

    // No quarantine, no ship: the task burned its repair rounds and was
    // quarantined as verify_failed.
    const flake = rig.store
      .getFlakyTests()
      .find((f) => f.testId === 'test/flaky.test.ts › is flaky');
    expect(flake?.quarantinedAtMs ?? null).toBeNull();
    expectQuarantined(rig, 'regression-task');
    expect(await rig.targetFile('src/a.ts')).toBe('export const a = 1;');
  });
});
