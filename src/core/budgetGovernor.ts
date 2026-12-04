import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { readJson, writeFileAtomicSync, writeJsonAtomic } from './atomic.js';

/** Price per token for a model's input and output. */
export interface ModelPrices {
  input: number;
  output: number;
}

/** Maps a model name to its per-token input/output prices. */
export type PriceCard = Readonly<Record<string, ModelPrices>>;

/** Persistence backing store for the governor's cumulative spend. */
export interface BudgetStorage {
  load(): number;
  save(spent: number): void;
}

/** Options for constructing a {@link BudgetGovernor}. */
export interface BudgetGovernorOptions {
  storage: BudgetStorage;
  priceCard: PriceCard;
  sessionCap: number;
  /** Invoked when a call is blocked so the host can prompt the user. */
  onBlocked?: () => void;
  /** Clock source, injectable for tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Interval between automatic persistence flushes (default: one minute). */
  persistIntervalMs?: number;
}

/**
 * A pre-flight budget governor: it estimates the cost of the next tool call and
 * blocks it when doing so would exceed the session cap. The cumulative spend is
 * persisted every minute so it survives restarts.
 */
export class BudgetGovernor {
  private readonly storage: BudgetStorage;
  private readonly priceCard: PriceCard;
  private readonly sessionCap: number;
  private readonly onBlocked: (() => void) | undefined;
  private readonly now: () => number;
  private readonly persistIntervalMs: number;
  private spent: number;
  private lastPersistedAt: number;

  constructor(options: BudgetGovernorOptions) {
    this.storage = options.storage;
    this.priceCard = options.priceCard;
    this.sessionCap = options.sessionCap;
    this.onBlocked = options.onBlocked;
    this.now = options.now ?? Date.now;
    this.persistIntervalMs = options.persistIntervalMs ?? 60_000;
    this.spent = this.storage.load();
    this.lastPersistedAt = this.now();
  }

  /**
   * Estimate the cost of the next call and decide whether it is allowed under
   * the session cap. When blocked, the blocked-prompt callback is invoked.
   */
  check(call: { promptTokens: number; outputTokens: number; model: string }): {
    allowed: boolean;
  } {
    const cost = this.estimateCost(call.promptTokens, call.outputTokens, call.model);
    if (this.spent + cost > this.sessionCap) {
      this.onBlocked?.();
      return { allowed: false };
    }
    this.spent += cost;
    this.maybePersist();
    return { allowed: true };
  }

  /** Force a persistence flush (e.g., before shutdown or for tests). */
  persist(): void {
    this.storage.save(this.spent);
    this.lastPersistedAt = this.now();
  }

  private estimateCost(promptTokens: number, outputTokens: number, model: string): number {
    const prices = this.priceCard[model];
    if (prices === undefined) return 0;
    return promptTokens * prices.input + outputTokens * prices.output;
  }

  private maybePersist(): void {
    if (this.now() - this.lastPersistedAt >= this.persistIntervalMs) {
      this.storage.save(this.spent);
      this.lastPersistedAt = this.now();
    }
  }
}

// ---------------------------------------------------------------------------
// Budget governor v2: daemon buckets
// ---------------------------------------------------------------------------

/** One recorded model call (or a zero-cost SHIP marker) in the daemon ledger. */
export interface LedgerEntry {
  at: number;
  usd: number;
  tokens: number;
  taskId: string;
  /** True for the zero-cost marker a SHIP writes; resets the unproductive-spend clock. */
  shipped: boolean;
  /**
   * True for the zero-cost marker a human circuit reset writes. Like a SHIP
   * marker it breaks the unproductive-spend run, so the derived circuit state
   * stays closed across restarts until new unproductive spend accrues.
   */
  circuitReset?: boolean;
}

/** Persistence for the daemon's rolling spend ledger. */
export interface BudgetLedger {
  entries(): LedgerEntry[];
  record(entry: LedgerEntry): void;
}

/**
 * The ledger on disk is unreadable or malformed. Thrown by
 * {@link JsonFileBudgetLedger.entries} (and therefore by `record`, which reads
 * first) so spend accounting fails closed: the budget gate turns this into
 * not-ok and the governor opens its circuit breaker, instead of the old
 * behaviour of silently reading zero spend and overwriting history.
 */
export class BudgetLedgerCorruptError extends Error {
  readonly path: string;
  /** Where the corrupt file was quarantined, when the rename succeeded. */
  readonly quarantinedTo: string | undefined;

  constructor(path: string, reason: string, quarantinedTo?: string, cause?: unknown) {
    super(
      `budget ledger at ${path} is corrupt: ${reason}` +
        (quarantinedTo !== undefined ? ` (quarantined to ${quarantinedTo})` : ''),
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'BudgetLedgerCorruptError';
    this.path = path;
    this.quarantinedTo = quarantinedTo;
  }
}

/**
 * Strict shape check for one ledger entry. Every field must be present and
 * well-typed, numbers finite and non-negative — a single malformed entry
 * poisons the ledger (returns null) rather than slipping NaN/Infinity into
 * the governor's sums, where every cap comparison would silently pass.
 */
function validateLedgerEntry(raw: unknown): LedgerEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as Record<string, unknown>;
  const { at, usd, tokens, taskId, shipped } = e;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return null;
  if (typeof taskId !== 'string') return null;
  if (typeof shipped !== 'boolean') return null;
  const circuitReset = e['circuitReset'];
  if (circuitReset !== undefined && typeof circuitReset !== 'boolean') return null;
  return {
    at,
    usd,
    tokens,
    taskId,
    shipped,
    ...(circuitReset !== undefined ? { circuitReset } : {}),
  };
}

/** In-memory ledger (tests, or a daemon that persists elsewhere). */
export class MemoryBudgetLedger implements BudgetLedger {
  private list: LedgerEntry[] = [];

  entries(): LedgerEntry[] {
    return [...this.list];
  }

  record(entry: LedgerEntry): void {
    if (validateLedgerEntry(entry) === null) {
      throw new TypeError(`malformed ledger entry: ${JSON.stringify(entry)}`);
    }
    this.list.push(entry);
  }
}

/**
 * JSON-file ledger under `.omnexx/` (default `budget_ledger.json`). The
 * production daemon ledger is SQLite (`SqliteBudgetLedger` over the state
 * store's `budget_entries` table); this JSON ledger remains as the
 * one-boot migration source for pre-unification installs and as a test
 * seam. The shared table name `budget_ledger` is kept as the file stem.
 *
 * Integrity contract (fail closed):
 * - Writes are crash-safe (fsync'd atomic rename, random tmp suffix).
 * - A missing file is a legitimately empty ledger.
 * - Anything else unreadable — bad JSON, a non-array root, one malformed
 *   entry — is corruption: the file is quarantined to
 *   `budget_ledger.json.corrupt-<timestamp>-<rand>`, a `budget_ledger.json.corrupt`
 *   marker is left behind, and {@link BudgetLedgerCorruptError} is thrown.
 *   The marker keeps every later read (including after a restart, when the
 *   quarantined file's absence would otherwise read as "empty") fail-closed
 *   until a human inspects the quarantine and removes the marker.
 * - `record()` reads first, so corruption makes it throw instead of
 *   overwriting history with a fresh one-entry ledger.
 */
export class JsonFileBudgetLedger implements BudgetLedger {
  constructor(private readonly path: string) {}

  private get corruptMarkerPath(): string {
    return `${this.path}.corrupt`;
  }

  entries(): LedgerEntry[] {
    if (existsSync(this.corruptMarkerPath)) {
      throw new BudgetLedgerCorruptError(
        this.path,
        'previously quarantined; inspect the .corrupt-* file, restore or repair the ledger, ' +
          'then remove the .corrupt marker to recover',
      );
    }
    let raw: string;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw this.quarantine(`unreadable ledger: ${(err as Error).message}`, err);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw this.quarantine(`invalid JSON: ${(err as Error).message}`, err);
    }
    if (!Array.isArray(parsed)) {
      throw this.quarantine('ledger root is not an array');
    }
    const entries: LedgerEntry[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const entry = validateLedgerEntry(parsed[i]);
      if (entry === null) {
        throw this.quarantine(`entry ${i} is malformed: ${JSON.stringify(parsed[i])}`);
      }
      entries.push(entry);
    }
    return entries;
  }

  record(entry: LedgerEntry): void {
    // Validate before writing: a malformed entry (e.g. a NaN cost from a
    // pricing slip) must fail here, loudly, instead of poisoning the file
    // so the next read quarantines the whole history.
    if (validateLedgerEntry(entry) === null) {
      throw new TypeError(`malformed ledger entry: ${JSON.stringify(entry)}`);
    }
    // Reads first: on corruption this throws before any write, so history is
    // never silently replaced by a fresh ledger.
    const all = [...this.entries(), entry];
    // Drop anything older than the longest window (24 h) plus an hour of slack.
    const cutoff = entry.at - 25 * 3_600_000;
    const kept = all.filter((e) => e.at > cutoff);
    writeFileAtomicSync(this.path, `${JSON.stringify(kept)}\n`);
  }

  /** Quarantine the corrupt file, leave the fail-closed marker, log loudly. */
  private quarantine(reason: string, cause?: unknown): BudgetLedgerCorruptError {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantinedTo = `${this.path}.corrupt-${stamp}-${randomBytes(3).toString('hex')}`;
    let moved: string | undefined;
    try {
      renameSync(this.path, quarantinedTo);
      moved = quarantinedTo;
    } catch {
      // The file may already be gone (unreadable-ledger path); the marker
      // below still keeps reads fail-closed.
    }
    try {
      writeFileAtomicSync(
        this.corruptMarkerPath,
        `${JSON.stringify({ at: Date.now(), reason, quarantinedTo: moved ?? null }, null, 2)}\n`,
      );
    } catch {
      // Marker write failed; the thrown error still fails this read closed.
    }
    console.error(
      `[omnexx] BUDGET LEDGER CORRUPT at ${this.path}: ${reason}. ` +
        `Quarantined to ${moved ?? '(rename failed)'}. ` +
        `Budget enforcement is fail-closed until a human inspects the quarantine and removes ${this.corruptMarkerPath}.`,
    );
    return new BudgetLedgerCorruptError(this.path, reason, moved, cause);
  }
}

export interface DaemonBudgetCaps {
  /** Per-task soft token cap; warns at `taskSoftWarnAt` of it. */
  taskSoftTokens: number;
  taskSoftWarnAt: number;
  /** Per-task hard caps; tripping aborts the task to QUARANTINE. */
  taskHardTokens: number;
  taskHardUsd: number;
  /** Rolling 1 h window caps; tripping suspends until the window frees. */
  hourTokens: number;
  hourUsd: number;
  /** Rolling 24 h window caps. */
  dayTokens: number;
  dayUsd: number;
  /** Consecutive spend with zero SHIPs that opens the global circuit breaker. */
  unproductiveUsd: number;
}

export const DEFAULT_DAEMON_CAPS: DaemonBudgetCaps = {
  taskSoftTokens: 120_000,
  taskSoftWarnAt: 0.8,
  taskHardTokens: 150_000,
  taskHardUsd: 0.5,
  hourTokens: 1_000_000,
  hourUsd: 3.0,
  dayTokens: 10_000_000,
  dayUsd: 25.0,
  unproductiveUsd: 2.5,
};

export type BudgetEventType =
  'SOFT_CAP_WARNING' | 'TASK_CAP_TRIP' | 'WINDOW_CAP_PAUSE' | 'CIRCUIT_BREAKER_TRIP';

export interface BudgetEvent {
  type: BudgetEventType;
  taskId?: string | undefined;
  detail: string;
  /** When a paused window frees (WINDOW_CAP_PAUSE only). */
  resumeAt?: number | undefined;
}

export type BudgetAction = 'QUARANTINE' | 'BUDGET_PAUSE' | 'CIRCUIT_BREAKER';

export interface UsageDecision {
  allowed: boolean;
  /** Machine code for the abort path (e.g. `BUDGET_TASK_EXCEEDED`). */
  code?: string | undefined;
  action?: BudgetAction | undefined;
  resumeAt?: number | undefined;
  detail?: string | undefined;
}

export interface DaemonBudgetGovernorOptions {
  ledger: BudgetLedger;
  priceCard: PriceCard;
  caps?: Partial<DaemonBudgetCaps>;
  onEvent?: (event: BudgetEvent) => void;
  now?: () => number;
}

/** Frozen task context written by {@link DaemonBudgetGovernor.freezeTask}. */
export interface FrozenContext {
  taskId: string;
  /** `refs/omnexx/wip/<task-id>` commit the worktree was checkpointed to. */
  commit: string;
  /** Compacted message array, restored verbatim on thaw. */
  messages: unknown[];
  stepCursor: number;
  frozenAt: number;
  status: 'PAUSED_BUDGET';
  /** Budget refusal code that froze the task (e.g. `BUDGET_WINDOW_EXCEEDED`). */
  budgetCode?: string;
  /** Earliest epoch ms the task may resume, when the refusal carried one. */
  resumeAt?: number;
}

/** Grace for the in-flight tool call to finish before a freeze checkpoints. */
export const FREEZE_GRACE_MS = 15_000;

/**
 * Four concurrent buckets over one ledger: per-task soft/hard, rolling hour, rolling day,
 * plus the unproductive-spend circuit breaker. The single-session `BudgetGovernor.check()`
 * above is untouched; this class is the daemon's governor and shares its price card.
 */
export class DaemonBudgetGovernor {
  private readonly ledger: BudgetLedger;
  private readonly priceCard: PriceCard;
  private readonly caps: DaemonBudgetCaps;
  private readonly onEvent: ((event: BudgetEvent) => void) | undefined;
  private readonly now: () => number;
  /** Latch so CIRCUIT_BREAKER_TRIP is emitted once per open episode. */
  private circuitTripNotified = false;
  private readonly pausedUntil = new Map<string, number>();

  constructor(options: DaemonBudgetGovernorOptions) {
    this.ledger = options.ledger;
    this.priceCard = options.priceCard;
    this.caps = { ...DEFAULT_DAEMON_CAPS, ...options.caps };
    this.onEvent = options.onEvent;
    this.now = options.now ?? Date.now;
  }

  /** Spend for one task (all time in the ledger). */
  taskUsage(taskId: string): { tokens: number; usd: number } {
    return this.ledger.entries().reduce(
      (s, e) => {
        if (e.taskId !== taskId || e.shipped) return s;
        return { tokens: s.tokens + e.tokens, usd: s.usd + e.usd };
      },
      { tokens: 0, usd: 0 },
    );
  }

  /** Spend in the rolling hour and day windows. */
  windowUsage(now: number = this.now()): {
    hourTokens: number;
    hourUsd: number;
    dayTokens: number;
    dayUsd: number;
  } {
    const entries = this.ledger.entries();
    const sum = (windowMs: number): { tokens: number; usd: number } =>
      entries.reduce(
        (s, e) => {
          if (e.at <= now - windowMs || e.shipped) return s;
          return { tokens: s.tokens + e.tokens, usd: s.usd + e.usd };
        },
        { tokens: 0, usd: 0 },
      );
    const hour = sum(3_600_000);
    const day = sum(24 * 3_600_000);
    return { hourTokens: hour.tokens, hourUsd: hour.usd, dayTokens: day.tokens, dayUsd: day.usd };
  }

  /** Consecutive spend since the last SHIP (or human circuit-reset) marker. */
  unproductiveSpend(): number {
    const entries = this.ledger.entries();
    let sum = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e === undefined) break;
      if (e.shipped || e.circuitReset) break;
      sum += e.usd;
    }
    return sum;
  }

  /**
   * Unproductive-spend circuit state, DERIVED from the ledger at check time:
   * open exactly when the spend since the last SHIP/reset marker has reached
   * the cap. Restart-safe by construction — a daemon that dies with the
   * circuit open boots with it still open, instead of resuming spend.
   */
  isCircuitOpen(): boolean {
    let spend: number;
    try {
      spend = this.unproductiveSpend();
    } catch (err) {
      // A corrupt ledger is an open circuit: refuse spend until inspected.
      if (err instanceof BudgetLedgerCorruptError) return true;
      throw err;
    }
    return spend > 0 && spend >= this.caps.unproductiveUsd;
  }

  /**
   * Human inspection is done; close the breaker so tasks may run again. The
   * reset is persisted as a zero-cost ledger marker, so the derived state
   * stays closed across restarts until new unproductive spend accrues.
   */
  resetCircuitBreaker(): void {
    this.ledger.record({
      at: this.now(),
      usd: 0,
      tokens: 0,
      taskId: '',
      shipped: false,
      circuitReset: true,
    });
    this.circuitTripNotified = false;
  }

  /** Record a SHIP: resets the unproductive-spend clock. */
  recordShip(taskId: string): void {
    this.ledger.record({ at: this.now(), usd: 0, tokens: 0, taskId, shipped: true });
    this.circuitTripNotified = false;
  }

  /**
   * Pre-flight a model call against every cap WITHOUT recording it: the
   * caller reserves the call's worst-case estimate, runs the call, then
   * {@link settle}s the actuals. A denied reservation means the call must not
   * run at all — the returned decision carries the abort action
   * (`QUARANTINE` on a task-cap trip, `BUDGET_PAUSE` on a window trip,
   * `CIRCUIT_BREAKER` on unproductive spend).
   *
   * The unproductive-spend circuit is checked in its current (derived)
   * state; a call that crosses the cap is allowed to settle, after which the
   * derived state opens and further reservations are refused. Overshoot is
   * therefore bounded by one call's actuals.
   *
   * A corrupt ledger fails closed: the call is refused and the circuit
   * breaker opens for human inspection, rather than the read error escaping
   * as an exception or (worse) the spend reading as zero.
   */
  reserve(taskId: string, estimate: { tokens: number; usd: number }): UsageDecision {
    try {
      return this.reserveChecked(taskId, estimate);
    } catch (err) {
      if (err instanceof BudgetLedgerCorruptError) {
        this.emit({
          type: 'CIRCUIT_BREAKER_TRIP',
          taskId,
          detail: `budget ledger corrupt; refusing spend until inspected: ${err.message}`,
        });
        return {
          allowed: false,
          code: 'BUDGET_LEDGER_CORRUPT',
          action: 'CIRCUIT_BREAKER',
          detail: err.message,
        };
      }
      throw err;
    }
  }

  private reserveChecked(taskId: string, estimate: { tokens: number; usd: number }): UsageDecision {
    // Surface ledger corruption to reserve()'s fail-closed handler before
    // isCircuitOpen() folds it into a plain open-circuit refusal.
    this.ledger.entries();
    const now = this.now();
    if (this.isCircuitOpen()) {
      return {
        allowed: false,
        code: 'BUDGET_CIRCUIT_BREAKER',
        action: 'CIRCUIT_BREAKER',
        detail: 'global circuit breaker open: unproductive spend with zero SHIPs',
      };
    }
    const paused = this.pausedUntil.get(taskId);
    if (paused !== undefined && now < paused) {
      return {
        allowed: false,
        code: 'BUDGET_PAUSED',
        action: 'BUDGET_PAUSE',
        resumeAt: paused,
        detail: `task paused until ${new Date(paused).toISOString()}`,
      };
    }
    if (paused !== undefined) this.pausedUntil.delete(taskId);

    const { tokens, usd: cost } = estimate;
    const task = this.taskUsage(taskId);

    if (
      task.tokens + tokens > this.caps.taskHardTokens ||
      task.usd + cost > this.caps.taskHardUsd
    ) {
      this.emit({
        type: 'TASK_CAP_TRIP',
        taskId,
        detail: `task ${taskId} hit the hard cap (${task.tokens + tokens} tokens / $${(task.usd + cost).toFixed(4)})`,
      });
      return {
        allowed: false,
        code: 'BUDGET_TASK_EXCEEDED',
        action: 'QUARANTINE',
        detail: `per-task hard cap exceeded (${this.caps.taskHardTokens} tokens / $${this.caps.taskHardUsd})`,
      };
    }

    const windows = this.windowUsage(now);
    const hourTrip =
      windows.hourTokens + tokens > this.caps.hourTokens ||
      windows.hourUsd + cost > this.caps.hourUsd;
    const dayTrip =
      windows.dayTokens + tokens > this.caps.dayTokens || windows.dayUsd + cost > this.caps.dayUsd;
    if (hourTrip || dayTrip) {
      const windowMs = hourTrip ? 3_600_000 : 24 * 3_600_000;
      const caps = hourTrip
        ? { tokens: this.caps.hourTokens, usd: this.caps.hourUsd }
        : { tokens: this.caps.dayTokens, usd: this.caps.dayUsd };
      // Resume when the window has freed enough headroom for THIS call, not
      // merely dropped to the cap: target = cap − estimate.
      const resumeAt = this.windowRollsAt(
        windowMs,
        {
          tokens: Math.max(0, caps.tokens - tokens),
          usd: Math.max(0, caps.usd - cost),
        },
        now,
      );
      this.pausedUntil.set(taskId, resumeAt);
      this.emit({
        type: 'WINDOW_CAP_PAUSE',
        taskId,
        detail: `${hourTrip ? 'hourly' : 'daily'} window cap reached`,
        resumeAt,
      });
      return {
        allowed: false,
        code: 'BUDGET_WINDOW_EXCEEDED',
        action: 'BUDGET_PAUSE',
        resumeAt,
        detail: `${hourTrip ? 'hourly' : 'daily'} rolling window cap reached; resumes ${new Date(resumeAt).toISOString()}`,
      };
    }

    return { allowed: true };
  }

  /**
   * Record a completed (or abandoned-but-possibly-billed) call's actuals
   * against the ledger, after a successful {@link reserve}. Emits the
   * soft-cap warning and, once per open episode, the circuit-breaker trip.
   */
  settle(taskId: string, actual: { tokens: number; usd: number }): void {
    this.ledger.record({
      at: this.now(),
      usd: actual.usd,
      tokens: actual.tokens,
      taskId,
      shipped: false,
    });
    const task = this.taskUsage(taskId);
    if (task.tokens >= this.caps.taskSoftTokens * this.caps.taskSoftWarnAt) {
      this.emit({
        type: 'SOFT_CAP_WARNING',
        taskId,
        detail: `task ${taskId} at ${task.tokens} / ${this.caps.taskSoftTokens} soft-cap tokens`,
      });
    }
    if (this.isCircuitOpen() && !this.circuitTripNotified) {
      this.circuitTripNotified = true;
      this.emit({
        type: 'CIRCUIT_BREAKER_TRIP',
        detail: `$${this.unproductiveSpend().toFixed(2)} spent with zero SHIPs; pausing for human inspection`,
      });
    }
  }

  /**
   * Pre-flight check for the next model call, then record it when allowed.
   * Reserve→settle in one step for callers that already know the call's
   * token counts; the executor/planner path reserves a worst-case estimate
   * before the call and settles actuals after.
   */
  recordUsage(
    taskId: string,
    call: { promptTokens: number; outputTokens: number; model: string },
  ): UsageDecision {
    const estimate = {
      tokens: call.promptTokens + call.outputTokens,
      usd: this.estimateCost(call.promptTokens, call.outputTokens, call.model),
    };
    const decision = this.reserve(taskId, estimate);
    if (!decision.allowed) return decision;
    this.settle(taskId, estimate);
    return { allowed: true };
  }

  /**
   * Mid-task freeze: wait for the in-flight tool call (15 s grace), checkpoint the
   * worktree via the injected `checkpoint()`, then serialize the compacted messages +
   * step cursor to `contextPath`. The task resumes from {@link thawTask} exactly.
   */
  async freezeTask(
    taskId: string,
    opts: {
      messages: unknown[];
      stepCursor: number;
      contextPath: string;
      checkpoint: () => Promise<string>;
      waitForCurrentCall?: () => Promise<void>;
      /** Budget refusal code that froze the task; persisted for resume decisions. */
      budgetCode?: string;
      /** Earliest resume time from the refusal, when it carried one. */
      resumeAt?: number;
    },
  ): Promise<FrozenContext> {
    if (opts.waitForCurrentCall) {
      await Promise.race([
        opts.waitForCurrentCall(),
        new Promise<void>((resolve) => setTimeout(resolve, FREEZE_GRACE_MS)),
      ]);
    }
    const commit = await opts.checkpoint();
    const frozen: FrozenContext = {
      taskId,
      commit,
      messages: opts.messages,
      stepCursor: opts.stepCursor,
      frozenAt: this.now(),
      status: 'PAUSED_BUDGET',
      ...(opts.budgetCode !== undefined ? { budgetCode: opts.budgetCode } : {}),
      ...(opts.resumeAt !== undefined ? { resumeAt: opts.resumeAt } : {}),
    };
    await writeJsonAtomic(opts.contextPath, frozen);
    return frozen;
  }

  /** Restore a frozen context exactly as {@link freezeTask} wrote it. */
  async thawTask(taskId: string, contextPath: string): Promise<FrozenContext> {
    const frozen = (await readJson(contextPath)) as FrozenContext;
    if (frozen.taskId !== taskId || (frozen.status as unknown as string) !== 'PAUSED_BUDGET') {
      throw new Error(`no PAUSED_BUDGET context for ${taskId} at ${contextPath}`);
    }
    this.pausedUntil.delete(taskId);
    return frozen;
  }

  /**
   * Read a frozen context without thawing it (no pausedUntil mutation, no
   * throw on a missing/mismatched file) — for resume decisions that only
   * need the refusal code and resume time.
   */
  async peekFrozenContext(taskId: string, contextPath: string): Promise<FrozenContext | undefined> {
    try {
      const frozen = (await readJson(contextPath)) as FrozenContext;
      if (frozen.taskId !== taskId || (frozen.status as unknown as string) !== 'PAUSED_BUDGET') {
        return undefined;
      }
      return frozen;
    } catch {
      return undefined;
    }
  }

  /**
   * When the rolling window's spend will have dropped to the caps: the moment the oldest
   * entries that must expire fall out of the window. Returns `now` if already under.
   */
  private windowRollsAt(
    windowMs: number,
    target: { tokens: number; usd: number },
    now: number,
  ): number {
    const inWindow = this.ledger
      .entries()
      .filter((e) => e.at > now - windowMs && !e.shipped)
      .sort((a, b) => a.at - b.at);
    let tokens = inWindow.reduce((s, e) => s + e.tokens, 0);
    let usd = inWindow.reduce((s, e) => s + e.usd, 0);
    for (const e of inWindow) {
      if (tokens <= target.tokens && usd <= target.usd) break;
      tokens -= e.tokens;
      usd -= e.usd;
      if (tokens <= target.tokens && usd <= target.usd) return e.at + windowMs;
    }
    return now;
  }

  private emit(event: BudgetEvent): void {
    this.onEvent?.(event);
  }

  private estimateCost(promptTokens: number, outputTokens: number, model: string): number {
    const prices = this.priceCard[model];
    if (prices === undefined) return 0;
    return promptTokens * prices.input + outputTokens * prices.output;
  }
}

/** Default freeze/thaw context path for a task: `.omnexx/wip/<task-id>.context.json`. */
export const daemonContextPath = (repoRoot: string, taskId: string): string =>
  `${repoRoot}/.omnexx/wip/${taskId}.context.json`;
