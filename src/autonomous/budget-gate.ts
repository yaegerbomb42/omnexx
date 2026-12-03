/**
 * BudgetGate adapter for the 24/7 daemon.
 *
 * `AutonomousDaemon` parks in BUDGET_PAUSE when its injected `BudgetGate`
 * reports not-ok; this module adapts the real `DaemonBudgetGovernor` to that
 * narrow interface. The gate is a pure read of the governor's rolling
 * windows — it never records usage (only the planner/executor call path does,
 * via `DaemonBudgetGovernor.recordUsage`) — so a check is safe to run every
 * cycle.
 *
 * Ledger: the state store's SQLite `budget_entries` table (via
 * {@link SqliteBudgetLedger}), the same rows `daemon status` burn reads —
 * gate, governor, and status can never disagree. The legacy JSON ledger
 * at `<repoRoot>/.omnexx/budget_ledger.json` is imported once on first
 * boot and never written again; it remains only as the migration source
 * and as a test seam when no store is supplied. Price card is empty: the
 * gate reads the ledger's recorded USD directly and never prices a new
 * call.
 */
import { join } from 'node:path';
import type { AutonomousConfig } from '../config/sections/autonomous.js';
import type { Usage } from '../providers/types.js';
import {
  BudgetLedgerCorruptError,
  DaemonBudgetGovernor,
  JsonFileBudgetLedger,
  type BudgetAction,
  type BudgetLedger,
  type DaemonBudgetCaps,
  type UsageDecision,
} from '../core/budgetGovernor.js';
import type { BudgetGate } from './daemon.js';
import { SqliteBudgetLedger, type BudgetLedgerStore } from './budget-ledger-sqlite.js';

/** The two governor reads the gate needs (a structural type, so tests can stub it). */
export interface BudgetGateSource {
  windowUsage(nowMs: number): {
    hourTokens: number;
    hourUsd: number;
    dayTokens: number;
    dayUsd: number;
  };
  isCircuitOpen(): boolean;
}

/** Rolling-window caps the gate enforces, in tokens and USD. */
export interface BudgetGateCaps {
  hourTokens: number;
  hourUsd: number;
  dayTokens: number;
  dayUsd: number;
}

/**
 * Adapt a governor (or a stub with the same two reads) to the daemon's
 * `BudgetGate`. A window reports not-ok as soon as its usage reaches the cap:
 * at the cap there is no headroom left for the next model call, so the daemon
 * parks instead of starting work it cannot pay for.
 */
export function createDaemonBudgetGate(
  governor: BudgetGateSource,
  caps: BudgetGateCaps,
): BudgetGate {
  return {
    check(nowMs: number): Promise<{ ok: boolean; reason?: string }> {
      return Promise.resolve(evaluateBudgetGate(governor, caps, nowMs));
    },
  };
}

/** Pure evaluation behind `createDaemonBudgetGate` (kept sync for tests). */
function evaluateBudgetGate(
  governor: BudgetGateSource,
  caps: BudgetGateCaps,
  nowMs: number,
): { ok: boolean; reason?: string } {
  // Fail closed: a corrupt ledger (or any governor read failure) must read
  // as not-ok, never as zero spend. The ledger quarantines itself and keeps
  // throwing until a human inspects it, so this parks the daemon in
  // BUDGET_PAUSE with a visible reason instead of spending blind.
  // Reason precedence: corruption (most specific) → unproductive circuit
  // (needs a human; hiding it behind a window reason would imply an
  // auto-resume that will not happen) → window caps (auto-resume).
  let usage: ReturnType<BudgetGateSource['windowUsage']>;
  try {
    usage = governor.windowUsage(nowMs);
    if (governor.isCircuitOpen()) {
      return {
        ok: false,
        reason:
          'budget circuit breaker open: unproductive spend with zero SHIPs — human inspection needed',
      };
    }
  } catch (err) {
    if (err instanceof BudgetLedgerCorruptError) {
      return { ok: false, reason: `budget ledger corrupt — fail-closed: ${err.message}` };
    }
    return {
      ok: false,
      reason: `budget gate read failed — fail-closed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (usage.hourTokens >= caps.hourTokens) {
    return {
      ok: false,
      reason: `hourly token cap reached (${usage.hourTokens.toLocaleString()} / ${caps.hourTokens.toLocaleString()} tokens in the last hour)`,
    };
  }
  if (usage.hourUsd >= caps.hourUsd) {
    return {
      ok: false,
      reason: `hourly spend cap reached ($${usage.hourUsd.toFixed(2)} / $${caps.hourUsd.toFixed(2)} in the last hour)`,
    };
  }
  if (usage.dayTokens >= caps.dayTokens) {
    return {
      ok: false,
      reason: `daily token cap reached (${usage.dayTokens.toLocaleString()} / ${caps.dayTokens.toLocaleString()} tokens in the last 24 hours)`,
    };
  }
  if (usage.dayUsd >= caps.dayUsd) {
    return {
      ok: false,
      reason: `daily spend cap reached ($${usage.dayUsd.toFixed(2)} / $${caps.dayUsd.toFixed(2)} in the last 24 hours)`,
    };
  }
  return { ok: true };
}

export interface BuildDaemonBudgetGateOptions {
  repoRoot: string;
  budget: AutonomousConfig['budget'];
  /** `--max-cost-day` override for the daily USD cap. */
  maxCostDayUsd?: number;
  /**
   * The opened state store: spend lives in its SQLite `budget_entries`
   * table (the production path). The JSON ledger at `ledgerPath` is
   * imported into it once, on first boot.
   */
  store?: BudgetLedgerStore;
  /** Test seam: supply a ledger instead of the store/JSON file. */
  ledger?: BudgetLedger;
  /** JSON ledger path (migration source; the ledger itself without a store). */
  ledgerPath?: string;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Budget enforcement (reserve → settle, planner/executor call path)
// ---------------------------------------------------------------------------

/**
 * A budget refusal on the model-call path, as a typed error. The daemon
 * catches this distinctly: the task freezes to PAUSED_BUDGET (checkpoint, no
 * tombstone strike, worktree preserved) instead of counting as a task
 * failure. Carries the governor's decision fields so the freeze can record
 * why and when the task may resume.
 */
export class BudgetRefusalError extends Error {
  readonly code: string;
  readonly action: BudgetAction;
  readonly resumeAt: number | undefined;
  readonly detail: string;

  constructor(decision: {
    code?: string | undefined;
    action?: BudgetAction | undefined;
    resumeAt?: number | undefined;
    detail?: string | undefined;
  }) {
    const detail = decision.detail ?? 'budget refused the call';
    super(`budget refused the call: ${detail}`);
    this.name = 'BudgetRefusalError';
    this.code = decision.code ?? 'BUDGET_REFUSED';
    this.action = decision.action ?? 'BUDGET_PAUSE';
    this.resumeAt = decision.resumeAt;
    this.detail = detail;
  }
}

/**
 * The reserve→settle surface the planner/executor call path enforces. Before
 * a model call: `reserve` the worst-case estimate (a denial throws
 * {@link BudgetRefusalError} and the call never runs). After: `settle` the
 * actuals — including for a timed-out call the provider may still bill.
 * `taskUsage`/`spentTodayUsd` seed the per-call preflight accounting from
 * the ledger so a resumed task's spend is never forgotten.
 */
export interface DaemonBudgetEnforcer {
  reserve(taskId: string, estimate: { tokens: number; usd: number }): UsageDecision;
  settle(taskId: string, actual: { tokens: number; usd: number }): void;
  taskUsage(taskId: string): { tokens: number; usd: number };
  spentTodayUsd(nowMs: number): number;
}

/**
 * Whether an error is the ledger's fail-closed corruption signal. The
 * ledger (hardened on the sandbox/ledger branch) throws
 * `BudgetLedgerCorruptError` from `record()` when the on-disk ledger is
 * corrupt, and the gate is not-ok in that state. Duck-typed by name so
 * this module works whether or not the class is importable in this tree;
 * the merge can tighten it to an `instanceof` import.
 */
export function isBudgetLedgerCorruptError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'BudgetLedgerCorruptError' || err.constructor?.name === 'BudgetLedgerCorruptError'
  );
}

const corruptRefusal = (): BudgetRefusalError =>
  new BudgetRefusalError({
    code: 'BUDGET_LEDGER_CORRUPT',
    action: 'BUDGET_PAUSE',
    detail: 'budget ledger is corrupt; refusing spend until a human repairs it',
  });

/**
 * Adapt a governor to the call path's enforcer surface. Ledger corruption
 * is converted to a budget refusal everywhere: `reserve` denies, and the
 * recording/reading methods throw {@link BudgetRefusalError} — so a
 * corrupt ledger freezes the task to PAUSED_BUDGET instead of bubbling up
 * as a generic task failure (read-stall/tombstone).
 */
export function createBudgetEnforcer(governor: DaemonBudgetGovernor): DaemonBudgetEnforcer {
  return {
    reserve: (taskId, estimate) => {
      try {
        return governor.reserve(taskId, estimate);
      } catch (err) {
        if (isBudgetLedgerCorruptError(err)) {
          return {
            allowed: false,
            code: 'BUDGET_LEDGER_CORRUPT',
            action: 'BUDGET_PAUSE',
            detail: 'budget ledger is corrupt; refusing spend until a human repairs it',
          };
        }
        throw err;
      }
    },
    settle: (taskId, actual) => {
      try {
        governor.settle(taskId, actual);
      } catch (err) {
        if (isBudgetLedgerCorruptError(err)) throw corruptRefusal();
        throw err;
      }
    },
    taskUsage: (taskId) => {
      try {
        return governor.taskUsage(taskId);
      } catch (err) {
        if (isBudgetLedgerCorruptError(err)) throw corruptRefusal();
        throw err;
      }
    },
    spentTodayUsd: (nowMs) => {
      try {
        return governor.windowUsage(nowMs).dayUsd;
      } catch (err) {
        if (isBudgetLedgerCorruptError(err)) throw corruptRefusal();
        throw err;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Usage recording (planner/executor → ledger)
// ---------------------------------------------------------------------------

/**
 * One priced model call, as the planner/executor report it. The caller
 * prices the call from the `ResolvedModel` that made it (`costUsd` in
 * `src/providers/pricing.ts`): the governor's price card is empty by design,
 * so the ledger would price every call at $0 if it did the pricing itself.
 */
export interface DaemonUsageReport {
  taskId: string;
  inputTokens: number;
  outputTokens: number;
  /** USD cost of the call, priced by the caller from the model that made it. */
  usd: number;
}

/** Callback the planner/executor invoke after each successful model call. */
export type DaemonUsageRecorder = (report: DaemonUsageReport) => void;

/** Split a provider `Usage` into billed input/output token counts. */
export function usageTokenTotals(usage: Usage): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: usage.uncached + usage.cacheWrite5m + usage.cacheWrite1h + usage.cacheRead,
    outputTokens: usage.output,
  };
}

/**
 * Build the recorder the planner/executor call after each successful model
 * call: it writes the priced call straight into the budget ledger, so the
 * gate's rolling windows (and the `--max-cost-day` cap) actually see the
 * daemon's spend. Without this, the gate reads an empty ledger and the caps
 * can never trip.
 */
export function createUsageRecorder(
  ledger: BudgetLedger,
  now: () => number = Date.now,
): DaemonUsageRecorder {
  return (report: DaemonUsageReport) => {
    ledger.record({
      at: now(),
      usd: report.usd,
      tokens: report.inputTokens + report.outputTokens,
      taskId: report.taskId,
      shipped: false,
    });
  };
}

/**
 * Build the governor + gate pair the daemon runs with: caps mapped from
 * `[autonomous.budget]` (with the `--max-cost-day` override applied to the
 * daily USD cap) over the store's SQLite ledger when a store is supplied
 * (production), else the JSON-file ledger (tests / store-less wiring).
 */
export function buildDaemonBudgetGate(options: BuildDaemonBudgetGateOptions): {
  gate: BudgetGate;
  governor: DaemonBudgetGovernor;
  enforcer: DaemonBudgetEnforcer;
  ledger: BudgetLedger;
  ledgerPath: string;
  caps: DaemonBudgetCaps;
} {
  const ledgerPath = options.ledgerPath ?? join(options.repoRoot, '.omnexx', 'budget_ledger.json');
  const ledger =
    options.ledger ??
    (options.store
      ? new SqliteBudgetLedger(options.store, { jsonLedgerPath: ledgerPath })
      : new JsonFileBudgetLedger(ledgerPath));
  const caps: DaemonBudgetCaps = {
    taskSoftTokens: options.budget.max_tokens_per_task_soft,
    taskSoftWarnAt: 0.8,
    taskHardTokens: options.budget.max_tokens_per_task_hard,
    taskHardUsd: options.budget.max_cost_usd_per_task,
    hourTokens: options.budget.max_tokens_per_hour,
    hourUsd: options.budget.max_cost_usd_per_hour,
    dayTokens: options.budget.max_tokens_per_day,
    dayUsd: options.maxCostDayUsd ?? options.budget.max_cost_usd_per_day,
    unproductiveUsd: options.budget.max_unproductive_spend_usd,
  };
  const governor = new DaemonBudgetGovernor({
    ledger,
    // Empty price card: the gate reads recorded USD straight from the ledger;
    // pricing new calls (recordUsage) is the planner/executor path's job and
    // needs the model that made the call, which the gate never sees.
    priceCard: {},
    caps,
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    gate: createDaemonBudgetGate(governor, caps),
    governor,
    enforcer: createBudgetEnforcer(governor),
    ledger,
    ledgerPath,
    caps,
  };
}
