/**
 * SQLite budget-ledger unification (`src/autonomous/budget-ledger-sqlite.ts`
 * + store `budget_entries`):
 *
 * - One spend source: gate/governor reads and status burn agree.
 * - The legacy JSON ledger migrates once (entries preserved, file renamed
 *   aside, no duplicate import on the next boot).
 * - Corruption fails closed: a corrupt JSON at migration, or a malformed
 *   SQLite row, makes reads throw and the gate report not-ok — never $0.
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDaemonBudgetGate,
  createDaemonBudgetGate,
} from '../../../src/autonomous/budget-gate.js';
import { SqliteBudgetLedger } from '../../../src/autonomous/budget-ledger-sqlite.js';
import { readBurn, type AutonomousPaths } from '../../../src/autonomous/state.js';
import { AutonomousStateStore } from '../../../src/autonomous/state-store.js';
import {
  BudgetLedgerCorruptError,
  DaemonBudgetGovernor,
  type LedgerEntry,
} from '../../../src/core/budgetGovernor.js';
import type { AutonomousConfig } from '../../../src/config/sections/autonomous.js';

const BUDGET: AutonomousConfig['budget'] = {
  max_tokens_per_task_soft: 120_000,
  max_tokens_per_task_hard: 150_000,
  max_cost_usd_per_task: 0.5,
  max_tokens_per_hour: 1_000_000,
  max_cost_usd_per_hour: 3,
  max_tokens_per_day: 10_000_000,
  max_cost_usd_per_day: 25,
  max_unproductive_spend_usd: 2.5,
};

async function openStore(dbPath = ':memory:'): Promise<AutonomousStateStore> {
  const store = new AutonomousStateStore({ repoRoot: '/tmp', dbPath });
  await store.open();
  return store;
}

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  at: 1_700_000_000_000,
  usd: 0.25,
  tokens: 100,
  taskId: 'task-1',
  shipped: false,
  ...over,
});

describe('SqliteBudgetLedger', () => {
  it('records and reads back entries, including markers', async () => {
    const store = await openStore();
    const ledger = new SqliteBudgetLedger(store);
    ledger.record(entry());
    ledger.record(entry({ at: 1_700_000_001_000, usd: 0, tokens: 0, shipped: true }));
    ledger.record(
      entry({ at: 1_700_000_002_000, usd: 0, tokens: 0, taskId: '', circuitReset: true }),
    );
    const entries = ledger.entries();
    expect(entries).toHaveLength(3);
    expect(entries[1]?.shipped).toBe(true);
    expect(entries[2]?.circuitReset).toBe(true);
    store.close();
  });

  it('rejects a malformed entry on write', async () => {
    const store = await openStore();
    const ledger = new SqliteBudgetLedger(store);
    expect(() => ledger.record(entry({ usd: Number.NaN }))).toThrow(TypeError);
    expect(ledger.entries()).toHaveLength(0);
    store.close();
  });

  it('migrates the JSON ledger once: entries preserved, file renamed, no re-import', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omnexx-ledger-mig-'));
    const jsonPath = join(dir, 'budget_ledger.json');
    const jsonEntries = [
      entry({ usd: 1.5 }),
      entry({ at: 1_700_000_001_000, usd: 0, tokens: 0, shipped: true }),
      entry({ at: 1_700_000_002_000, usd: 0.5, taskId: 'task-2' }),
    ];
    writeFileSync(jsonPath, JSON.stringify(jsonEntries));
    const store = await openStore();

    const ledger = new SqliteBudgetLedger(store, { jsonLedgerPath: jsonPath });
    expect(ledger.entries()).toEqual(jsonEntries);
    // The governor sees the migrated unproductive spend (post-SHIP only).
    const governor = new DaemonBudgetGovernor({ ledger, priceCard: {} });
    expect(governor.unproductiveSpend()).toBeCloseTo(0.5);
    // Source renamed aside; a second boot does not import again.
    expect(existsSync(jsonPath)).toBe(false);
    expect(readdirSync(dir).some((f) => f.startsWith('budget_ledger.json.migrated-'))).toBe(true);
    const second = new SqliteBudgetLedger(store, { jsonLedgerPath: jsonPath });
    expect(second.entries()).toHaveLength(3);
    store.close();
  });

  it('a corrupt JSON ledger fails closed at migration (gate not-ok)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omnexx-ledger-corrupt-'));
    const jsonPath = join(dir, 'budget_ledger.json');
    writeFileSync(jsonPath, '{"not": "an array"');
    const store = await openStore();

    const ledger = new SqliteBudgetLedger(store, { jsonLedgerPath: jsonPath });
    expect(() => ledger.entries()).toThrow(BudgetLedgerCorruptError);
    expect(() => ledger.record(entry())).toThrow(BudgetLedgerCorruptError);

    const governor = new DaemonBudgetGovernor({ ledger, priceCard: {} });
    const gate = createDaemonBudgetGate(governor, {
      hourTokens: 1_000_000,
      hourUsd: 3,
      dayTokens: 10_000_000,
      dayUsd: 25,
      unproductiveUsd: 2.5,
    });
    const check = await gate.check(Date.now());
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/corrupt|circuit/i);

    // Human recovery: clear the flag and accounting resumes from SQLite.
    ledger.clearJsonCorruption();
    expect(ledger.entries()).toEqual([]);
    store.close();
  });

  it('a malformed SQLite row fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omnexx-ledger-row-'));
    const dbPath = join(dir, 'autonomous.db');
    const store = await openStore(dbPath);
    const ledger = new SqliteBudgetLedger(store);
    ledger.record(entry());
    store.close();

    // Hand-corrupt a row the way a buggy writer or manual edit could.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE budget_entries SET usd = -5').run();
    db.close();

    const reopened = await openStore(dbPath);
    const ledger2 = new SqliteBudgetLedger(reopened);
    expect(() => ledger2.entries()).toThrow(BudgetLedgerCorruptError);
    reopened.close();
  });

  it('status burn matches the gate spend from the same entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omnexx-ledger-burn-'));
    const dbPath = join(dir, 'autonomous.db');
    const store = await openStore(dbPath);
    const now = Date.now();
    const { gate, governor, enforcer } = buildDaemonBudgetGate({
      repoRoot: dir,
      budget: BUDGET,
      store,
      now: () => now,
    });
    enforcer.settle('task-1', { tokens: 500, usd: 1.25 });
    governor.recordShip('task-1');
    enforcer.settle('task-2', { tokens: 250, usd: 0.75 });

    const windows = governor.windowUsage(now);
    const storeBurn = store.budgetBurn(now);
    expect(storeBurn.tokens24h).toBe(windows.dayTokens);
    expect(storeBurn.cost24hUsd).toBeCloseTo(windows.dayUsd);
    expect(storeBurn.unproductiveSpendUsd).toBeCloseTo(0.75);
    expect((await gate.check(now)).ok).toBe(true);

    const paths = { dbPath } as AutonomousPaths;
    const burn = await readBurn(paths, now);
    expect(burn.tokens24h).toBe(windows.dayTokens);
    expect(burn.cost24hUsd).toBeCloseTo(windows.dayUsd);
    expect(burn.unproductiveSpendUsd).toBeCloseTo(0.75);
    expect(burn.ledgerError).toBeUndefined();
    store.close();
  });
});
