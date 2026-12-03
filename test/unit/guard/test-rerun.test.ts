import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateSchema, type GateConfig } from '../../../src/config/schema.js';
import type { ExecResult, Executor } from '../../../src/core/exec.js';
import { TestRerunGuard, workingTreeHash } from '../../../src/guard/test-rerun.js';
import { runGate, type GateResult, type GateRunContext } from '../../../src/verify/gates.js';
import { tempDir, tempRepo } from '../../support/tmp.js';

const failingResult = (over: Partial<GateResult> = {}): GateResult => ({
  name: 'test',
  level: 'must-pass',
  exitCode: 1,
  timedOut: false,
  durationMs: 5,
  failures: [{ id: 'a > b', message: 'expected 1 to be 2' }],
  structured: true,
  logFile: '/tmp/gate.log',
  ...over,
});

describe('TestRerunGuard', () => {
  it('hits only for the recorded tree hash and counts short-circuits', () => {
    const guard = new TestRerunGuard();
    const key = guard.key('run-1', 'npx  vitest   run');
    guard.record(key, 'hash-a', 'sig', failingResult());
    expect(guard.lookup(key, 'hash-b')).toBeUndefined();
    expect(guard.lookup(key, 'hash-a')?.shortCircuits).toBe(1);
    expect(guard.lookup(key, 'hash-a')?.shortCircuits).toBe(2);
    // Whitespace-normalized commands share a key; scopes do not.
    expect(guard.key('run-1', ' npx vitest run ')).toBe(key);
    expect(guard.key('run-2', 'npx vitest run')).not.toBe(key);
  });

  it('clear forgets a recorded failure', () => {
    const guard = new TestRerunGuard();
    const key = guard.key('run-1', 'pytest -q');
    guard.record(key, 'h', 'sig', failingResult());
    guard.clear(key);
    expect(guard.lookup(key, 'h')).toBeUndefined();
  });
});

const TAP_FAIL = ['TAP version 13', 'not ok 1 - adds', 'ok 2 - subtracts', '1..2'].join('\n');
const TAP_PASS = ['TAP version 13', 'ok 1 - adds', 'ok 2 - subtracts', '1..2'].join('\n');

function countingExec(
  runs: { output: string; exitCode: number }[],
): { exec: Executor; calls: () => number; commands: string[] } {
  let i = 0;
  const commands: string[] = [];
  const exec: Executor = (command) => {
    commands.push(command);
    const run = runs[Math.min(i++, runs.length - 1)] ?? { output: '', exitCode: 0 };
    const result: ExecResult = {
      exitCode: run.exitCode,
      timedOut: false,
      output: run.output,
      durationMs: 3,
    };
    return Promise.resolve(result);
  };
  return { exec, calls: () => i, commands };
}

const gate = (o: Partial<GateConfig> = {}): GateConfig =>
  gateSchema.parse({ name: 'test', run: 'node --test', parser: 'node-test', ...o });

async function ctxFor(
  exec: Executor,
  over: Partial<GateRunContext> = {},
): Promise<GateRunContext> {
  const dir = await tempDir('omnexx-guard-');
  return {
    exec,
    cwd: dir,
    env: {},
    logsDir: dir,
    label: 'c1-loop1',
    maxCmdTimeoutMs: 60_000,
    redact: (s: string) => s,
    runId: 'run-guard-test',
    rerunGuard: new TestRerunGuard(),
    treeHash: 'tree-1',
    ...over,
  };
}

describe('runGate stagnation guard', () => {
  it('short-circuits an identical re-run on an unchanged tree (executor runs once)', async () => {
    const { exec, calls } = countingExec([{ output: TAP_FAIL, exitCode: 1 }]);
    const ctx = await ctxFor(exec);
    const first = await runGate(gate(), ctx);
    expect(first.exitCode).toBe(1);
    expect(first.stagnant).toBeUndefined();
    const second = await runGate(gate(), { ...ctx, label: 'c1-loop2' });
    expect(calls()).toBe(1);
    expect(second.stagnant).toBe(true);
    expect(second.durationMs).toBe(0);
    expect(second.failures.map((f) => f.id)).toEqual(first.failures.map((f) => f.id));
  });

  it('executes again after the tree changes, and a pass clears the record', async () => {
    const { exec, calls } = countingExec([
      { output: TAP_FAIL, exitCode: 1 },
      { output: TAP_PASS, exitCode: 0 },
      { output: TAP_FAIL, exitCode: 1 },
    ]);
    const ctx = await ctxFor(exec);
    await runGate(gate(), ctx);
    const edited = await runGate(gate(), { ...ctx, label: 'c1-loop2', treeHash: 'tree-2' });
    expect(calls()).toBe(2);
    expect(edited.exitCode).toBe(0);
    // Same tree as the pass: the record was cleared, so this executes (and fails fresh).
    const again = await runGate(gate(), { ...ctx, label: 'c1-loop3', treeHash: 'tree-2' });
    expect(calls()).toBe(3);
    expect(again.stagnant).toBeUndefined();
    expect(again.exitCode).toBe(1);
  });

  it('never short-circuits flaky re-runs', async () => {
    const { exec, calls } = countingExec([
      { output: TAP_FAIL, exitCode: 1 },
      { output: TAP_FAIL, exitCode: 1 },
    ]);
    const ctx = await ctxFor(exec);
    await runGate(gate(), ctx);
    const rerun = await runGate(gate(), { ...ctx, label: 'c1-loop1-rerun1' });
    expect(calls()).toBe(2);
    expect(rerun.stagnant).toBeUndefined();
  });

  it('does not guard non-test gates', async () => {
    const { exec, calls } = countingExec([
      { output: 'error: bad', exitCode: 1 },
      { output: 'error: bad', exitCode: 1 },
    ]);
    const ctx = await ctxFor(exec);
    const lint = gate({ name: 'lint', run: 'npx eslint .', parser: 'eslint' });
    await runGate(lint, ctx);
    const second = await runGate(lint, { ...ctx, label: 'c1-loop2' });
    expect(calls()).toBe(2);
    expect(second.stagnant).toBeUndefined();
  });
});

describe('workingTreeHash', () => {
  it('is stable across calls and changes after an edit', async () => {
    const dir = await tempRepo();
    await writeFile(join(dir, 'a.txt'), 'one\n');
    const h1 = await workingTreeHash(dir);
    const h2 = await workingTreeHash(dir);
    expect(h1).toBeDefined();
    expect(h2).toBe(h1);
    await writeFile(join(dir, 'a.txt'), 'two\n');
    const h3 = await workingTreeHash(dir);
    expect(h3).not.toBe(h1);
  });

  it('is undefined outside a git worktree', async () => {
    const dir = await tempDir('omnexx-nogit-');
    expect(await workingTreeHash(dir)).toBeUndefined();
  });
});
