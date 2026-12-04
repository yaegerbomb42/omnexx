/**
 * BudgetGate adapter + reserve→settle enforcement for the 24/7 daemon.
 *
 * `AutonomousDaemon` parks in BUDGET_PAUSE when its injected `BudgetGate`
 * reports not-ok; this module adapts the real `DaemonBudgetGovernor` to that
 * narrow interface and provides the call-path enforcer the planner/executor
 * use. The gate is a pure read of the governor's rolling windows — it never
 * records usage (only the planner/executor call path does, via the
 * enforcer) — so a check is safe to run every cycle.
 *
 * Ledger: the state store's SQLite `budget_entries` table (via
 * {@link SqliteBudgetLedger}), the same rows `daemon status` burn reads —
 * gate, governor, and status can never disagree. The legacy JSON ledger
 * at `<repoRoot>/.omnexx/budget_ledger.json` is imported once on first
 * boot and never written again; it remains only as the migration source
 * and as a test seam when no store is supplied. Price card is empty: the
 * gate reads the ledger's recorded USD directly and never prices a new
 * call.
 *
 * Enforcement semantics (reserve → settle) live here, over the governor's
 * public reads (`taskUsage` / `windowUsage` / `unproductiveSpend`) plus
 * direct ledger writes, so the per-task hard caps, rolling windows, and
 * the unproductive-spend circuit all bind the model-call path. The circuit
 * state is DERIVED from the ledger (spend since the last SHIP marker), so
 * it is restart-safe: a daemon that dies with the circuit open boots with
 * it still open. (The governor's own `isCircuitOpen()` is an in-memory
 * flag and is deliberately not used; a SHIP marker — `recordShip` — is
 * what closes the derived circuit.)
 */
import { join } from 'node:path';
import type { AutonomousConfig } from '../config/sections/autonomous.js';
import type { Usage } from '../providers/types.js';
import {
  DaemonBudgetGovernor,
  JsonFileBudgetLedger,
  type BudgetAction,
  type BudgetLedger,
  type DaemonBudgetCaps,
  type UsageDecision,
} from '../core/budgetGovernor.js';
import { readJson, writeJsonAtomic } from '../core/atomic.js';
import type { BudgetGate } from './daemon.js';
import {
  BudgetLedgerCorruptError,
  SqliteBudgetLedger,
  validateLedgerEntry,
  type BudgetLedgerStore,
} from './budget-ledger-sqlite.js';

export { BudgetLedgerCorruptError };

/** The governor reads the gate needs (a structural type, so tests can stub it). */
export interface BudgetGateSource {
  windowUsage(nowMs: number): {
    hourTokens: number;
    hourUsd: number;
    dayTokens: number;
    dayUsd: number;
  };
  /** Spend since the last SHIP marker (the derived circuit-breaker input). */
  unproductiveSpend(): number;
}

/** Rolling-window + circuit caps the gate enforces, in tokens and USD. */
export interface BudgetGateCaps {
  hourTokens: number;
  hourUsd: number;
  dayTokens: number;
  dayUsd: number;
  /** Consecutive spend with zero SHIPs that opens the circuit breaker. */
  unproductiveUsd: number;
}

/**
 * Adapt a governor (or a stub with the same reads) to the daemon's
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
  // Fail closed: a corrupt ledger (or any governor read failure) reads as
  // not-ok with a corruption-specific reason, never as zero spend and
  // never disguised as a window cap — the ledger keeps throwing until a
  // human repairs it, so the daemon stays parked instead of spending
  // blind or auto-resuming. Reason precedence: corruption (most
  // specific) → unproductive circuit (needs a human) → window caps
  // (auto-resume).
  let usage: ReturnType<BudgetGateSource['windowUsage']>;
  let unproductive: number;
  try {
    usage = governor.windowUsage(nowMs);
    unproductive = governor.unproductiveSpend();
  } catch (err) {
    if (isBudgetLedgerCorruptError(err)) {
      return {
        ok: false,
        reason: `budget ledger corrupt — fail-closed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return {
      ok: false,
      reason: `budget gate read failed — fail-closed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (unproductive > 0 && unproductive >= caps.unproductiveUsd) {
    return {
      ok: false,
      reason:
        'budget circuit breaker open: unproductive spend with zero SHIPs — human inspection needed',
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
 * failure. Carries the decision fields so the freeze can record why and
 * when the task may resume.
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

/** Whether an error is the ledger's fail-closed corruption signal. */
export function isBudgetLedgerCorruptError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'BudgetLedgerCorruptError' || err.constructor.name === 'BudgetLedgerCorruptError'
  );
}

const corruptRefusal = (): BudgetRefusalError =>
  new BudgetRefusalError({
    code: 'BUDGET_LEDGER_CORRUPT',
    action: 'BUDGET_PAUSE',
    detail: 'budget ledger is corrupt; refusing spend until a human repairs it',
  });

/**
 * Build the call-path enforcer over a governor's reads + the shared ledger.
 *
 * `reserve` checks, in order: ledger corruption (fail closed), the derived
 * unproductive-spend circuit, a live per-task pause, the per-task hard
 * caps, then the rolling 1h/24h windows (a window denial carries the time
 * the window frees enough headroom for THIS call). `settle` records the
 * call's actuals. Ledger corruption is converted to a budget refusal
 * everywhere: `reserve` denies, and the recording/reading methods throw
 * {@link BudgetRefusalError} — so a corrupt ledger freezes the task to
 * PAUSED_BUDGET instead of bubbling up as a generic task failure.
 *
 * The circuit is checked in its current (derived) state; a call that
 * crosses the cap is allowed to settle, after which the derived state
 * opens and further reservations are refused. Overshoot is therefore
 * bounded by one call's actuals.
 */
export function createBudgetEnforcer(
  governor: DaemonBudgetGovernor,
  caps: DaemonBudgetCaps,
  ledger: BudgetLedger,
  now: () => number = Date.now,
): DaemonBudgetEnforcer {
  const pausedUntil = new Map<string, number>();

  const circuitOpen = (): boolean => {
    const spend = governor.unproductiveSpend();
    return spend > 0 && spend >= caps.unproductiveUsd;
  };

  /** When the rolling window's spend will have dropped to `target`. */
  const windowRollsAt = (
    windowMs: number,
    target: { tokens: number; usd: number },
    nowMs: number,
  ): number => {
    const inWindow = ledger
      .entries()
      .filter((e) => e.at > nowMs - windowMs && !e.shipped)
      .sort((a, b) => a.at - b.at);
    let tokens = inWindow.reduce((s, e) => s + e.tokens, 0);
    let usd = inWindow.reduce((s, e) => s + e.usd, 0);
    for (const e of inWindow) {
      if (tokens <= target.tokens && usd <= target.usd) break;
      tokens -= e.tokens;
      usd -= e.usd;
      if (tokens <= target.tokens && usd <= target.usd) return e.at + windowMs;
    }
    return nowMs;
  };

  const reserveChecked = (
    taskId: string,
    estimate: { tokens: number; usd: number },
  ): UsageDecision => {
    // Surface ledger corruption before the circuit check folds it into a
    // plain open-circuit refusal.
    ledger.entries();
    const nowMs = now();
    if (circuitOpen()) {
      return {
        allowed: false,
        code: 'BUDGET_CIRCUIT_BREAKER',
        action: 'CIRCUIT_BREAKER',
        detail: 'global circuit breaker open: unproductive spend with zero SHIPs',
      };
    }
    const paused = pausedUntil.get(taskId);
    if (paused !== undefined && nowMs < paused) {
      return {
        allowed: false,
        code: 'BUDGET_PAUSED',
        action: 'BUDGET_PAUSE',
        resumeAt: paused,
        detail: `task paused until ${new Date(paused).toISOString()}`,
      };
    }
    if (paused !== undefined) pausedUntil.delete(taskId);

    const { tokens, usd: cost } = estimate;
    const task = governor.taskUsage(taskId);
    if (task.tokens + tokens > caps.taskHardTokens || task.usd + cost > caps.taskHardUsd) {
      return {
        allowed: false,
        code: 'BUDGET_TASK_EXCEEDED',
        action: 'QUARANTINE',
        detail: `per-task hard cap exceeded (${caps.taskHardTokens} tokens / $${caps.taskHardUsd})`,
      };
    }

    const windows = governor.windowUsage(nowMs);
    const hourTrip =
      windows.hourTokens + tokens > caps.hourTokens || windows.hourUsd + cost > caps.hourUsd;
    const dayTrip =
      windows.dayTokens + tokens > caps.dayTokens || windows.dayUsd + cost > caps.dayUsd;
    if (hourTrip || dayTrip) {
      const windowMs = hourTrip ? 3_600_000 : 24 * 3_600_000;
      const windowCaps = hourTrip
        ? { tokens: caps.hourTokens, usd: caps.hourUsd }
        : { tokens: caps.dayTokens, usd: caps.dayUsd };
      // Resume when the window has freed enough headroom for THIS call, not
      // merely dropped to the cap: target = cap − estimate.
      const resumeAt = windowRollsAt(
        windowMs,
        {
          tokens: Math.max(0, windowCaps.tokens - tokens),
          usd: Math.max(0, windowCaps.usd - cost),
        },
        nowMs,
      );
      pausedUntil.set(taskId, resumeAt);
      return {
        allowed: false,
        code: 'BUDGET_WINDOW_EXCEEDED',
        action: 'BUDGET_PAUSE',
        resumeAt,
        detail: `${hourTrip ? 'hourly' : 'daily'} rolling window cap reached; resumes ${new Date(resumeAt).toISOString()}`,
      };
    }

    return { allowed: true };
  };

  return {
    reserve: (taskId, estimate) => {
      try {
        return reserveChecked(taskId, estimate);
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
      const entry = {
        at: now(),
        usd: actual.usd,
        tokens: actual.tokens,
        taskId,
        shipped: false,
      };
      // A malformed entry (e.g. a NaN cost from a pricing slip) must fail
      // loudly here instead of poisoning the sums every cap compares.
      if (validateLedgerEntry(entry) === null) {
        throw new TypeError(`malformed ledger entry: ${JSON.stringify(entry)}`);
      }
      try {
        // Surface ledger corruption before recording: not every ledger's
        // record() reads first, and settling into a corrupt ledger would
        // silently extend a history spend accounting can no longer trust.
        ledger.entries();
        ledger.record(entry);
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
// Budget freeze persistence (PAUSED_BUDGET context)
// ---------------------------------------------------------------------------

/** Frozen task context written when a budget refusal parks a task. */
export interface FrozenBudgetContext {
  taskId: string;
  /** Checkpoint commit the worktree was frozen at. */
  commit: string;
  /** Conversation snapshot, restored verbatim on thaw. */
  messages: unknown[];
  stepCursor: number;
  frozenAt: number;
  status: 'PAUSED_BUDGET';
  /** Budget refusal code that froze the task (e.g. `BUDGET_TASK_EXCEEDED`). */
  budgetCode?: string;
  /** When a window freeze may resume (epoch ms); absent = as soon as the gate opens. */
  resumeAt?: number;
}

/** Freeze/thaw context path for a task: `.omnexx/wip/<task-id>.context.json`. */
export const budgetContextPath = (repoRoot: string, taskId: string): string =>
  `${repoRoot}/.omnexx/wip/${taskId}.context.json`;

/**
 * Persist a budget freeze: checkpoint the worktree via the injected
 * `checkpoint()`, then serialize the conversation + step cursor to
 * `contextPath`. The task resumes from {@link thawBudgetContext} exactly.
 */
export async function freezeBudgetContext(opts: {
  taskId: string;
  messages: unknown[];
  stepCursor: number;
  contextPath: string;
  checkpoint: () => Promise<string>;
  budgetCode?: string;
  resumeAt?: number;
  now?: () => number;
}): Promise<FrozenBudgetContext> {
  const commit = await opts.checkpoint();
  const frozen: FrozenBudgetContext = {
    taskId: opts.taskId,
    commit,
    messages: opts.messages,
    stepCursor: opts.stepCursor,
    frozenAt: (opts.now ?? Date.now)(),
    status: 'PAUSED_BUDGET',
    ...(opts.budgetCode !== undefined ? { budgetCode: opts.budgetCode } : {}),
    ...(opts.resumeAt !== undefined ? { resumeAt: opts.resumeAt } : {}),
  };
  await writeJsonAtomic(opts.contextPath, frozen);
  return frozen;
}

/** Restore a frozen context exactly as {@link freezeBudgetContext} wrote it. */
export async function thawBudgetContext(
  taskId: string,
  contextPath: string,
): Promise<FrozenBudgetContext> {
  const frozen = (await readJson(contextPath)) as FrozenBudgetContext;
  if (frozen.taskId !== taskId || (frozen.status as unknown as string) !== 'PAUSED_BUDGET') {
    throw new Error(`no PAUSED_BUDGET context for ${taskId} at ${contextPath}`);
  }
  return frozen;
}

/**
 * Read a frozen context without thawing it (no throw on a missing or
 * mismatched file) — for resume decisions that only need the refusal code
 * and resume time.
 */
export async function peekFrozenBudgetContext(
  taskId: string,
  contextPath: string,
): Promise<FrozenBudgetContext | undefined> {
  try {
    const frozen = (await readJson(contextPath)) as FrozenBudgetContext;
    if (frozen.taskId !== taskId || (frozen.status as unknown as string) !== 'PAUSED_BUDGET') {
      return undefined;
    }
    return frozen;
  } catch {
    return undefined;
  }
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
 * Build the governor + gate + enforcer triple the daemon runs with: caps
 * mapped from `[autonomous.budget]` (with the `--max-cost-day` override
 * applied to the daily USD cap) over the store's SQLite ledger when a
 * store is supplied (production), else the JSON-file ledger (tests /
 * store-less wiring).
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
    // pricing new calls is the planner/executor path's job and needs the
    // model that made the call, which the gate never sees.
    priceCard: {},
    caps,
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    gate: createDaemonBudgetGate(governor, caps),
    governor,
    enforcer: createBudgetEnforcer(governor, caps, ledger, options.now),
    ledger,
    ledgerPath,
    caps,
  };
}
