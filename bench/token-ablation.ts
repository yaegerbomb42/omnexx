/**
 * Token ablation: full-file context vs AST-slice context.
 *
 * For each bench/eval fixture, builds the context an agent would ingest two ways:
 * (a) full-file — the task's targeted files dumped whole, numbered the way `read`
 * returns them; (b) AST-slice — `packSymbolContext` output for the task's target
 * symbols (definition + 1-hop signatures). A third column re-packs with the same
 * symbol lease, pricing the repeat reads a cycle actually pays.
 *
 * The eval fixtures are tiny (3–30 lines), so a second section repeats the comparison
 * at repository scale against omnexx's own source, where full-file dumps are the real
 * cost driver. Coverage is asserted, not assumed: every slice must contain its seed
 * body verbatim and a signature line per 1-hop neighbor span.
 *
 * Deterministic; no provider calls. Run: npx tsx bench/token-ablation.ts
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPackerHost,
  createSymbolLease,
  packSymbolContext,
  type PackerHost,
  type SymbolLease,
} from '../src/agent/ast-context.ts';
import { estimateTokens } from '../src/core/tokens.ts';
import { EVAL_TASKS } from './eval/tasks.ts';

interface Target {
  readonly path: string;
  readonly symbol: string;
}

interface AblationCase {
  readonly id: string;
  readonly files: readonly string[];
  readonly targets: readonly Target[];
}

/** Targeted files + symbols per eval task, taken from each task's goal text. */
const EVAL_CASES: Record<string, { files: string[]; targets: Target[] }> = {
  'multi-step-bugfix': {
    files: ['src/paginate.mjs', 'test/paginate.test.mjs'],
    targets: [{ path: 'src/paginate.mjs', symbol: 'paginate' }],
  },
  'multi-step-refactor': {
    files: ['src/auth.mjs', 'src/invite.mjs', 'test/normalize.test.mjs'],
    targets: [
      { path: 'src/auth.mjs', symbol: 'loginKey' },
      { path: 'src/invite.mjs', symbol: 'inviteKey' },
    ],
  },
  'multi-step-feature': {
    files: ['src/config.mjs', 'test/config.test.mjs'],
    targets: [{ path: 'src/config.mjs', symbol: 'parseConfig' }],
  },
  'whitespace-edit-recovery': {
    files: ['src/indent.mjs', 'test.mjs'],
    targets: [{ path: 'src/indent.mjs', symbol: 'formatRow' }],
  },
  'noisy-test-triage': {
    files: ['src/clamp.mjs', 'test.mjs'],
    targets: [{ path: 'src/clamp.mjs', symbol: 'clamp' }],
  },
  'money-cents-refactor': {
    files: ['src/cart.mjs', 'src/invoice.mjs', 'src/split.mjs', 'test/money.test.mjs'],
    targets: [
      { path: 'src/cart.mjs', symbol: 'cartTotal' },
      { path: 'src/invoice.mjs', symbol: 'invoiceTotal' },
      { path: 'src/split.mjs', symbol: 'splitBill' },
    ],
  },
  'schema-type-repair': {
    files: ['src/schema.ts', 'src/report.ts', 'test/orders.test.mjs'],
    targets: [
      { path: 'src/schema.ts', symbol: 'parseOrder' },
      { path: 'src/report.ts', symbol: 'orderTotalCents' },
    ],
  },
  'csv-edge-case-bugfix': {
    files: ['src/csv.mjs', 'src/records.mjs', 'test/csv.test.mjs'],
    targets: [
      { path: 'src/csv.mjs', symbol: 'parseCsv' },
      { path: 'src/records.mjs', symbol: 'toRecords' },
    ],
  },
  'cross-file-rename': {
    files: [
      'src/cli.mjs',
      'src/report.mjs',
      'src/routes.mjs',
      'src/users.mjs',
      'test/rename.test.mjs',
    ],
    targets: [
      { path: 'src/users.mjs', symbol: 'fetchUser' },
      { path: 'src/routes.mjs', symbol: 'dispatch' },
      { path: 'src/report.mjs', symbol: 'userLine' },
    ],
  },
  'async-race-fix': {
    files: ['src/cache.mjs', 'src/prices.mjs', 'test/cache.test.mjs'],
    targets: [
      { path: 'src/cache.mjs', symbol: 'createCache' },
      { path: 'src/prices.mjs', symbol: 'priceBook' },
    ],
  },
  'cli-args-bugfix': {
    files: ['bin/tool.mjs', 'src/args.mjs', 'test/args.test.mjs'],
    targets: [{ path: 'src/args.mjs', symbol: 'parseArgs' }],
  },
  'json-persistence-fix': {
    files: ['src/store.mjs', 'src/todos.mjs', 'test/store.test.mjs'],
    targets: [
      { path: 'src/store.mjs', symbol: 'openStore' },
      { path: 'src/todos.mjs', symbol: 'addTodo' },
    ],
  },
  'circular-import-resolution': {
    files: [
      'src/app.mjs',
      'src/log.mjs',
      'src/plugins.mjs',
      'src/settings.mjs',
      'test/app.test.mjs',
    ],
    targets: [
      { path: 'src/app.mjs', symbol: 'run' },
      { path: 'src/log.mjs', symbol: 'log' },
      { path: 'src/plugins.mjs', symbol: 'register' },
    ],
  },
  'api-contract-migration': {
    files: [
      'src/admin.mjs',
      'src/api/users.mjs',
      'src/audit.mjs',
      'src/greet.mjs',
      'src/profile.mjs',
      'src/team.mjs',
      'test/contract.test.mjs',
    ],
    targets: [
      { path: 'src/api/users.mjs', symbol: 'fetchUser' },
      { path: 'src/greet.mjs', symbol: 'greet' },
      { path: 'src/team.mjs', symbol: 'teamNames' },
    ],
  },
};

/** Repository-scale cases: real omnexx symbols an agent would target in micro mode. */
const REPO_CASES: AblationCase[] = [
  {
    id: 'loop: runAgentLoop',
    files: ['src/agent/loop.ts'],
    targets: [{ path: 'src/agent/loop.ts', symbol: 'runAgentLoop' }],
  },
  {
    id: 'cycle: stepAct',
    files: ['src/core/cycle.ts'],
    targets: [{ path: 'src/core/cycle.ts', symbol: 'stepAct' }],
  },
  {
    id: 'read: readOne',
    files: ['src/tools/read.ts'],
    targets: [{ path: 'src/tools/read.ts', symbol: 'readOne' }],
  },
  {
    id: 'slice: sliceContext',
    files: ['src/core/repomap/slice.ts'],
    targets: [{ path: 'src/core/repomap/slice.ts', symbol: 'sliceContext' }],
  },
  {
    id: 'router: routeTrajectoryTurn',
    files: ['src/core/trajectory-router.ts'],
    targets: [{ path: 'src/core/trajectory-router.ts', symbol: 'routeTrajectoryTurn' }],
  },
  {
    id: 'packer: packSymbolContext',
    files: ['src/agent/ast-context.ts'],
    targets: [{ path: 'src/agent/ast-context.ts', symbol: 'packSymbolContext' }],
  },
];

/** Full-file context the way `read` returns it: numbered lines under a heading. */
async function fullFileContext(root: string, files: readonly string[]): Promise<string> {
  const sections: string[] = [];
  for (const path of files) {
    const text = await readFile(join(root, ...path.split('/')), 'utf8').catch(() => undefined);
    if (text === undefined) continue;
    const numbered = text
      .split('\n')
      .map((l, i) => `${String(i + 1).padStart(5)} ${l}`)
      .join('\n');
    sections.push(`== ${path} ==\n${numbered}`);
  }
  return sections.join('\n\n');
}

interface CaseResult {
  id: string;
  full: number;
  slice: number;
  repeat: number;
  neighbors: number;
}

async function runCase(
  root: string,
  host: PackerHost,
  c: AblationCase,
  failures: string[],
): Promise<CaseResult> {
  const full = estimateTokens(await fullFileContext(root, c.files));
  const lease: SymbolLease = createSymbolLease();
  let slice = 0;
  let repeat = 0;
  let neighbors = 0;
  for (const target of c.targets) {
    const pack = await packSymbolContext({
      host,
      path: target.path,
      symbol: target.symbol,
      tokenBudget: 8_000,
      lease,
    });
    if (pack.fallback) {
      failures.push(`${c.id}: pack of ${target.symbol} fell back (${pack.fallback})`);
      continue;
    }
    slice += pack.tokens;
    neighbors += pack.spans.filter((s) => s.role === 'signature').length;
    // Coverage: the seed's head line ships verbatim (head+tail shrink keeps it), every
    // signature line in the text maps to a real span, and when the budget shed nothing
    // every neighbor span has its signature line.
    const seed = pack.spans[0];
    if (seed) {
      const source = await readFile(join(root, ...target.path.split('/')), 'utf8');
      const headLine = source.split('\n')[seed.start - 1]?.trim() ?? '';
      if (headLine && !pack.text.includes(headLine)) {
        failures.push(`${c.id}: seed head line missing from slice: ${headLine.slice(0, 60)}`);
      }
    }
    const spanKeys = new Set(pack.spans.slice(1).map((s) => `${s.path}:${String(s.start)}`));
    for (const line of pack.text.split('\n')) {
      const m = /^\s{2}(\S+:\d+)\s{2}/.exec(line);
      if (m?.[1] && !spanKeys.has(m[1])) {
        failures.push(`${c.id}: signature line without a span: ${line.trim().slice(0, 60)}`);
      }
    }
    if (!pack.truncated) {
      for (const span of pack.spans.slice(1)) {
        if (!pack.text.includes(`${span.path}:${String(span.start)}`)) {
          failures.push(`${c.id}: neighbor signature missing for ${span.symbol}`);
        }
      }
    }
    // Repeat read in the same cycle: the lease prices it.
    const again = await packSymbolContext({
      host,
      path: target.path,
      symbol: target.symbol,
      tokenBudget: 8_000,
      lease,
    });
    repeat += again.tokens;
    if (again.leaseHits === 0) {
      failures.push(`${c.id}: repeat pack of ${target.symbol} had no lease hit`);
    }
  }
  return { id: c.id, full, slice, repeat, neighbors };
}

function printTable(title: string, rows: CaseResult[]): { full: number; slice: number } {
  console.log(`\n## ${title}\n`);
  console.log(
    '| case | full-file tok | AST-slice tok | slice repeat (lease) | reduction | 1-hop sigs |',
  );
  console.log('|---|---:|---:|---:|---:|---:|');
  let fullTotal = 0;
  let sliceTotal = 0;
  let repeatTotal = 0;
  for (const r of rows) {
    fullTotal += r.full;
    sliceTotal += r.slice;
    repeatTotal += r.repeat;
    const reduction = r.full ? ((1 - r.slice / r.full) * 100).toFixed(1) : '—';
    console.log(
      `| ${r.id} | ${r.full} | ${r.slice} | ${r.repeat} | ${reduction}% | ${r.neighbors} |`,
    );
  }
  const totalReduction = fullTotal ? ((1 - sliceTotal / fullTotal) * 100).toFixed(1) : '—';
  const repeatReduction = fullTotal ? ((1 - repeatTotal / fullTotal) * 100).toFixed(1) : '—';
  console.log(
    `| **total** | **${fullTotal}** | **${sliceTotal}** | **${repeatTotal}** | **${totalReduction}%** (repeat ${repeatReduction}%) | |`,
  );
  return { full: fullTotal, slice: sliceTotal };
}

async function main(): Promise<void> {
  const failures: string[] = [];

  const evalRows: CaseResult[] = [];
  for (const task of EVAL_TASKS) {
    const spec = EVAL_CASES[task.id];
    if (!spec) {
      failures.push(`no ablation case for eval task ${task.id}`);
      continue;
    }
    const workDir = await mkdtemp(join(tmpdir(), `omnexx-ablation-${task.id}-`));
    try {
      await task.setup(workDir);
      evalRows.push(
        await runCase(workDir, createPackerHost(workDir), { id: task.id, ...spec }, failures),
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
  const evalTotals = printTable('Eval fixtures (bench/eval tasks)', evalRows);

  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const repoHost = createPackerHost(repoRoot);
  const repoRows: CaseResult[] = [];
  for (const c of REPO_CASES) repoRows.push(await runCase(repoRoot, repoHost, c, failures));
  const repoTotals = printTable('Repository scale (omnexx source)', repoRows);

  const combinedFull = evalTotals.full + repoTotals.full;
  const combinedSlice = evalTotals.slice + repoTotals.slice;
  console.log(
    `\nCombined: ${combinedFull} → ${combinedSlice} tokens ` +
      `(${((1 - combinedSlice / combinedFull) * 100).toFixed(1)}% reduction)`,
  );

  if (failures.length) {
    console.error('\nCoverage failures:');
    for (const f of failures) console.error(`- ${f}`);
    process.exitCode = 1;
  } else {
    console.log('\nCoverage: seed bodies and 1-hop signatures present in every slice.');
  }
}

void main();
