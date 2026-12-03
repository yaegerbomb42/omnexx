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

export const HARD_TASKS: EvalTask[] = [moneyRefactor, schemaRepair, csvEdgeCases];
