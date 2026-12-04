import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/load.js';
import type { GateConfig } from '../../../src/config/schema.js';
import type { Executor } from '../../../src/core/exec.js';
import { clearGateCaches } from '../../../src/verify/gate-cache.js';
import { runGate, runGates, type GateRunContext } from '../../../src/verify/gates.js';
import { tempDir, tempRepo } from '../../support/tmp.js';

interface Behavior {
  exitCode: number;
  output: string;
  sleepMs?: number;
  mutate?: (cwd: string) => Promise<void>;
}

/** Counting executor: stands in for runShell, writes the gate log like the real one. */
function fakeExec(behavior: () => Behavior): { exec: Executor; calls: () => number } {
  let calls = 0;
  const exec: Executor = async (_command, opts) => {
    calls++;
    const b = behavior();
    const started = Date.now();
    if (b.sleepMs) await new Promise((r) => setTimeout(r, b.sleepMs));
    if (b.mutate) await b.mutate(opts.cwd);
    if (opts.logPath) await writeFile(opts.logPath, b.output);
    return {
      output: b.output,
      exitCode: b.exitCode,
      timedOut: false,
      durationMs: Date.now() - started,
    };
  };
  return { exec, calls: () => calls };
}

const gate = (over: Partial<GateConfig> = {}): GateConfig =>
  defaultConfig({ gates: [{ name: 'check', run: 'run-checks', ...over }] }).gates[0] as GateConfig;

async function ctxFor(
  repo: string,
  exec: Executor,
  over: Partial<GateRunContext> = {},
): Promise<GateRunContext> {
  return {
    exec,
    cwd: repo,
    env: { PATH: process.env.PATH ?? '' },
    logsDir: await tempDir('omnexx-logs-'),
    label: 'c1',
    maxCmdTimeoutMs: 10_000,
    redact: (s) => s,
    ...over,
  };
}

beforeEach(() => {
  clearGateCaches();
});

describe('gate pass cache', () => {
  it('serves a repeated pass on an unchanged tree without executing', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'hello\n');
    const verbose = 'check output line\n'.repeat(200);
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: verbose }));
    const ctx = await ctxFor(repo, exec);

    const first = await runGate(gate(), ctx);
    expect(first.exitCode).toBe(0);
    expect(first.cached).toBeUndefined();
    expect(calls()).toBe(1);

    const second = await runGate(gate(), { ...ctx, label: 'c2' });
    expect(calls()).toBe(1);
    expect(second.cached).toBe(true);
    expect(second.exitCode).toBe(0);
    expect(second.failures).toEqual([]);
    expect(second.originalDurationMs).toBe(first.durationMs);

    const firstLog = await readFile(first.logFile, 'utf8');
    const cachedLog = await readFile(second.logFile, 'utf8');
    expect(cachedLog).toContain('PASS (cached');
    expect(cachedLog.length).toBeLessThan(firstLog.length * 0.5);
  });

  it('re-executes when a file changes between runs', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'one\n');
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: 'ok\n' }));
    const ctx = await ctxFor(repo, exec);

    await runGate(gate(), ctx);
    await writeFile(join(repo, 'a.txt'), 'two\n');
    const after = await runGate(gate(), { ...ctx, label: 'c2' });
    expect(calls()).toBe(2);
    expect(after.cached).toBeUndefined();
  });

  it('never caches a gate whose own run changes the tree', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'x\n');
    let n = 0;
    const { exec, calls } = fakeExec(() => ({
      exitCode: 0,
      output: 'built\n',
      mutate: async (cwd) => {
        await writeFile(join(cwd, 'gen.txt'), `generation ${++n}\n`);
      },
    }));
    const ctx = await ctxFor(repo, exec);

    await runGate(gate(), ctx);
    const second = await runGate(gate(), { ...ctx, label: 'c2' });
    const third = await runGate(gate(), { ...ctx, label: 'c3' });
    expect(calls()).toBe(3);
    expect(second.cached).toBeUndefined();
    expect(third.cached).toBeUndefined();
  });

  it('never caches a failure; a later pass caches normally', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'x\n');
    let exitCode = 1;
    const { exec, calls } = fakeExec(() => ({ exitCode, output: 'result\n' }));
    const ctx = await ctxFor(repo, exec);

    await runGate(gate(), ctx);
    const failedAgain = await runGate(gate(), { ...ctx, label: 'c2' });
    expect(calls()).toBe(2);
    expect(failedAgain.cached).toBeUndefined();

    exitCode = 0;
    const fixed = await runGate(gate(), { ...ctx, label: 'c3' });
    expect(calls()).toBe(3);
    expect(fixed.cached).toBeUndefined();
    const served = await runGate(gate(), { ...ctx, label: 'c4' });
    expect(calls()).toBe(3);
    expect(served.cached).toBe(true);
  });

  it('misses when the gate definition or environment changes', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'x\n');
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: 'ok\n' }));
    const ctx = await ctxFor(repo, exec);

    await runGate(gate(), ctx);
    const redefined = await runGate(gate({ run: 'run-checks --strict' }), {
      ...ctx,
      label: 'c2',
    });
    expect(calls()).toBe(2);
    expect(redefined.cached).toBeUndefined();

    const newEnv = await runGate(gate(), {
      ...ctx,
      label: 'c3',
      env: { ...ctx.env, FEATURE_FLAG: 'on' },
    });
    expect(calls()).toBe(3);
    expect(newEnv.cached).toBeUndefined();
  });

  it('OMNEXX_GATE_CACHE=off disables lookup and storage', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'x\n');
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: 'ok\n' }));
    const ctx = await ctxFor(repo, exec, {
      env: { PATH: process.env.PATH ?? '', OMNEXX_GATE_CACHE: 'off' },
    });

    await runGate(gate(), ctx);
    const second = await runGate(gate(), { ...ctx, label: 'c2' });
    expect(calls()).toBe(2);
    expect(second.cached).toBeUndefined();
  });

  it('a cached pass returns in a fraction of the executed wall time', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'x\n');
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: 'ok\n', sleepMs: 1500 }));
    const ctx = await ctxFor(repo, exec);

    const first = await runGate(gate(), ctx);
    expect(first.durationMs).toBeGreaterThanOrEqual(1500);
    const second = await runGate(gate(), { ...ctx, label: 'c2' });
    expect(calls()).toBe(1);
    expect(second.cached).toBe(true);
    expect(second.durationMs).toBeLessThan(first.durationMs * 0.5);
  });

  it('caches exists gates and re-checks after the artifact is removed', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'dist.txt'), 'artifact\n');
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: '' }));
    const ctx = await ctxFor(repo, exec);
    const exists = gate({ kind: 'exists', run: '', path: 'dist.txt' });

    const first = await runGate(exists, ctx);
    expect(first.exitCode).toBe(0);
    const second = await runGate(exists, { ...ctx, label: 'c2' });
    expect(second.cached).toBe(true);
    expect(second.exitCode).toBe(0);
    expect(calls()).toBe(0);

    await rm(join(repo, 'dist.txt'));
    const gone = await runGate(exists, { ...ctx, label: 'c3' });
    expect(gone.exitCode).toBe(1);
    expect(gone.cached).toBeUndefined();
  });

  it('skips caching outside a git repo instead of failing', async () => {
    const dir = await tempDir();
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: 'ok\n' }));
    const ctx = await ctxFor(dir, exec);

    await runGate(gate(), ctx);
    const second = await runGate(gate(), { ...ctx, label: 'c2' });
    expect(calls()).toBe(2);
    expect(second.cached).toBeUndefined();
    expect(second.exitCode).toBe(0);
  });

  it('never caches browser gates', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'x\n');
    const { exec, calls } = fakeExec(() => ({ exitCode: 0, output: 'ok\n' }));
    const ctx = await ctxFor(repo, exec);
    const browser = gate({ kind: 'browser', run: 'serve-app' });

    await runGate(browser, ctx);
    const second = await runGate(browser, { ...ctx, label: 'c2' });
    expect(calls()).toBe(2);
    expect(second.cached).toBeUndefined();
  });

  it('batch hash refreshes after a mutating gate, so later gates get no stale hit', async () => {
    const repo = await tempRepo();
    await writeFile(join(repo, 'a.txt'), 'v1\n');
    let mutations = 0;
    const exec: Executor = async (command, opts) => {
      if (command === 'mutate-checks') {
        mutations++;
        await writeFile(join(opts.cwd, 'generated.txt'), `gen ${mutations}\n`);
      }
      if (opts.logPath) await writeFile(opts.logPath, 'ok\n');
      return { output: 'ok\n', exitCode: 0, timedOut: false, durationMs: 1 };
    };
    const ctx = await ctxFor(repo, exec);
    const check = gate();
    const mutator = { ...gate({ name: 'mutator', run: 'mutate-checks' }), serial: true };

    // Cache a pass for `check` on the original tree.
    const warm = await runGate(check, ctx);
    expect(warm.cached).toBeUndefined();

    // Batch: the serial mutator runs first and changes the tree; `check` must
    // re-execute against the new tree, not serve the pre-mutation cached pass.
    const results = await runGates([mutator, check], { ...ctx, label: 'batch' });
    expect(mutations).toBe(1);
    expect(results[0]?.cached).toBeUndefined(); // mutator never caches (tree moved)
    expect(results[1]?.cached).toBeUndefined(); // no stale hit for check
    expect(results[1]?.exitCode).toBe(0);

    // The batch stored check's pass for the post-mutation tree: a fresh batch
    // on the now-unchanged tree serves it from cache.
    const again = await runGates([check], { ...ctx, label: 'batch2' });
    expect(again[0]?.cached).toBe(true);
  });
});
