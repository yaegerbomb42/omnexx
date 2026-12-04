import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BudgetGovernor,
  BudgetLedgerCorruptError,
  DaemonBudgetGovernor,
  JsonFileBudgetLedger,
  MemoryBudgetLedger,
} from './budgetGovernor.js';
import type {
  BudgetEvent,
  BudgetStorage,
  DaemonBudgetCaps,
  LedgerEntry,
  PriceCard,
} from './budgetGovernor.js';

const priceCard: PriceCard = { m: { input: 0.01, output: 0.02 } };

/** In-memory spend store shared across governor instances to simulate a restart. */
class MemoryStorage implements BudgetStorage {
  private spent = 0;

  load(): number {
    return this.spent;
  }

  save(value: number): void {
    this.spent = value;
  }
}

const call = (
  promptTokens: number,
  outputTokens: number,
): { promptTokens: number; outputTokens: number; model: string } => ({
  promptTokens,
  outputTokens,
  model: 'm',
});

describe('BudgetGovernor', () => {
  it('blocks an over-budget call and invokes the blocked prompt callback', () => {
    let prompted = 0;
    const governor = new BudgetGovernor({
      storage: new MemoryStorage(),
      priceCard,
      sessionCap: 1,
      onBlocked: () => {
        prompted += 1;
      },
    });

    expect(governor.check(call(50, 50)).allowed).toBe(false);
    expect(prompted).toBe(1);
  });

  it('allows an under-budget call without prompting', () => {
    let prompted = 0;
    const governor = new BudgetGovernor({
      storage: new MemoryStorage(),
      priceCard,
      sessionCap: 10,
      onBlocked: () => {
        prompted += 1;
      },
    });

    expect(governor.check(call(50, 50)).allowed).toBe(true);
    expect(prompted).toBe(0);
  });

  it('loads persisted spend after a restart and accounts for it', () => {
    const storage = new MemoryStorage();
    const first = new BudgetGovernor({ storage, priceCard, sessionCap: 2 });

    // Each call costs 1.5, so after the first call 1.5 is spent and 0.5 remains.
    expect(first.check(call(50, 50)).allowed).toBe(true);
    first.persist();

    let prompted = 0;
    const restarted = new BudgetGovernor({
      storage,
      priceCard,
      sessionCap: 2,
      onBlocked: () => {
        prompted += 1;
      },
    });

    // 1.5 (already spent) + 1.5 (next call) exceeds the 2 cap.
    expect(restarted.check(call(50, 50)).allowed).toBe(false);
    expect(prompted).toBe(1);
  });
});

describe('JsonFileBudgetLedger integrity', () => {
  let dir: string;
  let ledgerPath: string;

  const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
    at: 1_700_000_000_000,
    usd: 0.25,
    tokens: 1_000,
    taskId: 'task-1',
    shipped: false,
    ...over,
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omnexx-ledger-'));
    ledgerPath = join(dir, 'budget_ledger.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('reads a missing file as a legitimately empty ledger', () => {
    expect(new JsonFileBudgetLedger(ledgerPath).entries()).toEqual([]);
  });

  it('round-trips records through the atomic write with no tmp litter', () => {
    const ledger = new JsonFileBudgetLedger(ledgerPath);
    ledger.record(entry());
    ledger.record(entry({ at: 1_700_000_060_000, usd: 0.5, shipped: true }));
    expect(new JsonFileBudgetLedger(ledgerPath).entries()).toEqual([
      entry(),
      entry({ at: 1_700_000_060_000, usd: 0.5, shipped: true }),
    ]);
    const files = readdirSync(dir);
    expect(files).toEqual(['budget_ledger.json']);
  });

  it('fails closed on invalid JSON: quarantines, marks, and keeps throwing', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(ledgerPath, '{not json', 'utf8');
    const ledger = new JsonFileBudgetLedger(ledgerPath);

    expect(() => ledger.entries()).toThrow(BudgetLedgerCorruptError);
    // History is preserved in the quarantine file, not overwritten.
    const quarantined = readdirSync(dir).filter((f) => f.startsWith('budget_ledger.json.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0] as string), 'utf8')).toBe('{not json');
    expect(existsSync(`${ledgerPath}.corrupt`)).toBe(true);
    expect(errorSpy).toHaveBeenCalled();

    // The marker keeps reads fail-closed across instances (and restarts):
    // the quarantined file's absence must not read as "empty ledger".
    expect(() => new JsonFileBudgetLedger(ledgerPath).entries()).toThrow(BudgetLedgerCorruptError);

    // record() must not resurrect a fresh ledger over the corruption.
    expect(() => {
      ledger.record(entry());
    }).toThrow(BudgetLedgerCorruptError);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('fails closed on a malformed entry instead of summing NaN', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // tokens as a string and a missing `shipped` would previously slip past
    // the typeof filter and poison the governor's sums with NaN.
    writeFileSync(
      ledgerPath,
      JSON.stringify([{ at: 1, usd: 0.5, tokens: 'lots', taskId: 't' }]),
      'utf8',
    );
    expect(() => new JsonFileBudgetLedger(ledgerPath).entries()).toThrow(BudgetLedgerCorruptError);
  });

  it('fails closed on a non-finite amount smuggled through JSON (1e999)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(
      ledgerPath,
      '[{"at":1,"usd":1e999,"tokens":10,"taskId":"t","shipped":false}]',
      'utf8',
    );
    expect(() => new JsonFileBudgetLedger(ledgerPath).entries()).toThrow(BudgetLedgerCorruptError);
  });

  it('fails closed on a non-array root and on negative spend', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(ledgerPath, '{"at":1}', 'utf8');
    expect(() => new JsonFileBudgetLedger(ledgerPath).entries()).toThrow(BudgetLedgerCorruptError);

    rmSync(`${ledgerPath}.corrupt`, { force: true });
    writeFileSync(
      ledgerPath,
      JSON.stringify([{ at: 1, usd: -5, tokens: 10, taskId: 't', shipped: false }]),
      'utf8',
    );
    expect(() => new JsonFileBudgetLedger(ledgerPath).entries()).toThrow(BudgetLedgerCorruptError);
  });

  it('the governor refuses spend and opens the breaker on a corrupt ledger', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(ledgerPath, 'garbage', 'utf8');
    const governor = new DaemonBudgetGovernor({
      ledger: new JsonFileBudgetLedger(ledgerPath),
      priceCard,
    });
    const decision = governor.reserve('task-1', { tokens: 20, usd: 0.01 });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('BUDGET_LEDGER_CORRUPT');
    expect(governor.isCircuitOpen()).toBe(true);
  });

  it('record() rejects a malformed entry instead of poisoning the file', () => {
    const ledger = new JsonFileBudgetLedger(ledgerPath);
    ledger.record(entry());
    expect(() => {
      ledger.record(entry({ usd: Number.NaN }));
    }).toThrow(TypeError);
    expect(() => {
      ledger.record(entry({ tokens: -1 }));
    }).toThrow(TypeError);
    // History is intact and still readable.
    expect(ledger.entries()).toEqual([entry()]);
  });
});

describe('DaemonBudgetGovernor reserve/settle', () => {
  const makeGovernor = (
    caps: Partial<DaemonBudgetCaps> = {},
    events: BudgetEvent[] = [],
  ): { governor: DaemonBudgetGovernor; ledger: MemoryBudgetLedger } => {
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps,
      onEvent: (e) => events.push(e),
    });
    return { governor, ledger };
  };

  it('reserve allows under the caps without writing the ledger', () => {
    const { governor, ledger } = makeGovernor();
    const decision = governor.reserve('task-1', { tokens: 1000, usd: 0.01 });
    expect(decision.allowed).toBe(true);
    expect(ledger.entries()).toHaveLength(0);
  });

  it('reserve denies over the per-task hard cap without writing', () => {
    const events: BudgetEvent[] = [];
    const { governor, ledger } = makeGovernor({ taskHardTokens: 100 }, events);
    const decision = governor.reserve('task-1', { tokens: 101, usd: 0.01 });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('BUDGET_TASK_EXCEEDED');
    expect(decision.action).toBe('QUARANTINE');
    expect(ledger.entries()).toHaveLength(0);
    expect(events.map((e) => e.type)).toContain('TASK_CAP_TRIP');
  });

  it('reserve counts settled spend toward the hard cap', () => {
    const { governor } = makeGovernor({ taskHardTokens: 150 });
    governor.settle('task-1', { tokens: 100, usd: 0.01 });
    expect(governor.reserve('task-1', { tokens: 51, usd: 0.01 }).allowed).toBe(false);
    expect(governor.reserve('task-1', { tokens: 50, usd: 0.01 }).allowed).toBe(true);
    // A different task is unaffected by task-1's spend.
    expect(governor.reserve('task-2', { tokens: 100, usd: 0.01 }).allowed).toBe(true);
  });

  it('window denial carries a resumeAt past the window edge', () => {
    const now = 1_700_000_000_000;
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: { hourTokens: 1000 },
      now: () => now,
    });
    ledger.record({ at: now - 60_000, usd: 0, tokens: 900, taskId: 'task-0', shipped: false });
    const decision = governor.reserve('task-1', { tokens: 200, usd: 0 });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('BUDGET_WINDOW_EXCEEDED');
    expect(decision.resumeAt).toBe(now - 60_000 + 3_600_000);
  });

  it('settle writes the ledger and warns at the soft cap', () => {
    const events: BudgetEvent[] = [];
    const { governor, ledger } = makeGovernor({ taskSoftTokens: 100, taskSoftWarnAt: 0.8 }, events);
    governor.settle('task-1', { tokens: 85, usd: 0.02 });
    expect(ledger.entries()).toHaveLength(1);
    expect(governor.taskUsage('task-1')).toEqual({ tokens: 85, usd: 0.02 });
    expect(events.map((e) => e.type)).toContain('SOFT_CAP_WARNING');
  });

  it('ship resets unproductive spend and closes the circuit', () => {
    const { governor } = makeGovernor({ unproductiveUsd: 1 });
    governor.settle('task-1', { tokens: 10, usd: 1.5 });
    expect(governor.unproductiveSpend()).toBeCloseTo(1.5);
    expect(governor.isCircuitOpen()).toBe(true);
    expect(governor.reserve('task-2', { tokens: 1, usd: 0.01 }).code).toBe(
      'BUDGET_CIRCUIT_BREAKER',
    );
    governor.recordShip('task-1');
    expect(governor.unproductiveSpend()).toBe(0);
    expect(governor.isCircuitOpen()).toBe(false);
    expect(governor.reserve('task-2', { tokens: 1, usd: 0.01 }).allowed).toBe(true);
  });

  it('circuit state is derived from the ledger across restarts', () => {
    const ledger = new MemoryBudgetLedger();
    const first = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: { unproductiveUsd: 1 },
    });
    first.settle('task-1', { tokens: 10, usd: 2 });
    // A fresh governor over the same ledger (daemon restart) sees it open.
    const restarted = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: { unproductiveUsd: 1 },
    });
    expect(restarted.isCircuitOpen()).toBe(true);
    restarted.resetCircuitBreaker();
    expect(restarted.isCircuitOpen()).toBe(false);
    // The reset persists: another restart still sees it closed.
    const restartedAgain = new DaemonBudgetGovernor({
      ledger,
      priceCard: {},
      caps: { unproductiveUsd: 1 },
    });
    expect(restartedAgain.isCircuitOpen()).toBe(false);
  });

  it('circuit-reset marker survives a JSON ledger round-trip', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omnexx-ledger-'));
    const path = join(dir, 'budget_ledger.json');
    const first = new DaemonBudgetGovernor({
      ledger: new JsonFileBudgetLedger(path),
      priceCard: {},
      caps: { unproductiveUsd: 1 },
    });
    first.settle('task-1', { tokens: 10, usd: 2 });
    first.resetCircuitBreaker();
    // A fresh governor over the same file (daemon restart) must still see
    // the reset: the marker has to survive validateLedgerEntry on read.
    const restarted = new DaemonBudgetGovernor({
      ledger: new JsonFileBudgetLedger(path),
      priceCard: {},
      caps: { unproductiveUsd: 1 },
    });
    expect(restarted.unproductiveSpend()).toBe(0);
    expect(restarted.isCircuitOpen()).toBe(false);
  });

  it('recordUsage still reserves and settles in one step', () => {
    const ledger = new MemoryBudgetLedger();
    const governor = new DaemonBudgetGovernor({
      ledger,
      priceCard: { m: { input: 0.001, output: 0.002 } },
      caps: { taskHardTokens: 1000 },
    });
    const ok = governor.recordUsage('task-1', { promptTokens: 100, outputTokens: 50, model: 'm' });
    expect(ok.allowed).toBe(true);
    expect(ledger.entries()).toHaveLength(1);
    const denied = governor.recordUsage('task-1', {
      promptTokens: 900,
      outputTokens: 50,
      model: 'm',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('BUDGET_TASK_EXCEEDED');
    expect(ledger.entries()).toHaveLength(1);
  });
});
