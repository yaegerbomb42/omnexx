import { writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gateSchema } from '../../../src/config/schema.js';
import type { Executor } from '../../../src/core/exec.js';
import { scrubEnv } from '../../../src/security/env-scrub.js';
import { runGatesWithFlakyCheck } from '../../../src/verify/flaky.js';
import {
  gateParallelCap,
  runGates,
  type GateRunContext,
  type SchedulableGate,
} from '../../../src/verify/gates.js';
import { judgeGate } from '../../../src/verify/ratchet.js';
import { tempDir } from '../../support/tmp.js';

interface Scripted {
  delayMs: number;
  exitCode?: number;
  output?: string;
}

/** An executor scripted per command: records intervals and peak concurrency. */
function scriptedExec(scripts: Record<string, Scripted[]>) {
  const calls: { command: string; start: number; end: number }[] = [];
  const counts = new Map<string, number>();
  let inFlight = 0;
  let peak = 0;
  const exec: Executor = async (command, opts) => {
    const i = counts.get(command) ?? 0;
    counts.set(command, i + 1);
    const list = scripts[command] ?? [{ delayMs: 0 }];
    const s = list[Math.min(i, list.length - 1)] as Scripted;
    const start = performance.now();
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, s.delayMs));
    inFlight--;
    const end = performance.now();
    calls.push({ command, start, end });
    return {
      exitCode: s.exitCode ?? 0,
      timedOut: false,
      aborted: false,
      output: s.output ?? '',
      durationMs: end - start,
      cwd: opts.cwd,
    };
  };
  return { exec, calls, peak: () => peak, count: (c: string) => counts.get(c) ?? 0 };
}

const gate = (name: string, o: object = {}): SchedulableGate =>
  gateSchema.parse({ name, run: name, ...o });

const ctx = (exec: Executor, o: Partial<GateRunContext> = {}): GateRunContext => ({
  exec,
  cwd: '/tmp',
  env: {},
  logsDir: '/tmp',
  label: 'c1',
  maxCmdTimeoutMs: 60_000,
  redact: (s: string) => s,
  ...o,
});

const tap = (fails: string[]) =>
  [
    'TAP version 13',
    ...['a', 'b'].map((n, i) => `${fails.includes(n) ? 'not ok' : 'ok'} ${i + 1} - ${n}`),
    '1..2',
  ].join('\n');

describe('parallel gate execution', () => {
  afterEach(() => {
    delete process.env.OMNEXX_GATE_PARALLEL;
  });

  it('runs 3 gates in about the slowest gate time, not the sum', async () => {
    const scripts = { a: [{ delayMs: 400 }], b: [{ delayMs: 400 }], c: [{ delayMs: 400 }] };
    const gates = [gate('a'), gate('b'), gate('c')];

    const seqExec = scriptedExec(scripts);
    const t0 = performance.now();
    await runGates(gates, ctx(seqExec.exec, { parallel: 1 }));
    const seqMs = performance.now() - t0;

    const parExec = scriptedExec(scripts);
    const t1 = performance.now();
    const results = await runGates(gates, ctx(parExec.exec, { parallel: 3 }));
    const parMs = performance.now() - t1;

    expect(seqExec.peak()).toBe(1);
    expect(parExec.peak()).toBe(3);
    expect(seqMs).toBeGreaterThan(1_100);
    expect(parMs).toBeLessThan(seqMs * 0.6);
    expect(results.map((r) => r.name)).toEqual(['a', 'b', 'c']);
  });

  it('respects the concurrency cap', async () => {
    const scripts = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => [n, [{ delayMs: 200 }]]),
    );
    const gates = Object.keys(scripts).map((n) => gate(n));
    const ex = scriptedExec(scripts);
    const t0 = performance.now();
    await runGates(gates, ctx(ex.exec, { parallel: 2 }));
    const ms = performance.now() - t0;
    expect(ex.peak()).toBe(2);
    // 6 x 200ms at cap 2 is ~600ms; sequential would be ~1200ms.
    expect(ms).toBeLessThan(950);
  });

  it('returns results in definition order however gates finish', async () => {
    const ex = scriptedExec({
      slow: [{ delayMs: 300 }],
      mid: [{ delayMs: 150 }],
      fast: [{ delayMs: 30 }],
    });
    const results = await runGates(
      [gate('slow'), gate('mid'), gate('fast')],
      ctx(ex.exec, { parallel: 3 }),
    );
    expect(results.map((r) => r.name)).toEqual(['slow', 'mid', 'fast']);
    // The fast gate really did finish first.
    expect(ex.calls[0]?.command).toBe('fast');
  });

  it('serial and browser gates run alone, as barriers', async () => {
    const ex = scriptedExec({
      fast1: [{ delayMs: 100 }],
      build: [{ delayMs: 200 }],
      ui: [{ delayMs: 150 }],
      fast2: [{ delayMs: 100 }],
    });
    const gates: SchedulableGate[] = [
      gate('fast1'),
      { ...gate('build'), serial: true },
      gate('ui', { kind: 'browser' }),
      gate('fast2'),
    ];
    const results = await runGates(gates, ctx(ex.exec, { parallel: 4 }));
    expect(results.map((r) => r.name)).toEqual(['fast1', 'build', 'ui', 'fast2']);
    const iv = (cmd: string) =>
      ex.calls.find((c) => c.command === cmd) as { start: number; end: number };
    const overlaps = (x: { start: number; end: number }, y: { start: number; end: number }) =>
      x.start < y.end - 2 && y.start < x.end - 2;
    // Neither barrier gate overlaps anything; the gate after a barrier starts after it ends.
    for (const barrier of ['build', 'ui']) {
      for (const other of ['fast1', 'build', 'ui', 'fast2'].filter((n) => n !== barrier)) {
        expect(overlaps(iv(barrier), iv(other)), `${barrier} vs ${other}`).toBe(false);
      }
    }
    expect(iv('fast2').start).toBeGreaterThanOrEqual(iv('ui').end - 2);
    expect(iv('ui').start).toBeGreaterThanOrEqual(iv('build').end - 2);
  });

  it('OMNEXX_GATE_PARALLEL=off forces sequential; a number caps the pool', async () => {
    const scripts = { a: [{ delayMs: 50 }], b: [{ delayMs: 50 }], c: [{ delayMs: 50 }] };
    const gates = [gate('a'), gate('b'), gate('c')];

    process.env.OMNEXX_GATE_PARALLEL = 'off';
    expect(gateParallelCap(ctx(scriptedExec(scripts).exec))).toBe(1);
    const off = scriptedExec(scripts);
    await runGates(gates, ctx(off.exec));
    expect(off.peak()).toBe(1);

    process.env.OMNEXX_GATE_PARALLEL = '2';
    expect(gateParallelCap(ctx(scriptedExec(scripts).exec))).toBe(2);
    const two = scriptedExec(scripts);
    await runGates(gates, ctx(two.exec));
    expect(two.peak()).toBe(2);

    // An explicit ctx.parallel wins over the env.
    expect(gateParallelCap(ctx(two.exec, { parallel: 5 }))).toBe(5);
  });

  it('defaults to a core-count pool size between 1 and 3', () => {
    const cap = gateParallelCap(ctx(scriptedExec({}).exec));
    expect(cap).toBeGreaterThanOrEqual(1);
    expect(cap).toBeLessThanOrEqual(3);
    if (availableParallelism() >= 2) expect(cap).toBeGreaterThanOrEqual(2);
    if (availableParallelism() >= 6) expect(cap).toBe(3);
    // Out-of-range overrides clamp instead of deadlocking or exploding the pool.
    expect(gateParallelCap(ctx(scriptedExec({}).exec, { parallel: 0 }))).toBe(1);
    expect(gateParallelCap(ctx(scriptedExec({}).exec, { parallel: 99 }))).toBe(16);
  });

  it('mixed exists and command gates both report', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'out.md'), '# hi\n');
    const ex = scriptedExec({ check: [{ delayMs: 20 }] });
    const results = await runGates(
      [gate('check'), gateSchema.parse({ name: 'artifact', kind: 'exists', path: 'out.md' })],
      ctx(ex.exec, { cwd: dir, logsDir: dir, parallel: 2 }),
    );
    expect(results.map((r) => [r.name, r.exitCode])).toEqual([
      ['check', 0],
      ['artifact', 0],
    ]);
  });

  it('abort settles the whole batch fast and marks every gate aborted', async () => {
    const dir = await tempDir();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const gates = ['g1', 'g2', 'g3'].map((n) => gateSchema.parse({ name: n, run: 'sleep 30' }));
    const t0 = performance.now();
    const results = await runGates(gates, {
      cwd: dir,
      env: scrubEnv(process.env),
      logsDir: dir,
      label: 'c1',
      maxCmdTimeoutMs: 60_000,
      redact: (s) => s,
      signal: ac.signal,
      parallel: 3,
    });
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(5_000);
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.aborted).toBe(true);
      expect(r.timedOut).toBe(false);
      expect(r.exitCode).not.toBe(0);
    }
  }, 15_000);
});

describe('runGatesWithFlakyCheck under parallelism', () => {
  it('verdicts, flaky findings, and rerun counts match sequential mode', async () => {
    const scripts = {
      test: [
        { delayMs: 120, exitCode: 1, output: tap(['a']) },
        { delayMs: 120, output: tap([]) },
      ],
      lint: [{ delayMs: 120, exitCode: 1, output: tap(['b']) }],
      types: [{ delayMs: 120, output: tap([]) }],
    };
    const gates = [
      gate('test', { parser: 'node-test' }),
      gate('lint', { parser: 'node-test', flaky_reruns: 0 }),
      gate('types', { parser: 'node-test' }),
    ];

    const seq = await runGatesWithFlakyCheck(
      gates,
      ctx(scriptedExec(scripts).exec, { parallel: 1 }),
      undefined,
    );
    const parExec = scriptedExec(scripts);
    const t0 = performance.now();
    const par = await runGatesWithFlakyCheck(gates, ctx(parExec.exec, { parallel: 3 }), undefined);
    const parMs = performance.now() - t0;

    const shape = (out: typeof seq) => ({
      names: out.results.map((r) => r.name),
      exits: out.results.map((r) => r.exitCode),
      failures: out.results.map((r) => r.failures.map((f) => f.id)),
      verdicts: out.results.map((r) => judgeGate(r, undefined).pass),
      flaky: out.flaky,
      reruns: out.reruns,
    });
    expect(shape(par)).toEqual(shape(seq));
    expect(par.reruns).toBe(1);
    expect(parExec.count('test')).toBe(2);
    expect(parExec.count('lint')).toBe(1);
    expect(parExec.peak()).toBeGreaterThanOrEqual(2);
    // Sequential chains: test 240 + lint 120 + types 120 = 480ms; parallel ~240ms.
    expect(parMs).toBeLessThan(400);
  });
});
