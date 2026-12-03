import { stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { parseDuration } from '../config/duration.js';
import type { GateConfig } from '../config/schema.js';
import { runShell, type Executor } from '../core/exec.js';
import type { GateSnapshot } from '../core/run-store.js';
import { parseGateOutput } from './parsers/index.js';
import type { Failure, TestCounts } from './parsers/types.js';

export interface GateResult {
  name: string;
  level: GateConfig['level'];
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  failures: Failure[];
  tests?: TestCounts;
  structured: boolean;
  logFile: string;
  /** Ran only the tests related to the changed files (a red loop check settled early). */
  narrowed?: boolean;
  /** The run's abort signal stopped this gate before it finished. */
  aborted?: boolean;
}

/**
 * A gate plus verify-local scheduling hints. `serial` opts the gate out of parallel
 * execution: it runs alone, as a barrier — the pool drains before it starts and nothing
 * else starts until it finishes. For a gate whose output another gate consumes (a build
 * feeding a test gate). The config schema is strict and does not accept the key yet
 * (`gateSchema` in src/config/schema.ts needs `serial: z.boolean().default(false)`);
 * until it does, only code-composed gate sets can set it, and OMNEXX_GATE_PARALLEL=off
 * forces the old one-at-a-time behavior for a whole run.
 */
export type SchedulableGate = GateConfig & { serial?: boolean };

export interface GateRunContext {
  /** Where commands run: the host, or the run's sandbox. */
  exec?: Executor;
  cwd: string;
  env: Record<string, string>;
  logsDir: string;
  /** e.g. `c12` or `baseline`; part of the log file name. */
  label: string;
  maxCmdTimeoutMs: number;
  redact: (s: string) => string;
  signal?: AbortSignal;
  /** Run the gate server is registered under (for run-end cleanup and `omnexx ps`). */
  runId?: string | undefined;
  /** Max gates in flight at once in runGates (1 = one at a time). Overrides OMNEXX_GATE_PARALLEL. */
  parallel?: number;
}

/**
 * Default pool size when nothing overrides it. Test gates bring their own worker pools,
 * so gate-level parallelism composes multiplicatively with runner-internal parallelism:
 * on a 4-vCPU box, three CPU-bound gates at once (tsc + vitest + eslint) measured slower
 * than sequential (42.8s vs 39.8s) while cap 2 was neutral (40.4s). Keep headroom on
 * small machines; spend 3 once there are cores to spare.
 */
function defaultGateParallel(): number {
  const ap = availableParallelism();
  return ap >= 6 ? 3 : ap >= 2 ? 2 : 1;
}

function envParallel(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const t = v.trim().toLowerCase();
  if (t === 'off' || t === 'false' || t === 'no') return 1;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** How many gates may run at once: ctx.parallel, else OMNEXX_GATE_PARALLEL (off|1 = sequential), else a core-count default. */
export function gateParallelCap(ctx: GateRunContext): number {
  const raw = ctx.parallel ?? envParallel(process.env.OMNEXX_GATE_PARALLEL);
  if (raw === undefined || !Number.isFinite(raw)) return defaultGateParallel();
  return Math.min(16, Math.max(1, Math.floor(raw)));
}

/**
 * Browser gates start a server and a browser — heavy and stateful, so they never overlap
 * other gates (the speculative path excludes them for the same reason). `serial: true`
 * opts any other gate into the same treatment.
 */
const isSerialGate = (g: SchedulableGate): boolean => g.serial === true || g.kind === 'browser';

/**
 * Run `fn` over `gates` with at most `cap` in flight; results come back in definition
 * order however the gates finish. Serial gates are barriers: the pool drains before one
 * starts and nothing else starts until it finishes, so a serial gate still orders the
 * gates after it. Every gate runs exactly once — an aborted batch still yields one
 * result per gate (the executor returns fast on an aborted signal), matching the
 * sequential loop this replaces. If `fn` throws, no new gates start and the first error
 * is rethrown once the in-flight gates settle.
 */
export async function mapGatesPooled<T>(
  gates: readonly SchedulableGate[],
  cap: number,
  fn: (gate: SchedulableGate, index: number) => Promise<T>,
): Promise<T[]> {
  const out = new Array<T>(gates.length);
  if (!gates.length) return out;
  const limit = Math.max(1, Math.floor(cap) || 1);
  let next = 0;
  let inFlight = 0;
  let serialRunning = false;
  let failed = false;
  let failure: Error | undefined;
  return new Promise<T[]>((resolveAll, rejectAll) => {
    const settle = (): void => {
      if (inFlight === 0 && (failed || next >= gates.length)) {
        if (failed) rejectAll(failure ?? new Error('gate pool failed'));
        else resolveAll(out);
      }
    };
    const pump = (): void => {
      while (!failed && next < gates.length) {
        const gate = gates[next] as SchedulableGate;
        const serial = isSerialGate(gate);
        if (serialRunning) return;
        if (serial ? inFlight > 0 : inFlight >= limit) return;
        const i = next++;
        inFlight++;
        if (serial) serialRunning = true;
        fn(gate, i).then(
          (r) => {
            out[i] = r;
            inFlight--;
            if (serial) serialRunning = false;
            pump();
            settle();
          },
          (err: unknown) => {
            if (!failed) {
              failed = true;
              failure = err instanceof Error ? err : new Error(String(err));
            }
            inFlight--;
            if (serial) serialRunning = false;
            settle();
          },
        );
      }
    };
    pump();
  });
}

export async function runGate(gate: GateConfig, ctx: GateRunContext): Promise<GateResult> {
  if (gate.kind === 'exists') return runExistsGate(gate, ctx);
  const logFile = join(ctx.logsDir, `gate-${ctx.label}-${gate.name}.log`);
  const timeoutMs = Math.min(parseDuration(gate.timeout), ctx.maxCmdTimeoutMs);
  const r = await (ctx.exec ?? runShell)(gate.run, {
    cwd: ctx.cwd,
    env: ctx.env,
    timeoutMs,
    logPath: logFile,
    redact: ctx.redact,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  const parsed = parseGateOutput(gate.parser, r.output, {
    gate: gate.name,
    exitCode: r.exitCode,
    cwd: ctx.cwd,
  });
  return {
    name: gate.name,
    level: gate.level,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    failures: parsed.failures,
    ...(parsed.tests ? { tests: parsed.tests } : {}),
    structured: parsed.structured,
    logFile,
    ...(r.aborted ? { aborted: true } : {}),
  };
}

/**
 * An artifact gate: passes when `gate.path` exists in the workspace, no command runs.
 * The general domain's basic verification — the deliverable is there — composable with
 * command gates running validators over it. Checked on the host filesystem: a docker
 * sandbox's workspace is the same mounted tree.
 */
async function runExistsGate(gate: GateConfig, ctx: GateRunContext): Promise<GateResult> {
  const logFile = join(ctx.logsDir, `gate-${ctx.label}-${gate.name}.log`);
  const started = Date.now();
  const rel = (gate.path ?? '').trim();
  if (!rel) {
    await writeFile(logFile, 'missing: (empty path)\\n');
    return {
      name: gate.name,
      level: gate.level,
      exitCode: 1,
      timedOut: false,
      durationMs: Date.now() - started,
      failures: [{ id: `${gate.name}:exists`, message: 'gate.path is required' }],
      structured: true,
      logFile,
    };
  }
  const target = resolve(ctx.cwd, rel);
  const inside =
    target === ctx.cwd || target.startsWith(ctx.cwd + '/') || target.startsWith(ctx.cwd + '\\\\');
  if (!inside) {
    await writeFile(logFile, `missing: ${rel} (outside worktree)\\n`);
    return {
      name: gate.name,
      level: gate.level,
      exitCode: 1,
      timedOut: false,
      durationMs: Date.now() - started,
      failures: [
        { id: `${gate.name}:exists`, message: `expected ${rel} to exist inside the worktree` },
      ],
      structured: true,
      logFile,
    };
  }
  const exists = await stat(target).then(
    () => true,
    () => false,
  );
  await writeFile(logFile, exists ? `exists: ${rel}\n` : `missing: ${rel}\n`);
  return {
    name: gate.name,
    level: gate.level,
    exitCode: exists ? 0 : 1,
    timedOut: false,
    durationMs: Date.now() - started,
    failures: exists ? [] : [{ id: `${gate.name}:exists`, message: `expected ${rel} to exist` }],
    structured: true,
    logFile,
  };
}

/**
 * Run every gate, at most `gateParallelCap(ctx)` at once, so a verify cycle costs about
 * its slowest gate instead of the sum. Gate sets are independent checks (typecheck, lint,
 * test — see cli/detect.ts); a gate another gate depends on (shared build output) opts
 * out with `serial: true`, and browser gates always run alone. Every gate runs whatever
 * the others' verdicts, and results are in definition order, as the sequential loop
 * returned them.
 */
export async function runGates(
  gates: readonly SchedulableGate[],
  ctx: GateRunContext,
): Promise<GateResult[]> {
  return mapGatesPooled(gates, gateParallelCap(ctx), (g) => runGate(g, ctx));
}

export function snapshot(r: GateResult): GateSnapshot {
  return {
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    failureIds: r.failures.map((f) => f.id),
    ...(r.tests ? { tests: r.tests } : {}),
  };
}

export const toBaseline = (results: readonly GateResult[]): Record<string, GateSnapshot> =>
  Object.fromEntries(results.map((r) => [r.name, snapshot(r)]));
