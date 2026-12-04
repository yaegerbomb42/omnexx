/**
 * Stage 3 (Revert-Test Proof) restore discipline — regression tests for the
 * critical bug where the `finally` restored only MISSING files: on the
 * tautology early return (and on any throw), modified src files stayed
 * reverted to HEAD and the backup was deleted, destroying the
 * implementation so the repair loop could ship a gamed test-only fix.
 *
 * Every exit path — pass, tautology fail, timeout, throw — must leave the
 * worktree byte-identical to its pre-Stage-3 state.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../../src/git/git.js';
import type { RunCommand, RunCommandResult } from '../../../src/autonomous/ast-analysis.js';
import {
  VerificationPipeline,
  type VerificationTask,
} from '../../../src/autonomous/verification-pipeline.js';
import { tempRepo } from '../../support/tmp.js';

const ok = (): RunCommandResult => ({
  stdout: '',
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
const timedOut = (): RunCommandResult => ({
  stdout: '',
  stderr: '',
  exitCode: -1,
  timedOut: true,
  durationMs: 5,
});

const SRC_HEAD = `export const add = (a: number, b: number): number => a * b;\n`;
const SRC_PATCHED = `export const add = (a: number, b: number): number => a + b;\n`;
const TEST_HEAD = `import { expect, it } from 'vitest';
import { add } from '../src/adder.js';

it('adds', () => {
  expect(add(2, 3)).toBe(5);
});
`;

async function commitAll(dir: string, message: string): Promise<void> {
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', message]);
}

/** Repo at HEAD with the buggy adder; worktree carries the fix + a stronger test. */
async function patchedRepo(): Promise<string> {
  const repo = await tempRepo();
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, 'test'), { recursive: true });
  await writeFile(join(repo, 'src', 'adder.ts'), SRC_HEAD, 'utf8');
  await writeFile(join(repo, 'test', 'adder.test.ts'), TEST_HEAD, 'utf8');
  await commitAll(repo, 'baseline');
  await writeFile(join(repo, 'src', 'adder.ts'), SRC_PATCHED, 'utf8');
  await writeFile(
    join(repo, 'test', 'adder.test.ts'),
    TEST_HEAD.replace(
      'expect(add(2, 3)).toBe(5);',
      'expect(add(2, 3)).toBe(5);\n  expect(add(1, 1)).toBe(2);',
    ),
    'utf8',
  );
  return repo;
}

describe('Stage 3 restore discipline', () => {
  it('tautology FAIL leaves the implementation intact (the critical regression)', async () => {
    const repo = await patchedRepo();
    // Unpatched run passes → tautological → early-return FAIL path.
    const pipeline = new VerificationPipeline({ runCommand: async () => ok() });
    const diff = await pipeline.collectDiff(repo);
    const stage = await pipeline.runStage3(repo, diff);

    expect(stage.status).toBe('fail');
    expect(stage.details).toMatch(/without the src patch/);
    // The implementation must NOT be reverted to HEAD.
    expect(await readFile(join(repo, 'src', 'adder.ts'), 'utf8')).toBe(SRC_PATCHED);
  });

  it('a throwing test runner still restores every src file', async () => {
    const repo = await patchedRepo();
    const runCommand: RunCommand = async () => {
      throw new Error('runner exploded');
    };
    const pipeline = new VerificationPipeline({ runCommand });
    const diff = await pipeline.collectDiff(repo);
    const stage = await pipeline.runStage3(repo, diff);

    expect(stage.status).toBe('fail');
    expect(await readFile(join(repo, 'src', 'adder.ts'), 'utf8')).toBe(SRC_PATCHED);
  });

  it('an unpatched-run timeout is inconclusive FAIL, not proof — and restores', async () => {
    const repo = await patchedRepo();
    const pipeline = new VerificationPipeline({ runCommand: async () => timedOut() });
    const diff = await pipeline.collectDiff(repo);
    const stage = await pipeline.runStage3(repo, diff);

    expect(stage.status).toBe('fail');
    expect(stage.diagnostics.join(' ')).toMatch(/INCONCLUSIVE/);
    expect(await readFile(join(repo, 'src', 'adder.ts'), 'utf8')).toBe(SRC_PATCHED);
  });

  it('a deleted src file stays deleted after Stage 3 (revert must not resurrect it)', async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'test'), { recursive: true });
    await writeFile(join(repo, 'src', 'adder.ts'), SRC_HEAD, 'utf8');
    await writeFile(join(repo, 'src', 'dead.ts'), 'export const dead = 1;\n', 'utf8');
    await writeFile(join(repo, 'test', 'adder.test.ts'), TEST_HEAD, 'utf8');
    await commitAll(repo, 'baseline');
    // The change: fix adder, strengthen the test, delete dead.ts.
    await writeFile(join(repo, 'src', 'adder.ts'), SRC_PATCHED, 'utf8');
    await writeFile(
      join(repo, 'test', 'adder.test.ts'),
      TEST_HEAD.replace(
        'expect(add(2, 3)).toBe(5);',
        'expect(add(2, 3)).toBe(5);\n  expect(add(1, 1)).toBe(2);',
      ),
      'utf8',
    );
    await git(repo, ['rm', '-q', 'src/dead.ts']);
    let calls = 0;
    const pipeline = new VerificationPipeline({
      runCommand: async () => (++calls === 1 ? fail() : ok()),
    });
    const diff = await pipeline.collectDiff(repo);
    const stage = await pipeline.runStage3(repo, diff);

    expect(stage.status).toBe('pass');
    expect(existsSync(join(repo, 'src', 'dead.ts'))).toBe(false);
    expect(await readFile(join(repo, 'src', 'adder.ts'), 'utf8')).toBe(SRC_PATCHED);
  });

  it('a renamed src file round-trips: new path patched, old path absent', async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'test'), { recursive: true });
    // Multi-line so git's rename similarity stays above the 50% threshold.
    const oldSrc = `// arithmetic helpers\n\nexport const add = (a: number, b: number): number => a * b;\n\nexport const zero = 0;\n`;
    const newSrc = oldSrc.replace('a * b', 'a + b');
    await writeFile(join(repo, 'src', 'old.ts'), oldSrc, 'utf8');
    await writeFile(
      join(repo, 'test', 'adder.test.ts'),
      TEST_HEAD.replace('../src/adder.js', '../src/new.js'),
      'utf8',
    );
    await commitAll(repo, 'baseline');
    // Rename old.ts → new.ts with the fix applied, and strengthen the test.
    await git(repo, ['mv', 'src/old.ts', 'src/new.ts']);
    await writeFile(join(repo, 'src', 'new.ts'), newSrc, 'utf8');
    await writeFile(
      join(repo, 'test', 'adder.test.ts'),
      TEST_HEAD.replace('../src/adder.js', '../src/new.js').replace(
        'expect(add(2, 3)).toBe(5);',
        'expect(add(2, 3)).toBe(5);\n  expect(add(1, 1)).toBe(2);',
      ),
      'utf8',
    );
    let calls = 0;
    const pipeline = new VerificationPipeline({
      runCommand: async () => (++calls === 1 ? fail() : ok()),
    });
    const diff = await pipeline.collectDiff(repo);
    expect(diff.renames.get('src/new.ts')).toBe('src/old.ts');
    const stage = await pipeline.runStage3(repo, diff);

    expect(stage.status).toBe('pass');
    expect(await readFile(join(repo, 'src', 'new.ts'), 'utf8')).toBe(newSrc);
    expect(existsSync(join(repo, 'src', 'old.ts'))).toBe(false);
  });
});

describe('Stage 3 selection', () => {
  const fullStub = (stage3Outcomes: RunCommandResult[]): RunCommand => {
    let testRuns = 0;
    return async (_command, args, opts) => {
      if (args[0] === 'tsc') return ok();
      if (args[0] === 'eslint') return ok();
      if (args[0] === '--no-install') return fail(); // knip absent
      if (args[0] === 'vitest' && args.includes('--coverage')) {
        const out = args.find((a) => a.startsWith('--outputFile='))?.slice(13);
        if (out) {
          await writeFile(
            out,
            JSON.stringify({
              numTotalTests: 1,
              numPassedTests: 1,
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
      if (args[0] === 'vitest') {
        testRuns++;
        // 1st: Stage 2 related (pass); then Stage 3 unpatched/patched.
        return testRuns === 1 ? ok() : (stage3Outcomes[testRuns - 2] ?? ok());
      }
      return ok();
    };
  };

  it('runs Stage 3 for bugfix kinds (previously skipped)', async () => {
    const repo = await patchedRepo();
    const pipeline = new VerificationPipeline({ runCommand: fullStub([fail(), ok()]) });
    const task: VerificationTask = { id: 't-bug', title: 'fix add', kind: 'bugfix' };
    const result = await pipeline.verify(task, repo, {});

    expect(result.stages.find((s) => s.stage === 3)?.status).toBe('pass');
    expect(result.outcome).toBe('PASS');
  });

  it('forces Stage 3 in a repair round whose diff touches tests, even for feature kind', async () => {
    const repo = await patchedRepo();
    const task: VerificationTask = { id: 't-feat', title: 'feature', kind: 'feature' };
    const round0 = await new VerificationPipeline({
      runCommand: fullStub([fail(), ok()]),
    }).verify(task, repo, { repairRound: 0 });
    expect(round0.stages.find((s) => s.stage === 3)?.status).toBe('skipped');

    const round1 = await new VerificationPipeline({
      runCommand: fullStub([fail(), ok()]),
    }).verify(task, repo, { repairRound: 1 });
    expect(round1.stages.find((s) => s.stage === 3)?.status).toBe('pass');
  });
});
