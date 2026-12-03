/**
 * SQLite-backed budget ledger: the daemon's single spend source.
 *
 * Historically the budget gate read `.omnexx/budget_ledger.json` while
 * `daemon status` read the SQLite `budget_ledger` window aggregates that
 * nothing wrote — status always showed $0 while real spend accumulated in
 * JSON. This ledger stores one row per model call in the state store's
 * `budget_entries` table, behind the same {@link BudgetLedger} interface
 * the governor and gate already consume, so gate, governor, and status
 * burn all read the same numbers.
 *
 * Migration: on first construction, any existing JSON ledger is imported
 * (strictly validated) and renamed aside; the JSON file is a migration
 * source for that one boot only and is never written again. A corrupt
 * JSON ledger fails closed: the file is quarantined to
 * `budget_ledger.json.corrupt-<stamp>-<rand>` with a `.corrupt` marker, a
 * corruption flag is persisted in `budget_ledger_meta`, and every
 * read/write throws {@link BudgetLedgerCorruptError} until a human repairs
 * the quarantine and calls {@link SqliteBudgetLedger.clearJsonCorruption}.
 * (The JSON read is done here, strictly, rather than via
 * `JsonFileBudgetLedger.entries()`, which silently drops malformed
 * entries — a migrated ledger must never lose spend silently.)
 *
 * Fail-closed contract: any store read/write failure (malformed row,
 * unreadable DB, store not open) surfaces as
 * {@link BudgetLedgerCorruptError}, which the gate turns into not-ok and
 * the call path turns into a budget refusal — never zero spend.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { BudgetLedger, LedgerEntry } from '../core/budgetGovernor.js';

/**
 * The budget ledger is unreadable or malformed. Thrown by the ledger
 * implementations so spend accounting fails closed: the budget gate turns
 * this into not-ok and the call path into a budget refusal, instead of
 * silently reading zero spend.
 */
export class BudgetLedgerCorruptError extends Error {
  readonly path: string;
  /** Where the corrupt file was quarantined, when the rename succeeded. */
  readonly quarantinedTo: string | undefined;

  constructor(path: string, reason: string, quarantinedTo?: string) {
    super(
      `budget ledger at ${path} is corrupt: ${reason}` +
        (quarantinedTo !== undefined ? ` (quarantined to ${quarantinedTo})` : ''),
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
export function validateLedgerEntry(raw: unknown): LedgerEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as Record<string, unknown>;
  const { at, usd, tokens, taskId, shipped } = e;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return null;
  if (typeof taskId !== 'string') return null;
  if (typeof shipped !== 'boolean') return null;
  return { at, usd, tokens, taskId, shipped };
}

/** The slice of the state store the SQLite ledger needs (structural). */
export interface BudgetLedgerStore {
  readonly path: string;
  recordBudgetEntry(entry: LedgerEntry): void;
  listBudgetEntries(): LedgerEntry[];
  importBudgetEntries(entries: readonly LedgerEntry[]): void;
  getBudgetLedgerMeta(key: string): string | null;
  setBudgetLedgerMeta(key: string, value: string): void;
}

const MIGRATION_KEY = 'json_migration';
const CORRUPTION_KEY = 'json_corruption';

export class SqliteBudgetLedger implements BudgetLedger {
  private readonly store: BudgetLedgerStore;
  private readonly jsonLedgerPath: string | undefined;

  constructor(store: BudgetLedgerStore, options: { jsonLedgerPath?: string } = {}) {
    this.store = store;
    this.jsonLedgerPath = options.jsonLedgerPath;
    this.migrateJsonLedger();
  }

  entries(): LedgerEntry[] {
    this.assertNotCorrupt();
    try {
      return this.store.listBudgetEntries();
    } catch (err) {
      throw this.asCorrupt(err);
    }
  }

  record(entry: LedgerEntry): void {
    this.assertNotCorrupt();
    try {
      this.store.recordBudgetEntry(entry);
    } catch (err) {
      // A malformed entry is a caller bug, not store corruption: keep the
      // TypeError loud and distinct, mirroring the JSON ledger.
      if (err instanceof TypeError) throw err;
      throw this.asCorrupt(err);
    }
  }

  /**
   * Human recovery after a corrupt-JSON migration: the quarantined file
   * has been inspected (and any entries worth keeping imported by hand);
   * clear the fail-closed flag so spend accounting resumes from SQLite.
   */
  clearJsonCorruption(): void {
    this.store.setBudgetLedgerMeta(MIGRATION_KEY, 'done');
    this.store.setBudgetLedgerMeta(CORRUPTION_KEY, '');
  }

  private assertNotCorrupt(): void {
    let state: string | null;
    try {
      state = this.store.getBudgetLedgerMeta(MIGRATION_KEY);
    } catch (err) {
      throw this.asCorrupt(err);
    }
    if (state === 'corrupt') {
      const reason = this.store.getBudgetLedgerMeta(CORRUPTION_KEY) ?? 'unknown';
      throw new BudgetLedgerCorruptError(
        this.jsonLedgerPath ?? this.store.path,
        `JSON budget ledger was corrupt at migration (${reason}); ` +
          'inspect the quarantined budget_ledger.json.corrupt-* file, then clear the ' +
          'corruption flag (SqliteBudgetLedger.clearJsonCorruption) to recover',
      );
    }
  }

  private asCorrupt(err: unknown): BudgetLedgerCorruptError {
    if (err instanceof BudgetLedgerCorruptError) return err;
    return new BudgetLedgerCorruptError(
      this.store.path,
      `unreadable budget store: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /** One-boot JSON → SQLite import; see the module header. */
  private migrateJsonLedger(): void {
    const state = this.store.getBudgetLedgerMeta(MIGRATION_KEY);
    if (state === 'done' || state === 'corrupt') return;
    const jsonPath = this.jsonLedgerPath;
    if (jsonPath === undefined || !existsSync(jsonPath)) {
      // Nothing to import. Mark done so a JSON file appearing later (an
      // old build writing one) is never silently adopted mid-life.
      this.store.setBudgetLedgerMeta(MIGRATION_KEY, 'done');
      return;
    }
    let entries: LedgerEntry[];
    try {
      entries = readJsonLedgerStrict(jsonPath);
    } catch (err) {
      if (err instanceof BudgetLedgerCorruptError) {
        this.store.setBudgetLedgerMeta(MIGRATION_KEY, 'corrupt');
        this.store.setBudgetLedgerMeta(CORRUPTION_KEY, err.message);
        console.error(
          `[omnexx] BUDGET LEDGER MIGRATION BLOCKED: ${err.message}. ` +
            'Budget enforcement is fail-closed until a human inspects the quarantine.',
        );
        return;
      }
      throw err;
    }
    this.store.importBudgetEntries(entries);
    this.store.setBudgetLedgerMeta(MIGRATION_KEY, 'done');
    // Rename the source aside: SQLite is the ledger now, and a stale JSON
    // file left in place would invite exactly the split-brain this fixes.
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      renameSync(jsonPath, `${jsonPath}.migrated-${stamp}`);
    } catch {
      // Best effort: the meta flag already prevents re-import.
    }
  }
}

/**
 * Read a JSON budget ledger strictly: bad JSON, a non-array root, or one
 * malformed entry quarantines the file (rename + `.corrupt` marker) and
 * throws {@link BudgetLedgerCorruptError}. A missing file is an empty
 * ledger.
 */
function readJsonLedgerStrict(path: string): LedgerEntry[] {
  const markerPath = `${path}.corrupt`;
  if (existsSync(markerPath)) {
    throw new BudgetLedgerCorruptError(
      path,
      'previously quarantined; inspect the .corrupt-* file, restore or repair the ledger, ' +
        'then remove the .corrupt marker to recover',
    );
  }
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw quarantineJsonLedger(path, `unreadable ledger: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw quarantineJsonLedger(path, `invalid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw quarantineJsonLedger(path, 'ledger root is not an array');
  }
  const entries: LedgerEntry[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = validateLedgerEntry(parsed[i]);
    if (entry === null) {
      throw quarantineJsonLedger(path, `entry ${i} is malformed: ${JSON.stringify(parsed[i])}`);
    }
    entries.push(entry);
  }
  return entries;
}

/** Quarantine the corrupt JSON file, leave the fail-closed marker, log loudly. */
function quarantineJsonLedger(path: string, reason: string): BudgetLedgerCorruptError {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantinedTo = `${path}.corrupt-${stamp}-${randomBytes(3).toString('hex')}`;
  let moved: string | undefined;
  try {
    renameSync(path, quarantinedTo);
    moved = quarantinedTo;
  } catch {
    // The file may already be gone; the marker below still keeps reads fail-closed.
  }
  try {
    writeFileSync(
      `${path}.corrupt`,
      `${JSON.stringify({ at: Date.now(), reason, quarantinedTo: moved ?? null }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Marker write failed; the thrown error still fails this read closed.
  }
  console.error(
    `[omnexx] BUDGET LEDGER CORRUPT at ${path}: ${reason}. ` +
      `Quarantined to ${moved ?? '(rename failed)'}. ` +
      `Budget enforcement is fail-closed until a human inspects the quarantine and removes ${path}.corrupt.`,
  );
  return new BudgetLedgerCorruptError(path, reason, moved);
}
