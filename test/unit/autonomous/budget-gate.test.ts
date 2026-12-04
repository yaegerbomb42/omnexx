import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDaemonBudgetGate } from '../../../src/autonomous/budget-gate.js';
import type { AutonomousConfig } from '../../../src/config/sections/autonomous.js';

const budget: AutonomousConfig['budget'] = {
  max_tokens_per_task_soft: 120_000,
  max_tokens_per_task_hard: 150_000,
  max_cost_usd_per_task: 0.5,
  max_tokens_per_hour: 1_000_000,
  max_cost_usd_per_hour: 3,
  max_tokens_per_day: 10_000_000,
  max_cost_usd_per_day: 25,
  max_unproductive_spend_usd: 2.5,
};

describe('daemon budget gate fail-closed behaviour', () => {
  let dir: string;
  let ledgerPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omnexx-budget-gate-'));
    ledgerPath = join(dir, 'budget_ledger.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('reports ok on an empty (missing) ledger', async () => {
    const { gate } = buildDaemonBudgetGate({ repoRoot: dir, budget, ledgerPath });
    await expect(gate.check(Date.now())).resolves.toEqual({ ok: true });
  });

  it('reports not-ok on a corrupt ledger instead of reading zero spend', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(
      ledgerPath,
      '[{"at":1,"usd":0.5,"tokens":"NaN-bait","taskId":"t","shipped":false}]',
      'utf8',
    );
    const { gate } = buildDaemonBudgetGate({ repoRoot: dir, budget, ledgerPath });

    const verdict = await gate.check(Date.now());
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('corrupt');

    // Still not-ok on the next cycle: the quarantine marker keeps it closed.
    const again = await gate.check(Date.now());
    expect(again.ok).toBe(false);
  });

  it('reports not-ok when recorded spend reaches the hourly cap', async () => {
    const now = Date.now();
    // The SHIP marker zeroes unproductive spend so the hourly window is
    // the only cap that trips (the circuit reason outranks window caps).
    writeFileSync(
      ledgerPath,
      JSON.stringify([
        { at: now - 1_000, usd: 3, tokens: 10, taskId: 't', shipped: false },
        { at: now - 500, usd: 0, tokens: 0, taskId: 't', shipped: true },
      ]),
      'utf8',
    );
    const { gate } = buildDaemonBudgetGate({ repoRoot: dir, budget, ledgerPath });
    const verdict = await gate.check(now);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('hourly spend cap');
  });
});
