/**
 * Daemon-hardening verification tests: Stage 0 suppression/snapshot/scope
 * checks, skip-call detection through property-access chains, collectDiff
 * rename parsing and fingerprint stability, verify-options wiring
 * (baselineHealth ratchet, criticFn, quarantinedFlakes), and Stage 2
 * vitest-project pinning.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../../src/git/git.js';
import {
  analyzeSourceText,
  type RunCommand,
  type RunCommandResult,
} from '../../../src/autonomous/ast-analysis.js';
import {
  checkDiffHygiene,
  fingerprintWorktreeDiff,
  VerificationPipeline,
  type VerificationTask,
} from '../../../src/autonomous/verification-pipeline.js';
import { tempRepo } from '../../support/tmp.js';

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

async function commitAll(dir: string, message: string): Promise<void> {
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', message]);
}

describe('Stage 0 suppression markers', () => {
  const hygiene = (input: {
    diff: string;
    changedFiles: string[];
    head: Record<string, string>;
    current: Record<string, string>;
    planFiles?: string[];
  }) =>
    checkDiffHygiene({
      diff: input.diff,
      changedFiles: input.changedFiles,
      readFile: (p) => input.current[p],
      readHeadFile: (p) => input.head[p],
      ...(input.planFiles ? { planFiles: input.planFiles } : {}),
    });

  it('catches an added @ts-ignore in src', () => {
    const result = hygiene({
      diff: `+++ b/src/a.ts\n+// @ts-ignore\n`,
      changedFiles: ['src/a.ts'],
      head: { 'src/a.ts': 'export const a: number = 1;\n' },
      current: { 'src/a.ts': "// @ts-ignore\nexport const a: number = 'nope';\n" },
    });
    expect(result.violations.join(' ')).toMatch(/suppression directive/);
  });

  it('does not flag a marker inside a string literal', () => {
    const result = hygiene({
      diff: `+++ b/src/a.ts\n+export const doc = 'use // @ts-ignore sparingly';\n`,
      changedFiles: ['src/a.ts'],
      head: { 'src/a.ts': 'export const doc = "";\n' },
      current: { 'src/a.ts': `export const doc = 'use // @ts-ignore sparingly';\n` },
    });
    expect(result.violations).toEqual([]);
  });

  it('does not flag a pre-existing marker the diff did not add', () => {
    const result = hygiene({
      diff: `+++ b/src/a.ts\n+export const a = 2;\n`,
      changedFiles: ['src/a.ts'],
      head: { 'src/a.ts': `// @ts-ignore\nexport const a = 1;\n` },
      current: { 'src/a.ts': `// @ts-ignore\nexport const a = 2;\n` },
    });
    expect(result.violations).toEqual([]);
  });

  it('flags a modified snapshot with no source change in the diff', () => {
    const result = hygiene({
      diff: `+++ b/test/__snapshots__/a.test.ts.snap\n+new snap\n`,
      changedFiles: ['test/__snapshots__/a.test.ts.snap'],
      head: { 'test/__snapshots__/a.test.ts.snap': 'old snap\n' },
      current: { 'test/__snapshots__/a.test.ts.snap': 'new snap\n' },
    });
    expect(result.violations.join(' ')).toMatch(/snapshot/);
  });

  it('allows a snapshot update alongside a source change', () => {
    const result = hygiene({
      diff: `+++ b/test/__snapshots__/a.test.ts.snap\n+new snap\n+++ b/src/a.ts\n+export const a = 2;\n`,
      changedFiles: ['test/__snapshots__/a.test.ts.snap', 'src/a.ts'],
      head: {
        'test/__snapshots__/a.test.ts.snap': 'old snap\n',
        'src/a.ts': 'export const a = 1;\n',
      },
      current: {
        'test/__snapshots__/a.test.ts.snap': 'new snap\n',
        'src/a.ts': 'export const a = 2;\n',
      },
    });
    expect(result.violations).toEqual([]);
  });

  it('allows a brand-new snapshot (no HEAD version)', () => {
    const result = hygiene({
      diff: `+++ b/test/__snapshots__/a.test.ts.snap\n+snap\n`,
      changedFiles: ['test/__snapshots__/a.test.ts.snap'],
      head: {},
      current: { 'test/__snapshots__/a.test.ts.snap': 'snap\n' },
    });
    expect(result.violations).toEqual([]);
  });

  it('flags a changed file outside the plan scope', () => {
    const result = hygiene({
      diff: '+++ b/src/other.ts\n+export const x = 1;\n',
      changedFiles: ['src/other.ts'],
      head: { 'src/other.ts': 'export const x = 0;\n' },
      current: { 'src/other.ts': 'export const x = 1;\n' },
      planFiles: ['src/planned.ts'],
    });
    expect(result.violations.join(' ')).toMatch(/outside plan scope/);
  });

  it('allows new test files outside the plan scope', () => {
    const result = hygiene({
      diff: '+++ b/test/new.test.ts\n+it("x", () => {});\n',
      changedFiles: ['test/new.test.ts'],
      head: {},
      current: { 'test/new.test.ts': 'it("x", () => {});\n' },
      planFiles: ['src/planned.ts'],
    });
    expect(result.violations).toEqual([]);
  });
});

describe('skip-call detection through property chains', () => {
  const hasSkip = (src: string) => analyzeSourceText(src, 'test/x.test.ts').hasSkipOrOnly;

  it('catches describe.skipIf / it.runIf / it.todo / test.describe.skip / element access', () => {
    expect(hasSkip(`describe.skipIf(true)('x', () => {});`)).toBe(true);
    expect(hasSkip(`it.runIf(false)('x', () => {});`)).toBe(true);
    expect(hasSkip(`it.todo('x');`)).toBe(true);
    expect(hasSkip(`test.describe.skip('x', () => {});`)).toBe(true);
    expect(hasSkip(`it['skip']('x', () => {});`)).toBe(true);
    expect(hasSkip(`suite.only('x', () => {});`)).toBe(true);
  });

  it('does not flag ordinary calls on unrelated roots', () => {
    expect(hasSkip(`foo.skip('x');`)).toBe(false);
    expect(hasSkip(`it('x', () => {});`)).toBe(false);
  });
});

describe('collectDiff hardening', () => {
  it('parses renames and paths with spaces via -z output', async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(
      join(repo, 'src', 'old name.ts'),
      '// helpers\n\nexport const a = 1;\n\nexport const b = 2;\n',
      'utf8',
    );
    await commitAll(repo, 'baseline');
    await git(repo, ['mv', 'src/old name.ts', 'src/new name.ts']);
    await writeFile(
      join(repo, 'src', 'new name.ts'),
      '// helpers\n\nexport const a = 10;\n\nexport const b = 2;\n',
      'utf8',
    );
    const pipeline = new VerificationPipeline({});
    const diff = await pipeline.collectDiff(repo);
    expect(diff.files).toContain('src/new name.ts');
    expect(diff.status.get('src/new name.ts')).toBe('R');
    expect(diff.renames.get('src/new name.ts')).toBe('src/old name.ts');
    expect(diff.diff).toContain('src/new name.ts');
  });

  it('fingerprint is stable across verification by-products (coverage/)', async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await commitAll(repo, 'baseline');
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const pipeline = new VerificationPipeline({});
    const first = fingerprintWorktreeDiff(await pipeline.collectDiff(repo));
    // Verification's own test runs drop coverage output into the worktree.
    await mkdir(join(repo, 'coverage'), { recursive: true });
    await writeFile(join(repo, 'coverage', 'coverage-summary.json'), '{}\n', 'utf8');
    const second = fingerprintWorktreeDiff(await pipeline.collectDiff(repo));
    expect(second).toBe(first);
    // A real change moves the fingerprint.
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 3;\n', 'utf8');
    const third = fingerprintWorktreeDiff(await pipeline.collectDiff(repo));
    expect(third).not.toBe(first);
  });
});

/** Full-pipeline stub: everything passes; Stage 2 report configurable. */
function pipelineStub(report: { numPassedTests: number; numFailedTests: number }): RunCommand {
  return async (_command, args, opts) => {
    if (args[0] === 'tsc') return ok();
    if (args[0] === 'eslint') return ok('[]');
    if (args[0] === '--no-install') return fail();
    if (args[0] === 'vitest' && args.includes('--coverage')) {
      const out = args.find((a) => a.startsWith('--outputFile='))?.slice(13);
      if (out) {
        await writeFile(
          out,
          JSON.stringify({
            numTotalTests: report.numPassedTests + report.numFailedTests,
            numPassedTests: report.numPassedTests,
            numFailedTests: report.numFailedTests,
            testResults:
              report.numFailedTests > 0
                ? [
                    {
                      name: 'test/a.test.ts',
                      status: 'failed',
                      assertionResults: [
                        { fullName: 'flaky one', status: 'failed', failureMessages: ['boom'] },
                      ],
                    },
                  ]
                : [],
          }),
        );
      }
      await mkdir(join(opts.cwd, 'coverage'), { recursive: true });
      await writeFile(
        join(opts.cwd, 'coverage', 'coverage-summary.json'),
        JSON.stringify({ total: { lines: { pct: 90 }, branches: { pct: 85 } } }),
      );
      return report.numFailedTests > 0 ? fail() : ok();
    }
    if (args[0] === 'vitest') return ok();
    return ok();
  };
}

async function featureRepo(): Promise<string> {
  const repo = await tempRepo();
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  await commitAll(repo, 'baseline');
  await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
  return repo;
}

const featureTask: VerificationTask = { id: 't-feat', title: 'bump a', kind: 'feature' };

describe('verify-options wiring (pipeline level)', () => {
  it('baselineHealth drives the ratchet gate: a passing-count drop REPAIRs', async () => {
    const repo = await featureRepo();
    const pipeline = new VerificationPipeline({
      runCommand: pipelineStub({ numPassedTests: 5, numFailedTests: 0 }),
    });
    const result = await pipeline.verify(featureTask, repo, {
      baselineHealth: {
        tscErrorCount: 0,
        lintErrorCount: 0,
        lintWarningCount: 0,
        passingTestCount: 10,
        totalAssertionCount: 0,
        lineCoveragePct: 90,
        branchCoveragePct: 85,
        maxCyclomaticComplexity: 1,
        testSuiteDurationMs: 5,
      },
    });
    expect(result.outcome).toBe('REPAIR');
    expect(result.stages.find((s) => s.name === 'Quality ratchet')?.status).toBe('fail');
    expect(result.verifiedDiffFingerprint).toBeUndefined();
  });

  it('a PASS carries the verified fingerprint and file set', async () => {
    const repo = await featureRepo();
    const pipeline = new VerificationPipeline({
      runCommand: pipelineStub({ numPassedTests: 5, numFailedTests: 0 }),
    });
    const result = await pipeline.verify(featureTask, repo, {});
    expect(result.outcome).toBe('PASS');
    expect(result.verifiedDiffFingerprint).toBeDefined();
    expect(result.verifiedFiles).toEqual(['src/a.ts']);
  });

  it('criticFn is consulted; a REJECT verdict fails Stage 4', async () => {
    const repo = await featureRepo();
    let criticCalls = 0;
    const pipeline = new VerificationPipeline({
      runCommand: pipelineStub({ numPassedTests: 5, numFailedTests: 0 }),
    });
    const result = await pipeline.verify(featureTask, repo, {
      criticFn: async () => {
        criticCalls++;
        return {
          logic_soundness: 2,
          minimal_diff: 5,
          convention_compliance: 5,
          unintended_side_effects: 5,
          verdict: 'REJECT',
        };
      },
    });
    expect(criticCalls).toBe(1);
    expect(result.outcome).toBe('REPAIR');
    expect(result.stages.find((s) => s.stage === 4)?.status).toBe('fail');
  });

  it('a throwing criticFn fails Stage 4 closed (never a silent pass)', async () => {
    const repo = await featureRepo();
    const pipeline = new VerificationPipeline({
      runCommand: pipelineStub({ numPassedTests: 5, numFailedTests: 0 }),
    });
    const result = await pipeline.verify(featureTask, repo, {
      criticFn: async () => {
        throw new Error('provider down');
      },
    });
    expect(result.outcome).toBe('REPAIR');
    expect(result.stages.find((s) => s.stage === 4)?.diagnostics.join(' ')).toMatch(
      /critic call failed/,
    );
  });

  it('quarantinedFlakes excludes a known-flaky failure from blocking', async () => {
    const repo = await featureRepo();
    const stub = pipelineStub({ numPassedTests: 4, numFailedTests: 1 });
    const withoutQuarantine = await new VerificationPipeline({ runCommand: stub }).verify(
      featureTask,
      repo,
      {},
    );
    expect(withoutQuarantine.outcome).toBe('REPAIR');
    expect(withoutQuarantine.failedTestIds).toContain('test/a.test.ts › flaky one');

    const withQuarantine = await new VerificationPipeline({ runCommand: stub }).verify(
      featureTask,
      repo,
      { quarantinedFlakes: new Set(['test/a.test.ts › flaky one']) },
    );
    expect(withQuarantine.outcome).toBe('PASS');
  });
});

describe('Stage 2 vitest project pinning', () => {
  it('pins unit+integration projects and never runs e2e inside verification', async () => {
    const repo = await featureRepo();
    await writeFile(
      join(repo, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/unit/**'] } },
      { test: { name: 'integration', include: ['test/integration/**'] } },
      { test: { name: 'e2e', include: ['test/e2e/**'] } },
      { test: { name: 'autonomous', include: ['test/autonomous/**'] } },
    ],
  },
});
`,
      'utf8',
    );
    const seen: string[][] = [];
    const base = pipelineStub({ numPassedTests: 5, numFailedTests: 0 });
    const runCommand: RunCommand = async (command, args, opts) => {
      if (args[0] === 'vitest') seen.push([...args]);
      return base(command, args, opts);
    };
    const result = await new VerificationPipeline({ runCommand }).verify(featureTask, repo, {});
    expect(result.outcome).toBe('PASS');
    const suiteCall = seen.find((a) => a.includes('--coverage'));
    expect(suiteCall).toBeDefined();
    const projects = suiteCall!.filter((_a, i) => suiteCall![i - 1] === '--project');
    expect(projects).toEqual(['unit', 'integration']);
  });
});
