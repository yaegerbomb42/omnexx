import { stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseDuration } from '../config/duration.js';
import type { GateConfig } from '../config/schema.js';
import { runShell, type Executor } from '../core/exec.js';
import type { GateSnapshot } from '../core/run-store.js';
import { sharedTestRerunGuard, workingTreeHash, type TestRerunGuard } from '../guard/test-rerun.js';
import { isTestCommand } from '../tools/test-digest.js';
import {
  affectedCommand,
  selectAffectedTests,
  verifyModeFromEnv,
  type AffectedSelection,
  type VerifyMode,
} from './affected-tests.js';
import { parseGateOutput } from './parsers/index.js';
import type { Failure, TestCounts } from './parsers/types.js';
import {
  gateCacheEnabled,
  gateTreeHash,
  lookupGatePass,
  storeGatePass,
  type GatePassEntry,
} from './gate-cache.js';
import { failureSignature } from './ratchet.js';
import { readScripts, scriptCommand, selectionOf } from './related-tests.js';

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
  /** Affected-test selection behind this run: specs run, suite size, reason, fallback. */
  selection?: AffectedSelection;
  /** Answered by the re-run stagnation guard: the tree is unchanged since this failure. */
  stagnant?: boolean;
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
  /** Files changed in this round; enables affected-test selection inside the gate. */
  changedFiles?: readonly string[];
  /** 'affected' selects graph-affected specs; 'strict' runs full suites. Env-resolved when unset. */
  verifyMode?: VerifyMode;
  /** Working-tree content hash for the re-run guard; computed via git when unset. */
  treeHash?: string;
  /** Re-run stagnation guard instance; the shared process guard when unset. */
  rerunGuard?: TestRerunGuard;
}

const TEST_PARSERS = new Set(['vitest', 'jest', 'node-test', 'pytest', 'gotest', 'cargo']);
/** Flaky re-runs re-execute on purpose (to see whether the failure moves); never guarded. */
const FLAKY_RERUN_LABEL = /-rerun\d+$/;

const isTestGate = (gate: GateConfig): boolean =>
  TEST_PARSERS.has(gate.parser) || isTestCommand(gate.run);

const signatureOf = (r: GateResult): string =>
  failureSignature([
    ...r.failures.map((f) => f.id),
    ...r.failures.map((f) => f.message.split('\n')[0] ?? ''),
  ]);

/**
 * The gate to actually run: the caller's gate, rewritten to its affected specs when the
 * context carries changed files and the mode selects them. A selection recorded by
 * `relatedGate` upstream is reused as-is (the command already names the specs).
 */
async function effectiveGate(
  gate: GateConfig,
  ctx: GateRunContext,
): Promise<{ gate: GateConfig; selection?: AffectedSelection; narrowed: boolean }> {
  const recorded = selectionOf(gate);
  if (recorded) return { gate, selection: recorded, narrowed: !recorded.fallback };
  const mode = ctx.verifyMode ?? verifyModeFromEnv(ctx.env);
  if (mode !== 'affected' || !ctx.changedFiles?.length || !isTestGate(gate)) {
    return { gate, narrowed: false };
  }
  const selection = selectAffectedTests(ctx.changedFiles, { cwd: ctx.cwd });
  if (selection.fallback) return { gate, selection, narrowed: false };
  const direct = affectedCommand(gate.run, selection);
  if (direct) return { gate: { ...gate, run: direct }, selection, narrowed: true };
  const script = scriptCommand(gate.run, await readScripts(ctx.cwd));
  const viaScript = script ? affectedCommand(script, selection) : undefined;
  if (viaScript) return { gate: { ...gate, run: viaScript }, selection, narrowed: true };
  return { gate, selection, narrowed: false };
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
  const exec = ctx.exec ?? runShell;
  const eff = await effectiveGate(gate, ctx);

  // Re-run stagnation guard: an identical test command on an unchanged tree reproduces
  // its recorded failure; answer from the record instead of re-executing.
  const guard = ctx.rerunGuard ?? sharedTestRerunGuard;
  const guarded = isTestGate(eff.gate) && !FLAKY_RERUN_LABEL.test(ctx.label);
  const guardKey = guard.key(ctx.runId ?? ctx.cwd, eff.gate.run);
  const treeHash = guarded
    ? (ctx.treeHash ?? (await workingTreeHash(ctx.cwd, Math.min(10_000, timeoutMs))))
    : undefined;
  if (guarded && treeHash) {
    const hit = guard.lookup(guardKey, treeHash);
    if (hit) {
      await writeFile(
        logFile,
        `stagnation guard: identical re-run skipped — the tree is unchanged since this ` +
          `failure was recorded.\nprevious log: ${hit.result.logFile}\n` +
          `signature: ${hit.signature}\n`,
      );
      return {
        ...hit.result,
        durationMs: 0,
        logFile,
        stagnant: true,
        ...(eff.selection ? { selection: eff.selection } : {}),
        ...(eff.narrowed ? { narrowed: true } : {}),
      };
    }
  }

  const r = await exec(eff.gate.run, {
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
  const result: GateResult = {
    name: gate.name,
    level: gate.level,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    failures: parsed.failures,
    ...(parsed.tests ? { tests: parsed.tests } : {}),
    structured: parsed.structured,
    logFile,
    ...(eff.selection ? { selection: eff.selection } : {}),
    ...(eff.narrowed ? { narrowed: true } : {}),
  };
  if (guarded && treeHash && !r.timedOut) {
    if (r.exitCode !== 0 || result.failures.length > 0) {
      guard.record(guardKey, treeHash, signatureOf(result), result);
    } else {
      guard.clear(guardKey);
    }
  }
  return result;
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
