import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EvalTask, VerifyResult } from './types.ts';

/**
 * Harder multi-step tasks: each needs several files read and changed together, and each one's
 * verify() fails on the untouched setup (run.ts checks that negative control in sim mode), so a
 * task can't pass by doing nothing.
 */

const execFileAsync = promisify(execFile);

async function node(workDir: string, args: string[]): Promise<VerifyResult> {
  try {
    await execFileAsync(process.execPath, args, { cwd: workDir, timeout: 60_000 });
    return { passed: true };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || (e.message ?? String(err));
    return { passed: false, reason: out.slice(0, 400) };
  }
}

const files = async (workDir: string, map: Record<string, string[]>): Promise<void> => {
  for (const [rel, lines] of Object.entries(map)) {
    await mkdir(join(workDir, rel, '..'), { recursive: true });
    await writeFile(join(workDir, rel), `${lines.join('\n')}\n`);
  }
};

/** Fail when any of `rels` matches `pattern`. */
async function forbid(
  workDir: string,
  rels: string[],
  pattern: RegExp,
  why: string,
): Promise<VerifyResult> {
  for (const rel of rels) {
    const src = await readFile(join(workDir, rel), 'utf8').catch(() => '');
    if (!src) return { passed: false, reason: `${rel} is missing` };
    if (pattern.test(src)) return { passed: false, reason: `${rel}: ${why}` };
  }
  return { passed: true };
}

async function all(checks: (() => Promise<VerifyResult>)[]): Promise<VerifyResult> {
  for (const check of checks) {
    const r = await check();
    if (!r.passed) return r;
  }
  return { passed: true };
}

// ---------------------------------------------------------------------------------------------
// 1. Multi-file refactor: float money math in three modules -> one integer-cents module.

const MONEY_CONSUMERS = ['src/cart.mjs', 'src/invoice.mjs', 'src/split.mjs'];

const moneyRefactor: EvalTask = {
  id: 'money-cents-refactor',
  gate: 'node test/money.test.mjs',
  description:
    'Move float money math in three modules onto one shared integer-cents module (no lost cents)',
  goal: [
    '`src/cart.mjs`, `src/invoice.mjs` and `src/split.mjs` each do money math in floating point',
    'and lose cents (1.005 rounds down, a $10 bill split three ways sums to $9.99).',
    'Create `src/money.mjs` exporting `toCents(amount)` (round half away from zero),',
    '`formatCents(cents)` ("$1,234.56", "-$1.50") and `allocate(cents, n)` (split into n integer',
    'shares that sum exactly, the remainder going to the first shares; throw RangeError for n < 1).',
    'Refactor the three modules to do all arithmetic in integer cents through `money.mjs`, keeping',
    'their exported signatures. No `toFixed` or `Math.round` may remain in the three modules.',
    'Verify with `node test/money.test.mjs`.',
  ].join(' '),
  async setup(workDir) {
    await files(workDir, {
      'src/cart.mjs': [
        '/** Total for cart lines ({ price, qty }) with tax applied to the subtotal. */',
        'export function cartTotal(lines, taxRate) {',
        '  let subtotal = 0;',
        '  for (const l of lines) subtotal += l.price * l.qty;',
        '  return Math.round((subtotal + subtotal * taxRate) * 100) / 100;',
        '}',
      ],
      'src/invoice.mjs': [
        'export function invoiceLine(price, qty, discountPct = 0) {',
        '  const gross = price * qty;',
        "  return '$' + (gross - gross * (discountPct / 100)).toFixed(2);",
        '}',
        '',
        'export function invoiceTotal(lines) {',
        "  return '$' + lines.reduce((sum, l) => sum + l.price * l.qty, 0).toFixed(2);",
        '}',
      ],
      'src/split.mjs': [
        '/** Split a bill evenly between n people. */',
        'export function splitBill(total, n) {',
        '  const share = Math.floor((total / n) * 100) / 100;',
        '  return Array.from({ length: n }, () => share);',
        '}',
      ],
      'test/money.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { toCents, formatCents, allocate } from '../src/money.mjs';",
        "import { cartTotal } from '../src/cart.mjs';",
        "import { invoiceLine, invoiceTotal } from '../src/invoice.mjs';",
        "import { splitBill } from '../src/split.mjs';",
        '',
        'assert.equal(toCents(1.005), 101);',
        'assert.equal(toCents(2.675), 268);',
        'assert.equal(toCents(-1.005), -101);',
        'assert.equal(toCents(0.1 + 0.2), 30);',
        "assert.equal(formatCents(123456), '$1,234.56');",
        "assert.equal(formatCents(-150), '-$1.50');",
        "assert.equal(formatCents(5), '$0.05');",
        'assert.deepEqual(allocate(1000, 3), [334, 333, 333]);',
        'assert.deepEqual(allocate(5, 2), [3, 2]);',
        'assert.throws(() => allocate(100, 0), RangeError);',
        '',
        '// tax = round(subtotalCents * taxRate), unit prices converted to cents first',
        'assert.equal(cartTotal([{ price: 1.005, qty: 1 }], 0), 1.01);',
        'assert.equal(cartTotal([{ price: 19.99, qty: 3 }, { price: 0.1, qty: 3 }], 0.0825), 65.24);',
        'assert.equal(cartTotal([{ price: 2.675, qty: 2 }], 0.1), 5.9);',
        "assert.equal(invoiceLine(1.005, 1), '$1.01');",
        "assert.equal(invoiceLine(10, 3, 15), '$25.50');",
        "assert.equal(invoiceLine(1234.5, 1), '$1,234.50');",
        "assert.equal(invoiceTotal([{ price: 1.005, qty: 2 }, { price: 0.1, qty: 3 }]), '$2.32');",
        'assert.deepEqual(splitBill(10, 3), [3.34, 3.33, 3.33]);',
        'assert.deepEqual(splitBill(0.05, 2), [0.03, 0.02]);',
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return all([
      () => node(workDir, ['test/money.test.mjs']),
      () => forbid(workDir, MONEY_CONSUMERS, /toFixed\(|Math\.round\(/, 'still rounds by itself'),
      async () => {
        for (const rel of MONEY_CONSUMERS) {
          const src = await readFile(join(workDir, rel), 'utf8');
          if (!/from ['"]\.\/money\.mjs['"]/.test(src))
            return { passed: false, reason: `${rel} does not import ./money.mjs` };
        }
        return { passed: true };
      },
    ]);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/money.mjs': [
        '/** Integer-cent money helpers: every amount is converted once, then summed exactly. */',
        'export function toCents(amount) {',
        '  // toPrecision(15) drops float noise, so 1.005 * 100 = 100.49999… counts as 100.5.',
        '  const cents = Number((Math.abs(amount) * 100).toPrecision(15));',
        '  return Math.sign(amount) * Math.round(cents);',
        '}',
        '',
        'export const fromCents = (cents) => cents / 100;',
        '',
        'export function formatCents(cents) {',
        '  const abs = Math.abs(cents);',
        '  const whole = Math.floor(abs / 100).toLocaleString("en-US");',
        '  const frac = String(abs % 100).padStart(2, "0");',
        '  return `${cents < 0 ? "-" : ""}$${whole}.${frac}`;',
        '}',
        '',
        '/** Multiply cents by a rate, rounding half away from zero. */',
        'export const scaleCents = (cents, rate) => toCents((cents * rate) / 100);',
        '',
        'export function allocate(cents, n) {',
        '  if (!Number.isInteger(n) || n < 1) throw new RangeError(`cannot split into ${n} shares`);',
        '  const base = Math.floor(cents / n);',
        '  const extra = cents - base * n;',
        '  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));',
        '}',
      ],
      'src/cart.mjs': [
        "import { fromCents, scaleCents, toCents } from './money.mjs';",
        '',
        '/** Total for cart lines ({ price, qty }) with tax applied to the subtotal. */',
        'export function cartTotal(lines, taxRate) {',
        '  const subtotal = lines.reduce((sum, l) => sum + toCents(l.price) * l.qty, 0);',
        '  return fromCents(subtotal + scaleCents(subtotal, taxRate));',
        '}',
      ],
      'src/invoice.mjs': [
        "import { formatCents, scaleCents, toCents } from './money.mjs';",
        '',
        'export function invoiceLine(price, qty, discountPct = 0) {',
        '  const gross = toCents(price) * qty;',
        '  return formatCents(gross - scaleCents(gross, discountPct / 100));',
        '}',
        '',
        'export function invoiceTotal(lines) {',
        '  return formatCents(lines.reduce((sum, l) => sum + toCents(l.price) * l.qty, 0));',
        '}',
      ],
      'src/split.mjs': [
        "import { allocate, fromCents, toCents } from './money.mjs';",
        '',
        '/** Split a bill evenly between n people; shares sum exactly to the total. */',
        'export function splitBill(total, n) {',
        '  return allocate(toCents(total), n).map(fromCents);',
        '}',
      ],
    });
    const t0 = Date.now();
    return {
      events: [
        {
          ts: t0 + 90,
          type: 'turn',
          ms: 85,
          tokens: { uncached: 640, cacheWrite: 0, cacheRead: 900 },
        },
        { ts: t0 + 100, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 106, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 112, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 118, type: 'tool.call', tool: 'read_file', ms: 6 },
        {
          ts: t0 + 260,
          type: 'turn',
          ms: 140,
          tokens: { uncached: 520, cacheWrite: 0, cacheRead: 1500 },
        },
        { ts: t0 + 275, type: 'tool.call', tool: 'write_file', ms: 9 },
        { ts: t0 + 285, type: 'tool.call', tool: 'edit_file', ms: 9 },
        { ts: t0 + 295, type: 'tool.call', tool: 'edit_file', ms: 9 },
        { ts: t0 + 305, type: 'tool.call', tool: 'edit_file', ms: 9 },
        { ts: t0 + 380, type: 'loop.gates', ms: 60 },
        {
          ts: t0 + 470,
          type: 'turn',
          ms: 80,
          tokens: { uncached: 210, cacheWrite: 0, cacheRead: 1900 },
        },
        { ts: t0 + 480, type: 'tool.call', tool: 'edit_file', ms: 8 },
        { ts: t0 + 540, type: 'loop.gates', ms: 55 },
      ],
      tokens_in: 1370,
      tokens_out: 610,
      cached: 4300,
      usd: 0.0049,
    };
  },
};

// ---------------------------------------------------------------------------------------------
// 2. Schema/type repair: stale TS types vs. the v2 payload, checked by `tsc --strict`.

const require = createRequire(import.meta.url);

/** `tsc -p workDir` with this repo's TypeScript: the task's tsconfig is strict. */
async function typecheck(workDir: string): Promise<VerifyResult> {
  let tsc: string;
  try {
    tsc = require.resolve('typescript/bin/tsc');
  } catch {
    return { passed: false, reason: 'typescript is not installed (run npm install)' };
  }
  return node(workDir, [tsc, '-p', workDir]);
}

const schemaRepair: EvalTask = {
  id: 'schema-type-repair',
  gate: 'node test/orders.test.mjs',
  description: 'Repair stale TypeScript types and an unchecked parser against the v2 order payload',
  goal: [
    '`src/schema.ts` still describes the v1 order payload, so `src/report.ts` (written for v2:',
    'items have `qty` and `unit_price_cents`, status may be "refunded", guest orders have no',
    'customer email) does not compile. Fix the types so `tsc -p .` passes under the strict',
    'tsconfig, and make `parseOrder(raw: unknown)` really validate its input, throwing a TypeError',
    'that names the bad field path (e.g. `items[1].qty`); qty must be a positive integer and',
    'unit_price_cents a non-negative integer. A guest order\'s contact line is "guest". Keep',
    "report.ts's exported functions. No `any`, `as` casts (other than `as const`) or",
    '@ts-ignore/@ts-expect-error in src. Verify: `tsc -p .` then `node test/orders.test.mjs`.',
  ].join(' '),
  async setup(workDir) {
    await files(workDir, {
      'package.json': ['{ "type": "module", "private": true }'],
      'tsconfig.json': [
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              noUncheckedIndexedAccess: true,
              exactOptionalPropertyTypes: true,
              noImplicitReturns: true,
              target: 'ES2022',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              rootDir: 'src',
              outDir: 'build',
              types: [],
              skipLibCheck: true,
            },
            include: ['src'],
          },
          null,
          2,
        ),
      ],
      'src/schema.ts': [
        "export type OrderStatus = 'pending' | 'paid' | 'shipped';",
        '',
        'export interface LineItem {',
        '  sku: string;',
        '  quantity: number;',
        '  unitPrice: number;',
        '}',
        '',
        'export interface Order {',
        '  id: string;',
        '  status: OrderStatus;',
        '  items: LineItem[];',
        '  customer: { email: string };',
        '}',
        '',
        'export function parseOrder(raw: any): Order {',
        '  return raw as Order;',
        '}',
      ],
      'src/report.ts': [
        "import { parseOrder, type Order } from './schema.js';",
        '',
        'export function orderTotalCents(order: Order): number {',
        '  return order.items.reduce((sum, item) => sum + item.qty * item.unit_price_cents, 0);',
        '}',
        '',
        'export function statusLabel(order: Order): string {',
        '  switch (order.status) {',
        "    case 'pending':",
        "      return 'Awaiting payment';",
        "    case 'paid':",
        "      return 'Paid';",
        "    case 'shipped':",
        "      return 'On its way';",
        "    case 'refunded':",
        "      return 'Refunded';",
        '  }',
        '}',
        '',
        'export function contactLine(order: Order): string {',
        '  return order.customer.email.toLowerCase();',
        '}',
        '',
        'export function summarize(raw: unknown): string {',
        '  const order = parseOrder(raw);',
        '  return `${order.id}: ${statusLabel(order)} ${orderTotalCents(order)} ${contactLine(order)}`;',
        '}',
      ],
      'test/orders.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { summarize } from '../build/report.js';",
        "import { parseOrder } from '../build/schema.js';",
        '',
        'const paid = {',
        "  id: 'A1', status: 'paid', customer: { email: 'Alice@Example.com' },",
        "  items: [{ sku: 'mug', qty: 2, unit_price_cents: 1099 }, { sku: 'tee', qty: 1, unit_price_cents: 399 }],",
        '};',
        "assert.equal(summarize(paid), 'A1: Paid 2597 alice@example.com');",
        "assert.equal(summarize({ id: 'G7', status: 'refunded', customer: {}, items: [] }), 'G7: Refunded 0 guest');",
        "assert.equal(summarize({ id: 'G8', status: 'shipped', items: [{ sku: 'x', qty: 3, unit_price_cents: 0 }] }), 'G8: On its way 0 guest');",
        '',
        'const bad = (patch, field) =>',
        '  assert.throws(() => parseOrder({ ...paid, ...patch }), (e) => e instanceof TypeError && e.message.includes(field), field);',
        "bad({ items: [paid.items[0], { sku: 'y', qty: '2', unit_price_cents: 5 }] }, 'items[1].qty');",
        "bad({ items: [{ sku: 'y', qty: 0, unit_price_cents: 5 }] }, 'items[0].qty');",
        "bad({ items: [{ sku: 'y', qty: 1, unit_price_cents: 1.5 }] }, 'items[0].unit_price_cents');",
        "bad({ items: [{ qty: 1, unit_price_cents: 5 }] }, 'items[0].sku');",
        "bad({ status: 'lost' }, 'status');",
        "bad({ id: 42 }, 'id');",
        "bad({ customer: { email: 7 } }, 'customer.email');",
        "bad({ items: 'none' }, 'items');",
        'assert.throws(() => parseOrder(null), TypeError);',
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    const src = ['src/schema.ts', 'src/report.ts'];
    return all([
      () => typecheck(workDir),
      () => node(workDir, ['test/orders.test.mjs']),
      () => forbid(workDir, src, /:\s*any\b|<any>|\bany\[\]/, 'uses any'),
      () => forbid(workDir, src, /\bas\s+(?!const\b)[A-Za-z{[(]/, 'uses an `as` cast'),
      () => forbid(workDir, src, /@ts-(ignore|expect-error|nocheck)/, 'silences the checker'),
    ]);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/schema.ts': [
        "export const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'refunded'] as const;",
        'export type OrderStatus = (typeof ORDER_STATUSES)[number];',
        '',
        'export interface LineItem {',
        '  sku: string;',
        '  qty: number;',
        '  unit_price_cents: number;',
        '}',
        '',
        'export interface Order {',
        '  id: string;',
        '  status: OrderStatus;',
        '  items: LineItem[];',
        '  /** Guest checkouts have no customer, or a customer without an email. */',
        '  customer?: { email?: string };',
        '}',
        '',
        'type Json = Record<string, unknown>;',
        '',
        "const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);",
        '',
        'function fail(path: string, want: string): never {',
        '  throw new TypeError(`${path}: expected ${want}`);',
        '}',
        '',
        'function str(o: Json, key: string, path: string): string {',
        '  const v = o[key];',
        "  return typeof v === 'string' ? v : fail(path, 'a string');",
        '}',
        '',
        'function int(o: Json, key: string, path: string, min: number): number {',
        '  const v = o[key];',
        "  return typeof v === 'number' && Number.isInteger(v) && v >= min ? v : fail(path, `an integer >= ${min}`);",
        '}',
        '',
        'const isStatus = (v: unknown): v is OrderStatus => ORDER_STATUSES.some((s) => s === v);',
        '',
        'function parseItem(raw: unknown, path: string): LineItem {',
        "  if (!isObject(raw)) return fail(path, 'an object');",
        '  return {',
        "    sku: str(raw, 'sku', `${path}.sku`),",
        "    qty: int(raw, 'qty', `${path}.qty`, 1),",
        "    unit_price_cents: int(raw, 'unit_price_cents', `${path}.unit_price_cents`, 0),",
        '  };',
        '}',
        '',
        'export function parseOrder(raw: unknown): Order {',
        "  if (!isObject(raw)) return fail('order', 'an object');",
        '  const status = raw.status;',
        "  if (!isStatus(status)) return fail('status', ORDER_STATUSES.join(' | '));",
        '  const items = raw.items;',
        "  if (!Array.isArray(items)) return fail('items', 'an array');",
        '  const order: Order = {',
        "    id: str(raw, 'id', 'id'),",
        '    status,',
        '    items: items.map((item: unknown, i) => parseItem(item, `items[${i}]`)),',
        '  };',
        '  const customer = raw.customer;',
        '  if (customer === undefined) return order;',
        "  if (!isObject(customer)) return fail('customer', 'an object');",
        '  if (customer.email === undefined) return { ...order, customer: {} };',
        "  return { ...order, customer: { email: str(customer, 'email', 'customer.email') } };",
        '}',
      ],
      'src/report.ts': [
        "import { parseOrder, type Order } from './schema.js';",
        '',
        'export function orderTotalCents(order: Order): number {',
        '  return order.items.reduce((sum, item) => sum + item.qty * item.unit_price_cents, 0);',
        '}',
        '',
        'export function statusLabel(order: Order): string {',
        '  switch (order.status) {',
        "    case 'pending':",
        "      return 'Awaiting payment';",
        "    case 'paid':",
        "      return 'Paid';",
        "    case 'shipped':",
        "      return 'On its way';",
        "    case 'refunded':",
        "      return 'Refunded';",
        '  }',
        '}',
        '',
        'export function contactLine(order: Order): string {',
        "  return order.customer?.email?.toLowerCase() ?? 'guest';",
        '}',
        '',
        'export function summarize(raw: unknown): string {',
        '  const order = parseOrder(raw);',
        '  return `${order.id}: ${statusLabel(order)} ${orderTotalCents(order)} ${contactLine(order)}`;',
        '}',
      ],
    });
    const t0 = Date.now();
    return {
      events: [
        {
          ts: t0 + 100,
          type: 'turn',
          ms: 95,
          tokens: { uncached: 720, cacheWrite: 0, cacheRead: 1000 },
        },
        { ts: t0 + 110, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 116, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 122, type: 'tool.call', tool: 'bash', ms: 900 },
        {
          ts: t0 + 1100,
          type: 'turn',
          ms: 160,
          tokens: { uncached: 830, cacheWrite: 0, cacheRead: 1700 },
        },
        { ts: t0 + 1120, type: 'tool.call', tool: 'write_file', ms: 9 },
        { ts: t0 + 1130, type: 'tool.call', tool: 'edit_file', ms: 9 },
        { ts: t0 + 1200, type: 'loop.gates', ms: 1100 },
        {
          ts: t0 + 2400,
          type: 'turn',
          ms: 90,
          tokens: { uncached: 260, cacheWrite: 0, cacheRead: 2300 },
        },
        { ts: t0 + 2410, type: 'tool.call', tool: 'edit_file', ms: 8 },
        { ts: t0 + 2500, type: 'loop.gates', ms: 1050 },
      ],
      tokens_in: 1810,
      tokens_out: 940,
      cached: 5000,
      usd: 0.0068,
    };
  },
};

// ---------------------------------------------------------------------------------------------
// 3. Edge-case bugfix: a CSV reader that works on toy input and breaks on real exports.

const csvEdgeCases: EvalTask = {
  id: 'csv-edge-case-bugfix',
  gate: 'node test/csv.test.mjs',
  description: 'Fix a CSV reader across two files for quotes, CRLF, BOM, blanks and bad input',
  goal: [
    '`parseCsv` in `src/csv.mjs` and `toRecords` in `src/records.mjs` work on toy input but break',
    'on real spreadsheet exports. Fix both so `node test/csv.test.mjs` passes: RFC 4180 quoting',
    '(delimiters, newlines and doubled quotes inside quotes), CRLF line endings, a UTF-8 BOM,',
    'trailing empty fields, blank lines skipped, short rows padded with "", and a SyntaxError',
    'naming the line where an unterminated quote starts. Do not edit the test.',
  ].join(' '),
  async setup(workDir) {
    await files(workDir, {
      'src/csv.mjs': [
        'export function parseCsv(text, { delimiter = "," } = {}) {',
        '  const rows = [];',
        '  let row = [];',
        '  let field = "";',
        '  let quoted = false;',
        '  for (let i = 0; i < text.length; i++) {',
        '    const ch = text[i];',
        '    if (quoted) {',
        "      if (ch === '\"') quoted = false;",
        '      else field += ch;',
        "    } else if (ch === '\"') {",
        '      quoted = true;',
        '    } else if (ch === delimiter) {',
        '      row.push(field);',
        '      field = "";',
        '    } else if (ch === "\\n") {',
        '      row.push(field);',
        '      rows.push(row);',
        '      row = [];',
        '      field = "";',
        '    } else {',
        '      field += ch;',
        '    }',
        '  }',
        '  if (field) row.push(field);',
        '  if (row.length) rows.push(row);',
        '  return rows;',
        '}',
      ],
      'src/records.mjs': [
        "import { parseCsv } from './csv.mjs';",
        '',
        '/** Rows as objects keyed by the header row. */',
        'export function toRecords(text, options) {',
        '  const [header, ...rows] = parseCsv(text, options);',
        '  return rows.map((row) => Object.fromEntries(row.map((v, i) => [header[i], v])));',
        '}',
      ],
      'test/csv.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { parseCsv } from '../src/csv.mjs';",
        "import { toRecords } from '../src/records.mjs';",
        '',
        "assert.deepEqual(parseCsv('a,b\\n1,2\\n'), [['a', 'b'], ['1', '2']]);",
        "assert.deepEqual(parseCsv('a,b,\\n'), [['a', 'b', '']], 'trailing empty field');",
        "assert.deepEqual(parseCsv('a,b,'), [['a', 'b', '']], 'trailing empty field at EOF');",
        "assert.deepEqual(parseCsv('a,\"b,c\"\\r\\n1,2\\r\\n'), [['a', 'b,c'], ['1', '2']], 'CRLF');",
        'assert.deepEqual(parseCsv(\'"say ""hi""",x\'), [[\'say "hi"\', \'x\']], \'doubled quotes\');',
        "assert.deepEqual(parseCsv('\"\"'), [['']], 'empty quoted field');",
        "assert.deepEqual(parseCsv('\"line1\\nline2\",z'), [['line1\\nline2', 'z']], 'newline in quotes');",
        "assert.deepEqual(parseCsv('a\\n\\n\\nb\\n'), [['a'], ['b']], 'blank lines skipped');",
        "assert.deepEqual(parseCsv('a;\"b;c\"', { delimiter: ';' }), [['a', 'b;c']], 'custom delimiter');",
        "assert.deepEqual(parseCsv(''), []);",
        "assert.throws(() => parseCsv('a,b\\n1,\"oops\\n2,3'), (e) => e instanceof SyntaxError && /line 2/.test(e.message));",
        '',
        'const recs = toRecords(\'\\uFEFFname,email,note\\r\\nAda,ada@x.io\\r\\n"Lovelace, A",a@x.io,"""hi"""\\r\\n\');',
        'assert.deepEqual(recs, [',
        "  { name: 'Ada', email: 'ada@x.io', note: '' },",
        "  { name: 'Lovelace, A', email: 'a@x.io', note: '\"hi\"' },",
        ']);',
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return node(workDir, ['test/csv.test.mjs']);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/csv.mjs': [
        '/** RFC 4180 CSV: quoted fields may hold delimiters, newlines and doubled quotes. */',
        'export function parseCsv(text, { delimiter = "," } = {}) {',
        '  const rows = [];',
        '  let row = [];',
        '  let field = "";',
        '  let quoted = false;',
        '  let quoteLine = 0;',
        '  let line = 1;',
        '  let touched = false; // the current row has content (so a blank line is skipped)',
        '  const endRow = () => {',
        '    if (touched) rows.push([...row, field]);',
        '    row = [];',
        '    field = "";',
        '    touched = false;',
        '  };',
        '  for (let i = 0; i < text.length; i++) {',
        '    const ch = text[i];',
        '    if (quoted) {',
        "      if (ch === '\"' && text[i + 1] === '\"') {",
        "        field += '\"';",
        '        i++;',
        "      } else if (ch === '\"') quoted = false;",
        '      else {',
        '        if (ch === "\\n") line++;',
        '        field += ch;',
        '      }',
        "    } else if (ch === '\"') {",
        '      quoted = true;',
        '      quoteLine = line;',
        '      touched = true;',
        '    } else if (ch === delimiter) {',
        '      row.push(field);',
        '      field = "";',
        '      touched = true;',
        '    } else if (ch === "\\n" || (ch === "\\r" && text[i + 1] === "\\n")) {',
        '      if (ch === "\\r") i++;',
        '      endRow();',
        '      line++;',
        '    } else {',
        '      field += ch;',
        '      touched = true;',
        '    }',
        '  }',
        '  if (quoted) throw new SyntaxError(`unterminated quote starting on line ${quoteLine}`);',
        '  endRow();',
        '  return rows;',
        '}',
      ],
      'src/records.mjs': [
        "import { parseCsv } from './csv.mjs';",
        '',
        '/** Rows as objects keyed by the header row; short rows are padded with "". */',
        'export function toRecords(text, options) {',
        '  const [header = [], ...rows] = parseCsv(text.replace(/^\\uFEFF/, ""), options);',
        '  return rows.map((row) => Object.fromEntries(header.map((key, i) => [key, row[i] ?? ""])));',
        '}',
      ],
    });
    const t0 = Date.now();
    return {
      events: [
        {
          ts: t0 + 80,
          type: 'turn',
          ms: 75,
          tokens: { uncached: 560, cacheWrite: 0, cacheRead: 800 },
        },
        { ts: t0 + 90, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 96, type: 'tool.call', tool: 'read_file', ms: 6 },
        { ts: t0 + 102, type: 'tool.call', tool: 'bash', ms: 40 },
        {
          ts: t0 + 240,
          type: 'turn',
          ms: 130,
          tokens: { uncached: 470, cacheWrite: 0, cacheRead: 1350 },
        },
        { ts: t0 + 255, type: 'tool.call', tool: 'edit_file', ms: 9 },
        { ts: t0 + 300, type: 'loop.gates', ms: 45 },
        {
          ts: t0 + 400,
          type: 'turn',
          ms: 95,
          tokens: { uncached: 300, cacheWrite: 0, cacheRead: 1800 },
        },
        { ts: t0 + 410, type: 'tool.call', tool: 'edit_file', ms: 8 },
        { ts: t0 + 420, type: 'tool.call', tool: 'edit_file', ms: 8 },
        { ts: t0 + 470, type: 'loop.gates', ms: 45 },
      ],
      tokens_in: 1330,
      tokens_out: 720,
      cached: 3950,
      usd: 0.0047,
    };
  },
};

/** Trajectory events for a three-turn read → edit → fix-up solve (sim mode). */
function trace(reads: number, edits: number, tokens: [number, number, number]) {
  const t0 = Date.now();
  const [a, b, c] = tokens;
  const events = [
    { ts: t0 + 90, type: 'turn', ms: 85, tokens: { uncached: a, cacheWrite: 0, cacheRead: 900 } },
    ...Array.from({ length: reads }, (_, i) => ({
      ts: t0 + 100 + i * 6,
      type: 'tool.call',
      tool: 'read_file',
      ms: 6,
    })),
    {
      ts: t0 + 300,
      type: 'turn',
      ms: 140,
      tokens: { uncached: b, cacheWrite: 0, cacheRead: 1500 },
    },
    ...Array.from({ length: edits }, (_, i) => ({
      ts: t0 + 310 + i * 10,
      type: 'tool.call',
      tool: 'edit_file',
      ms: 9,
    })),
    { ts: t0 + 420, type: 'loop.gates', ms: 60 },
    { ts: t0 + 520, type: 'turn', ms: 80, tokens: { uncached: c, cacheWrite: 0, cacheRead: 1900 } },
    { ts: t0 + 530, type: 'tool.call', tool: 'edit_file', ms: 8 },
    { ts: t0 + 600, type: 'loop.gates', ms: 55 },
  ];
  const tokens_in = a + b + c;
  return {
    events,
    tokens_in,
    tokens_out: Math.round(tokens_in * 0.45),
    cached: 4300,
    usd: Number((tokens_in * 0.0000035).toFixed(4)),
  };
}

// ---------------------------------------------------------------------------------------------
// 4. Cross-file rename: an exported function referenced by import, re-export, a string-keyed
//    dispatch table and help text, with a deprecated alias that warns exactly once.

const RENAME_FILES = ['src/index.mjs', 'src/routes.mjs', 'src/cli.mjs', 'src/report.mjs'];

const crossFileRename: EvalTask = {
  id: 'cross-file-rename',
  description: 'Rename fetchUser to loadUser across imports, a barrel, a dispatch table and help',
  goal: [
    'Rename the exported function `fetchUser` (src/users.mjs) to `loadUser` everywhere: the',
    'barrel `src/index.mjs`, the string-keyed dispatch table in `src/routes.mjs`, the help text',
    'in `src/cli.mjs` and `src/report.mjs`. Keep `fetchUser` exported from `src/users.mjs` only as',
    'a deprecated alias that calls `loadUser` and emits one DeprecationWarning (code "OMX001")',
    'the first time it is used, never again. No other file may mention `fetchUser`.',
    'Verify with `node test/rename.test.mjs`.',
  ].join(' '),
  gate: 'node test/rename.test.mjs',
  async setup(workDir) {
    await files(workDir, {
      'src/users.mjs': [
        "const USERS = new Map([[1, { id: 1, name: 'Ada' }], [2, { id: 2, name: 'Linus' }]]);",
        '',
        '/** Look a user up by id; undefined when there is none. */',
        'export async function fetchUser(id) {',
        '  return USERS.get(Number(id));',
        '}',
      ],
      'src/index.mjs': [
        "export { fetchUser } from './users.mjs';",
        "export { dispatch } from './routes.mjs';",
      ],
      'src/routes.mjs': [
        "import * as users from './users.mjs';",
        '',
        "const TABLE = { 'user.get': 'fetchUser' };",
        '',
        'export async function dispatch(route, arg) {',
        '  const name = TABLE[route];',
        '  if (!name || typeof users[name] !== "function") throw new Error(`no route ${route}`);',
        '  return users[name](arg);',
        '}',
      ],
      'src/cli.mjs': ["export const HELP = 'user <id>   print a user (calls fetchUser)';"],
      'src/report.mjs': [
        "import { fetchUser } from './users.mjs';",
        '',
        'export async function userLine(id) {',
        '  const u = await fetchUser(id);',
        "  return u ? `#${u.id} ${u.name}` : 'unknown user';",
        '}',
      ],
      'test/rename.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import * as api from '../src/index.mjs';",
        "import { fetchUser } from '../src/users.mjs';",
        "import { userLine } from '../src/report.mjs';",
        "import { HELP } from '../src/cli.mjs';",
        '',
        "assert.equal(typeof api.loadUser, 'function', 'index exports loadUser');",
        "assert.equal(api.fetchUser, undefined, 'index no longer exports fetchUser');",
        "assert.deepEqual(await api.loadUser(1), { id: 1, name: 'Ada' });",
        "assert.deepEqual(await api.dispatch('user.get', 2), { id: 2, name: 'Linus' });",
        "assert.equal(await userLine(1), '#1 Ada');",
        'assert.match(HELP, /loadUser/);',
        'const warnings = [];',
        "process.on('warning', (w) => warnings.push(w));",
        "assert.deepEqual(await fetchUser(2), { id: 2, name: 'Linus' });",
        'await fetchUser(1);',
        'await new Promise((r) => setImmediate(r));',
        "const ours = warnings.filter((w) => w.code === 'OMX001');",
        'assert.equal(ours.length, 1, `one OMX001 warning, got ${ours.length}`);',
        "assert.equal(ours[0].name, 'DeprecationWarning');",
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return all([
      () => node(workDir, ['test/rename.test.mjs']),
      () => forbid(workDir, RENAME_FILES, /fetchUser/, 'still mentions fetchUser'),
      async () => {
        const src = await readFile(join(workDir, 'src/users.mjs'), 'utf8');
        return /export (async )?function loadUser\b/.test(src)
          ? { passed: true }
          : { passed: false, reason: 'src/users.mjs does not define loadUser' };
      },
    ]);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/users.mjs': [
        "const USERS = new Map([[1, { id: 1, name: 'Ada' }], [2, { id: 2, name: 'Linus' }]]);",
        '',
        '/** Look a user up by id; undefined when there is none. */',
        'export async function loadUser(id) {',
        '  return USERS.get(Number(id));',
        '}',
        '',
        'let warned = false;',
        '/** @deprecated use loadUser */',
        'export async function fetchUser(id) {',
        '  if (!warned) {',
        '    warned = true;',
        "    process.emitWarning('fetchUser is deprecated; use loadUser', {",
        "      type: 'DeprecationWarning',",
        "      code: 'OMX001',",
        '    });',
        '  }',
        '  return loadUser(id);',
        '}',
      ],
      'src/index.mjs': [
        "export { loadUser } from './users.mjs';",
        "export { dispatch } from './routes.mjs';",
      ],
      'src/routes.mjs': [
        "import * as users from './users.mjs';",
        '',
        "const TABLE = { 'user.get': 'loadUser' };",
        '',
        'export async function dispatch(route, arg) {',
        '  const name = TABLE[route];',
        '  if (!name || typeof users[name] !== "function") throw new Error(`no route ${route}`);',
        '  return users[name](arg);',
        '}',
      ],
      'src/cli.mjs': ["export const HELP = 'user <id>   print a user (calls loadUser)';"],
      'src/report.mjs': [
        "import { loadUser } from './users.mjs';",
        '',
        'export async function userLine(id) {',
        '  const u = await loadUser(id);',
        "  return u ? `#${u.id} ${u.name}` : 'unknown user';",
        '}',
      ],
    });
    return trace(5, 5, [610, 540, 180]);
  },
};

// ---------------------------------------------------------------------------------------------
// 5. Async race fix: a memoizing loader that runs duplicate loads, caches failures and lets a
//    stale in-flight load overwrite an invalidation.

const asyncRace: EvalTask = {
  id: 'async-race-fix',
  description: 'Fix duplicate loads, cached failures and stale writes in an async cache',
  goal: [
    '`createCache(loader)` in `src/cache.mjs` has async races: a rejected load stays cached',
    'forever (every later get rejects), and a load that was in flight when `invalidate(key)` ran',
    'still stores its stale value. Fix both while keeping concurrent gets sharing one in-flight',
    'load: failures are not cached (the next get retries), and a value loaded before an',
    'invalidate is returned to its callers but never cached. `src/prices.mjs` must keep working.',
    'Verify with `node test/cache.test.mjs`.',
  ].join(' '),
  gate: 'node test/cache.test.mjs',
  async setup(workDir) {
    await files(workDir, {
      'src/cache.mjs': [
        'export function createCache(loader) {',
        '  const values = new Map();',
        '  const inflight = new Map();',
        '  return {',
        '    async get(key) {',
        '      if (values.has(key)) return values.get(key);',
        '      if (inflight.has(key)) return inflight.get(key);',
        '      const pending = loader(key);',
        '      inflight.set(key, pending);',
        '      const value = await pending;',
        '      values.set(key, value);',
        '      inflight.delete(key);',
        '      return value;',
        '    },',
        '    invalidate(key) {',
        '      values.delete(key);',
        '    },',
        '    size: () => values.size,',
        '  };',
        '}',
      ],
      'src/prices.mjs': [
        "import { createCache } from './cache.mjs';",
        '',
        'export function priceBook(fetchPrice) {',
        '  const cache = createCache(fetchPrice);',
        '  return {',
        '    total: async (skus) => (await Promise.all(skus.map((s) => cache.get(s)))).reduce((a, b) => a + b, 0),',
        '    refresh: (sku) => cache.invalidate(sku),',
        '  };',
        '}',
      ],
      'test/cache.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { createCache } from '../src/cache.mjs';",
        "import { priceBook } from '../src/prices.mjs';",
        '',
        'function deferred() {',
        '  let resolve, reject;',
        '  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));',
        '  return { promise, resolve, reject };',
        '}',
        'const tick = () => new Promise((r) => setImmediate(r));',
        '',
        '// 1. concurrent gets share one load',
        'let calls = 0;',
        'const d1 = deferred();',
        'const c1 = createCache(() => (calls++, d1.promise));',
        "const both = Promise.all([c1.get('a'), c1.get('a'), c1.get('a')]);",
        'await tick();',
        'd1.resolve(7);',
        'assert.deepEqual(await both, [7, 7, 7]);',
        "assert.equal(calls, 1, 'one loader call for concurrent gets');",
        '',
        '// 2. failures are not cached',
        'let attempt = 0;',
        "const c2 = createCache(async () => { attempt++; if (attempt === 1) throw new Error('flaky'); return 'ok'; });",
        "await assert.rejects(c2.get('k'), /flaky/);",
        "assert.equal(await c2.get('k'), 'ok', 'retries after a failure');",
        '',
        '// 3. invalidate during an in-flight load: callers get the value, the cache does not keep it',
        'const loads = [];',
        'const c3 = createCache(() => { const d = deferred(); loads.push(d); return d.promise; });',
        "const stale = c3.get('x');",
        'await tick();',
        "c3.invalidate('x');",
        'loads[0].resolve(1);',
        'assert.equal(await stale, 1);',
        "const fresh = c3.get('x');",
        'await tick();',
        "assert.equal(loads.length, 2, 'invalidated value was not cached');",
        'loads[1].resolve(2);',
        'assert.equal(await fresh, 2);',
        "assert.equal(await c3.get('x'), 2, 'fresh value is cached');",
        'assert.equal(loads.length, 2);',
        '',
        '// 4. the price book totals once per sku even when asked concurrently',
        'let fetches = 0;',
        'const book = priceBook(async (sku) => { fetches++; await tick(); return sku.length; });',
        "assert.deepEqual(await Promise.all([book.total(['ab', 'abc']), book.total(['ab'])]), [5, 2]);",
        'assert.equal(fetches, 2);',
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return node(workDir, ['test/cache.test.mjs']);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/cache.mjs': [
        '/**',
        ' * Memoize an async loader per key: concurrent gets share one in-flight load, failures are',
        ' * dropped so the next get retries, and invalidate() bumps a generation so a load that started',
        ' * before it can answer its callers but never repopulates the cache.',
        ' */',
        'export function createCache(loader) {',
        '  const values = new Map();',
        '  const inflight = new Map();',
        '  const generation = new Map();',
        '  return {',
        '    get(key) {',
        '      if (values.has(key)) return Promise.resolve(values.get(key));',
        '      const pending = inflight.get(key);',
        '      if (pending) return pending;',
        '      const gen = generation.get(key) ?? 0;',
        '      const load = Promise.resolve()',
        '        .then(() => loader(key))',
        '        .then(',
        '          (value) => {',
        '            if ((generation.get(key) ?? 0) === gen) values.set(key, value);',
        '            return value;',
        '          },',
        '        )',
        '        .finally(() => {',
        '          if (inflight.get(key) === load) inflight.delete(key);',
        '        });',
        '      inflight.set(key, load);',
        '      return load;',
        '    },',
        '    invalidate(key) {',
        '      values.delete(key);',
        '      inflight.delete(key);',
        '      generation.set(key, (generation.get(key) ?? 0) + 1);',
        '    },',
        '    size: () => values.size,',
        '  };',
        '}',
      ],
    });
    return trace(3, 1, [520, 760, 240]);
  },
};

// ---------------------------------------------------------------------------------------------
// 6. CLI argument-parsing bug: a hand-rolled parser and its bin, checked by spawning the bin.

const cliArgs: EvalTask = {
  id: 'cli-args-bugfix',
  description:
    'Fix a hand-rolled argv parser and its bin: =, --, negatives, --no-, repeats, exit codes',
  goal: [
    '`parseArgs` in `src/args.mjs` and the `bin/tool.mjs` that uses it mishandle real command',
    'lines. Fix them so `node test/args.test.mjs` passes: `--key=value` keeps any `=` in the value,',
    '`--` ends option parsing, a negative number is a value (`--offset -5`), `--no-color` sets',
    'color to false, a repeated `--tag` collects an array, short clusters (`-vq`) set each flag,',
    'and an unknown option makes the bin print `unknown option: --x` to stderr and exit 2',
    '(nothing on stdout). Numbers stay strings. Do not edit the test.',
  ].join(' '),
  gate: 'node test/args.test.mjs',
  async setup(workDir) {
    await files(workDir, {
      'src/args.mjs': [
        "export const KNOWN = { flags: ['verbose', 'quiet', 'color'], options: ['name', 'offset', 'expr', 'tag'], short: { v: 'verbose', q: 'quiet' } };",
        '',
        'export function parseArgs(argv) {',
        '  const out = { _: [], color: true };',
        '  for (let i = 0; i < argv.length; i++) {',
        '    const arg = argv[i];',
        "    if (arg.startsWith('--')) {",
        "      const [key, value] = arg.slice(2).split('=');",
        '      if (value !== undefined) out[key] = value;',
        '      else if (KNOWN.flags.includes(key)) out[key] = true;',
        '      else out[key] = argv[++i];',
        "    } else if (arg.startsWith('-')) {",
        '      out[KNOWN.short[arg[1]]] = true;',
        '    } else out._.push(arg);',
        '  }',
        '  return out;',
        '}',
      ],
      'bin/tool.mjs': [
        "import { parseArgs } from '../src/args.mjs';",
        '',
        'try {',
        '  console.log(JSON.stringify(parseArgs(process.argv.slice(2))));',
        '} catch (err) {',
        '  console.log(String(err.message));',
        '}',
      ],
      'test/args.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { spawnSync } from 'node:child_process';",
        '',
        'const tool = (...args) => {',
        "  const r = spawnSync(process.execPath, ['bin/tool.mjs', ...args], { encoding: 'utf8' });",
        '  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };',
        '};',
        'const ok = (args, expected) => {',
        '  const r = tool(...args);',
        "  assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);",
        "  assert.deepEqual(JSON.parse(r.out), { _: [], color: true, ...expected }, args.join(' '));",
        '};',
        '',
        "ok(['--name', 'ada', 'file.txt'], { name: 'ada', _: ['file.txt'] });",
        "ok(['--expr=a=b==c'], { expr: 'a=b==c' });",
        "ok(['--offset', '-5'], { offset: '-5' });",
        "ok(['--offset=-5'], { offset: '-5' });",
        "ok(['--no-color'], { color: false });",
        "ok(['--tag', 'a', '--tag=b', '--tag', 'c'], { tag: ['a', 'b', 'c'] });",
        "ok(['-vq', 'x'], { verbose: true, quiet: true, _: ['x'] });",
        "ok(['--verbose', '--', '--name', '-v'], { verbose: true, _: ['--name', '-v'] });",
        "ok(['--tag', 'only'], { tag: ['only'] });",
        '',
        "const bad = tool('--nope');",
        'assert.equal(bad.code, 2);',
        "assert.equal(bad.out, '');",
        'assert.match(bad.err, /unknown option: --nope/);',
        "const missing = tool('--name');",
        'assert.equal(missing.code, 2);',
        'assert.match(missing.err, /--name needs a value/);',
        "assert.equal(tool('-z').code, 2);",
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return node(workDir, ['test/args.test.mjs']);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/args.mjs': [
        "export const KNOWN = { flags: ['verbose', 'quiet', 'color'], options: ['name', 'offset', 'expr', 'tag'], short: { v: 'verbose', q: 'quiet' } };",
        "const REPEATABLE = new Set(['tag']);",
        '',
        'export class ArgError extends Error {}',
        '',
        'function setOption(out, key, value) {',
        '  if (REPEATABLE.has(key)) out[key] = [...(out[key] ?? []), value];',
        '  else out[key] = value;',
        '}',
        '',
        'export function parseArgs(argv) {',
        '  const out = { _: [], color: true };',
        '  for (let i = 0; i < argv.length; i++) {',
        '    const arg = argv[i];',
        "    if (arg === '--') {",
        '      out._.push(...argv.slice(i + 1));',
        '      break;',
        '    }',
        "    if (arg.startsWith('--')) {",
        "      const eq = arg.indexOf('=');",
        '      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);',
        "      if (eq === -1 && key.startsWith('no-') && KNOWN.flags.includes(key.slice(3))) {",
        '        out[key.slice(3)] = false;',
        '      } else if (KNOWN.flags.includes(key) && eq === -1) {',
        '        out[key] = true;',
        '      } else if (KNOWN.options.includes(key)) {',
        '        const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);',
        '        // A value may look like an option only when it is a number (`--offset -5`).',
        "        if (value === undefined || (eq === -1 && value.startsWith('-') && !/^-\\d/.test(value)))",
        '          throw new ArgError(`--${key} needs a value`);',
        '        setOption(out, key, value);',
        '      } else throw new ArgError(`unknown option: --${key}`);',
        "    } else if (arg.startsWith('-') && arg.length > 1) {",
        '      for (const ch of arg.slice(1)) {',
        '        const flag = KNOWN.short[ch];',
        '        if (!flag) throw new ArgError(`unknown option: -${ch}`);',
        '        out[flag] = true;',
        '      }',
        '    } else out._.push(arg);',
        '  }',
        '  return out;',
        '}',
      ],
      'bin/tool.mjs': [
        "import { ArgError, parseArgs } from '../src/args.mjs';",
        '',
        'try {',
        '  console.log(JSON.stringify(parseArgs(process.argv.slice(2))));',
        '} catch (err) {',
        '  if (!(err instanceof ArgError)) throw err;',
        '  console.error(err.message);',
        '  process.exitCode = 2;',
        '}',
      ],
    });
    return trace(3, 2, [580, 820, 260]);
  },
};

// ---------------------------------------------------------------------------------------------
// 7. JSON persistence fix: torn writes, lost concurrent updates, Dates that don't round-trip and
//    a corrupt file silently reset to empty.

const jsonPersistence: EvalTask = {
  id: 'json-persistence-fix',
  description:
    'Make a JSON-file store crash-safe, serialize updates, revive Dates, refuse corrupt files',
  goal: [
    '`openStore(file, fs)` in `src/store.mjs` persists todos as JSON and loses data. Fix it so',
    '`node test/store.test.mjs` passes: writes are atomic (write a temp file in the same folder,',
    'then rename; a failed write leaves the old file intact and no temp file behind), concurrent',
    '`update(fn)` calls are applied one after another (none lost), `dueAt` Dates come back as',
    'Dates after reopening, a missing file opens empty, and a corrupt file throws an error naming',
    'the file instead of being reset. `src/todos.mjs` must keep working. Do not edit the test.',
  ].join(' '),
  gate: 'node test/store.test.mjs',
  async setup(workDir) {
    await files(workDir, {
      'src/store.mjs': [
        "import * as nodeFs from 'node:fs/promises';",
        '',
        'export async function openStore(file, fs = nodeFs) {',
        '  let data;',
        '  try {',
        "    data = JSON.parse(await fs.readFile(file, 'utf8'));",
        '  } catch {',
        '    data = { todos: [] };',
        '  }',
        '  return {',
        '    get: () => data,',
        '    async update(fn) {',
        "      const next = fn(JSON.parse(await fs.readFile(file, 'utf8').catch(() => JSON.stringify(data))));",
        '      data = next;',
        '      await fs.writeFile(file, JSON.stringify(next));',
        '    },',
        '  };',
        '}',
      ],
      'src/todos.mjs': [
        "import { openStore } from './store.mjs';",
        '',
        'export async function addTodo(file, title, dueAt) {',
        '  const store = await openStore(file);',
        '  await store.update((d) => ({ ...d, todos: [...d.todos, { title, dueAt, done: false }] }));',
        '  return store.get().todos.length;',
        '}',
      ],
      'test/store.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import * as fs from 'node:fs/promises';",
        "import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';",
        "import { tmpdir } from 'node:os';",
        "import { join } from 'node:path';",
        "import { openStore } from '../src/store.mjs';",
        "import { addTodo } from '../src/todos.mjs';",
        '',
        "const dir = await mkdtemp(join(tmpdir(), 'store-'));",
        "const file = join(dir, 'todos.json');",
        '',
        '// missing file opens empty; Dates round-trip',
        'const s = await openStore(file);',
        'assert.deepEqual(s.get(), { todos: [] });',
        "const due = new Date('2026-03-01T09:30:00.000Z');",
        "await s.update((d) => ({ ...d, todos: [{ title: 'ship', dueAt: due, done: false }] }));",
        'const again = await openStore(file);',
        'const t = again.get().todos[0];',
        "assert.ok(t.dueAt instanceof Date, 'dueAt revived as a Date');",
        'assert.equal(t.dueAt.getTime(), due.getTime());',
        '',
        '// concurrent updates are serialized',
        "const counter = await openStore(join(dir, 'count.json'));",
        'await Promise.all(Array.from({ length: 25 }, () => counter.update((d) => ({ ...d, n: (d.n ?? 0) + 1 }))));',
        'assert.equal(counter.get().n, 25);',
        "assert.equal((await openStore(join(dir, 'count.json'))).get().n, 25);",
        '',
        '// a write that dies half-way leaves the old file intact and no temp file',
        "const before = await readFile(file, 'utf8');",
        "const tearing = { ...fs, writeFile: async (p, text) => { await fs.writeFile(p, String(text).slice(0, 5)); throw new Error('disk full'); } };",
        'const torn = await openStore(file, tearing);',
        'await assert.rejects(torn.update((d) => ({ ...d, todos: [] })), /disk full/);',
        "assert.equal(await readFile(file, 'utf8'), before, 'old file intact');",
        "assert.deepEqual((await readdir(dir)).sort(), ['count.json', 'todos.json']);",
        '',
        '// a corrupt file is an error naming the file, not an empty store',
        "await writeFile(join(dir, 'bad.json'), '{\"todos\": [');",
        "await assert.rejects(openStore(join(dir, 'bad.json')), (e) => e.message.includes('bad.json'));",
        '',
        "assert.equal(await addTodo(join(dir, 'via.json'), 'x', new Date(0)), 1);",
        "assert.equal(await addTodo(join(dir, 'via.json'), 'y', new Date(0)), 2);",
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return node(workDir, ['test/store.test.mjs']);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/store.mjs': [
        "import * as nodeFs from 'node:fs/promises';",
        "import { basename, dirname, join } from 'node:path';",
        '',
        'const ISO = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$/;',
        "const revive = (key, value) => (key === 'dueAt' && typeof value === 'string' && ISO.test(value) ? new Date(value) : value);",
        '',
        'async function read(file, fs) {',
        '  let text;',
        '  try {',
        "    text = await fs.readFile(file, 'utf8');",
        '  } catch (err) {',
        "    if (err.code === 'ENOENT') return { todos: [] };",
        '    throw err;',
        '  }',
        '  try {',
        '    return JSON.parse(text, revive);',
        '  } catch (err) {',
        '    throw new Error(`${file} is not valid JSON (${err.message}); fix or move it`);',
        '  }',
        '}',
        '',
        '/** Write to a temp file beside the target, then rename over it: readers see old or new, never half. */',
        'async function writeAtomic(file, text, fs) {',
        '  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.tmp`);',
        '  try {',
        '    await fs.writeFile(tmp, text);',
        '    await fs.rename(tmp, file);',
        '  } catch (err) {',
        '    await (fs.rm ?? nodeFs.rm)(tmp, { force: true });',
        '    throw err;',
        '  }',
        '}',
        '',
        'export async function openStore(file, fs = nodeFs) {',
        '  let data = await read(file, fs);',
        '  let queue = Promise.resolve();',
        '  return {',
        '    get: () => data,',
        '    update(fn) {',
        '      // One update at a time, each on the result of the last: none is lost.',
        '      const run = queue.then(async () => {',
        '        const next = fn(data);',
        '        await writeAtomic(file, JSON.stringify(next), fs);',
        '        data = next;',
        '      });',
        '      queue = run.catch(() => undefined);',
        '      return run;',
        '    },',
        '  };',
        '}',
      ],
    });
    return trace(2, 1, [640, 980, 300]);
  },
};

export const HARD_TASKS: EvalTask[] = [
  moneyRefactor,
  schemaRepair,
  csvEdgeCases,
  crossFileRename,
  asyncRace,
  cliArgs,
  jsonPersistence,
];
