import { stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseDuration } from '../config/duration.js';
import type { GateConfig } from '../config/schema.js';
import { runShell, type Executor } from '../core/exec.js';
import type { GateSnapshot } from '../core/run-store.js';
import { parseGateOutput } from './parsers/index.js';
import type { Failure, TestCounts } from './parsers/types.js';
import {
  gateCacheEnabled,
  gateTreeHash,
  lookupGatePass,
  storeGatePass,
  type GatePassEntry,
} from './gate-cache.js';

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
  /** Served from the gate pass cache: gate definition, env, and tree identical to a recorded pass. */
  cached?: boolean;
  /** Wall time of the original executed run, when `cached` (durationMs is the lookup cost). */
  originalDurationMs?: number;
}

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
}

export async function runGate(gate: GateConfig, ctx: GateRunContext): Promise<GateResult> {
  // Pass cache: a clean pass on an identical tree + gate definition + env is served
  // without executing. Browser gates start servers (state outside the tree) and are
  // never cached; an aborted run never serves a cached verdict.
  const cacheable =
    gate.kind !== 'browser' && gateCacheEnabled(ctx.env) && !ctx.signal?.aborted;
  const started = Date.now();
  const preHash = cacheable ? await gateTreeHash(ctx.cwd) : undefined;
  if (preHash) {
    const hit = lookupGatePass(ctx.cwd, gate, ctx.env, preHash);
    if (hit) return cachedResult(gate, ctx, hit, Date.now() - started);
  }
  const result =
    gate.kind === 'exists' ? await runExistsGate(gate, ctx) : await runCommandGate(gate, ctx);
  if (preHash && result.exitCode === 0 && !result.timedOut) {
    // Store only when the gate's own run left the tree untouched: a gate that writes
    // into the tree (build output, generated files) re-runs next time by construction.
    // Exists gates only stat, so their pre-hash is still the post-hash.
    const postHash = gate.kind === 'exists' ? preHash : await gateTreeHash(ctx.cwd);
    if (postHash === preHash) {
      storeGatePass(ctx.cwd, gate, ctx.env, preHash, {
        label: ctx.label,
        durationMs: result.durationMs,
        failures: result.failures,
        ...(result.tests ? { tests: result.tests } : {}),
        structured: result.structured,
      });
    }
  }
  return result;
}

async function cachedResult(
  gate: GateConfig,
  ctx: GateRunContext,
  hit: GatePassEntry,
  lookupMs: number,
): Promise<GateResult> {
  const logFile = join(ctx.logsDir, `gate-${ctx.label}-${gate.name}.log`);
  await writeFile(
    logFile,
    `gate ${gate.name}: PASS (cached — tree unchanged since ${hit.label}; original run ${hit.durationMs}ms)\n`,
  );
  return {
    name: gate.name,
    level: gate.level,
    exitCode: 0,
    timedOut: false,
    durationMs: lookupMs,
    failures: hit.failures,
    ...(hit.tests ? { tests: hit.tests } : {}),
    structured: hit.structured,
    logFile,
    cached: true,
    originalDurationMs: hit.durationMs,
  };
}

async function runCommandGate(gate: GateConfig, ctx: GateRunContext): Promise<GateResult> {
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

/** Gates run one after another (they often share build output), fast ones first as configured. */
export async function runGates(
  gates: readonly GateConfig[],
  ctx: GateRunContext,
): Promise<GateResult[]> {
  const out: GateResult[] = [];
  for (const g of gates) out.push(await runGate(g, ctx));
  return out;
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
