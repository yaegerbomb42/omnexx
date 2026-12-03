import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BudgetGovernor,
  BudgetLedgerCorruptError,
  DaemonBudgetGovernor,
  JsonFileBudgetLedger,
} from './budgetGovernor.js';
import type { BudgetStorage, LedgerEntry, PriceCard } from './budgetGovernor.js';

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
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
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
    expect(() => ledger.record(entry())).toThrow(BudgetLedgerCorruptError);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('fails closed on a malformed entry instead of summing NaN', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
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
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(
      ledgerPath,
      '[{"at":1,"usd":1e999,"tokens":10,"taskId":"t","shipped":false}]',
      'utf8',
    );
    expect(() => new JsonFileBudgetLedger(ledgerPath).entries()).toThrow(BudgetLedgerCorruptError);
  });

  it('fails closed on a non-array root and on negative spend', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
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
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(ledgerPath, 'garbage', 'utf8');
    const governor = new DaemonBudgetGovernor({
      ledger: new JsonFileBudgetLedger(ledgerPath),
      priceCard,
    });
    const decision = governor.recordUsage('task-1', call(10, 10));
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('BUDGET_LEDGER_CORRUPT');
    expect(governor.isCircuitOpen()).toBe(true);
  });

  it('record() rejects a malformed entry instead of poisoning the file', () => {
    const ledger = new JsonFileBudgetLedger(ledgerPath);
    ledger.record(entry());
    expect(() => ledger.record(entry({ usd: Number.NaN }))).toThrow(TypeError);
    expect(() => ledger.record(entry({ tokens: -1 }))).toThrow(TypeError);
    // History is intact and still readable.
    expect(ledger.entries()).toEqual([entry()]);
  });
});
