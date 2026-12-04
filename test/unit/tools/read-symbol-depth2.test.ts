import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { estimateTokens } from '../../../src/core/tokens.js';
import { readTool } from '../../../src/tools/read.js';
import { MAX_CHARS, readSymbolTool, renderSlice } from '../../../src/tools/read-symbol.js';
import { searchTool } from '../../../src/tools/search.js';
import { readSymbolHeuristic } from '../../../src/tools/symbol-heuristic.js';
import { disposeTsWorkers } from '../../../src/tools/ts-worker.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeTsWorkers);

const PY_FILES: Record<string, string> = {
  'pkg/__init__.py': '',
  'pkg/aardvark.py': ['def alpha(item):', '    return "aardvark"', ''].join('\n'),
  'pkg/helpers.py': [
    'class Item:',
    '    def __init__(self, sku: str, qty: int):',
    '        self.sku = sku',
    '        self.qty = qty',
    '',
    '',
    'class Result:',
    '    def __init__(self, cents: int):',
    '        self.cents = cents',
    '',
    '',
    'def alpha(item: Item) -> Result:',
    '    return Result(item.qty * 100)',
    '',
    '',
    'def helper(items):',
    '    return Result(0)',
    '',
    '',
    'class Worker:',
    '    def run(self, item: Item) -> Result:',
    '        return self.finish(item)',
    '',
    '    def finish(self, item: Item) -> Result:',
    '        return alpha(item)',
    '',
  ].join('\n'),
  'pkg/other.py': [
    'from pkg.helpers import Item, Result',
    '',
    '',
    'def alpha(item: Item) -> Result:',
    '    return Result(item.qty * 7)',
    '',
  ].join('\n'),
  'pkg/main.py': [
    'from pkg.helpers import Item, Result, Worker, alpha',
    'from pkg.other import alpha as other_alpha',
    '',
    '',
    'def beta(a: Result, b: Result) -> Result:',
    '    return Result(a.cents + b.cents)',
    '',
    '',
    'def process(items: list[Item], helper) -> Result | None:',
    '    first = alpha(items[0])',
    '    second = other_alpha(items[0])',
    '    worker = Worker()',
    '    ran = worker.run(items[0])',
    '    extra = helper(items)',
    '    note = "alpha( in a string is not a call"  # alpha(items[0]) in a comment neither',
    '    return beta(first, second)',
    '',
    '',
    'def caller() -> Result | None:',
    '    return process([Item("a", 2)], alpha)',
    '',
    '',
    'class Sub(Worker):',
    '    pass',
    '',
    '',
    'def via_sub(item: Item) -> Result:',
    '    return Sub().run(item)',
    '',
    '',
    'def via_param(thing, item: Item) -> Result:',
    '    return thing.run(item)',
    '',
  ].join('\n'),
  'pkg/sub.py': [
    'from .helpers import Item, Result, alpha',
    'from pkg import helpers',
    '',
    '',
    'def use_alpha(item: Item) -> Result:',
    '    return alpha(item)',
    '',
    '',
    'def use_chain(item: Item) -> Result:',
    '    return helpers.alpha(item)',
    '',
  ].join('\n'),
};

const GO_FILES: Record<string, string> = {
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'shop/item.go': [
    'package shop',
    '',
    'type Item struct {',
    '\tSKU string',
    '\tQty int',
    '}',
    '',
    'type Result struct {',
    '\tCents int',
    '}',
    '',
    'type config struct {',
    '\tFactor int',
    '}',
    '',
  ].join('\n'),
  'shop/helpers.go': [
    'package shop',
    '',
    'func Alpha(it Item) Result {',
    '\treturn Result{Cents: it.Qty * 100}',
    '}',
    '',
    'func Beta(a, b Result) Result {',
    '\treturn Result{Cents: a.Cents + b.Cents}',
    '}',
    '',
    'func helper(items []Item) Result {',
    '\treturn Result{}',
    '}',
    '',
    'type Worker struct{}',
    '',
    'func (w *Worker) Run(it Item) Result {',
    '\treturn w.finish(it)',
    '}',
    '',
    'func (w *Worker) finish(it Item) Result {',
    '\treturn Alpha(it)',
    '}',
    '',
    'type Runner interface {',
    '\tRun(Item) Result',
    '}',
    '',
    'type FastWorker struct {',
    '\tWorker',
    '}',
    '',
    'func viaIface(r Runner, it Item) Result {',
    '\treturn r.Run(it)',
    '}',
    '',
    'func viaEmbed(it Item) Result {',
    '\tfw := &FastWorker{}',
    '\treturn fw.Run(it)',
    '}',
    '',
    'func load(c *config) *Result {',
    '\treturn &Result{Cents: c.Factor}',
    '}',
    '',
  ].join('\n'),
  'other/other.go': [
    'package other',
    '',
    'import "example.com/shop/shop"',
    '',
    'func Alpha(it shop.Item) shop.Result {',
    '\treturn shop.Result{Cents: it.Qty * 7}',
    '}',
    '',
  ].join('\n'),
  'shop/process.go': [
    'package shop',
    '',
    'import "example.com/shop/other"',
    '',
    'func Process(items []Item, helper func([]Item) Result) *Result {',
    '\tfirst := Alpha(items[0])',
    '\tsecond := other.Alpha(items[0])',
    '\tw := &Worker{}',
    '\tran := w.Run(items[0])',
    '\textra := helper(items)',
    '\t_ = ran',
    '\t_ = extra',
    '\ttotal := Beta(first, second)',
    '\treturn &total',
    '}',
    '',
  ].join('\n'),
  'cmd/main.go': [
    'package main',
    '',
    'import "example.com/shop/shop"',
    '',
    'func Process() {',
    '}',
    '',
    'func main() {',
    '\tshop.Process(nil, nil)',
    '\tProcess()',
    '\tnote := "Alpha( in a string"',
    '\t// Alpha(nil) in a comment',
    '\t_ = note',
    '}',
    '',
  ].join('\n'),
};

const TS_FILES: Record<string, string> = {
  'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, target: 'es2022', module: 'nodenext', noEmit: true },
    include: ['src'],
  }),
  'src/types.ts': [
    'export interface Order {',
    '  id: string;',
    '  items: Item[];',
    '}',
    '',
    'export interface Item {',
    '  sku: string;',
    '  qty: number;',
    '}',
    '',
    'export type Total = { cents: number };',
    '',
  ].join('\n'),
  'src/price.ts': [
    "import type { Item, Order, Total } from './types.js';",
    '',
    'export function lineCents(item: Item): number {',
    '  return item.qty * 100;',
    '}',
    '',
    'export function orderTotal(order: Order): Total {',
    '  let cents = 0;',
    '  for (const item of order.items) cents += lineCents(item);',
    '  return { cents };',
    '}',
    '',
  ].join('\n'),
  'src/checkout.ts': [
    "import { orderTotal } from './price.js';",
    "import type { Order } from './types.js';",
    '',
    'export function checkout(order: Order): string {',
    '  const t = orderTotal(order);',
    '  return `paid ${String(t.cents)}`;',
    '}',
    '',
    'export function preview(order: Order): number {',
    '  return orderTotal(order).cents;',
    '}',
    '',
  ].join('\n'),
  'src/apply.ts': [
    "import type { Order } from './types.js';",
    '',
    'export function helper(order: Order): number {',
    '  return order.items.length;',
    '}',
    '',
    'export function apply(order: Order, helper: (o: Order) => number): number {',
    '  return helper(order) + Math.max(1, 2);',
    '}',
    '',
  ].join('\n'),
};

async function repo(files: Record<string, string>, withTs = false) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  if (withTs) {
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
  }
  return { root, ctx: await toolContext(root) };
}

describe('read_symbol depth 2: Python parity', () => {
  it('resolves callees by import linkage, labels the shadowed call, packs bodies', async () => {
    const { root } = await repo(PY_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'process', depth: 2 });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    // alpha resolves through the import to helpers.py, never to the aardvark decoy;
    // the aliased import resolves to other.py.
    expect(r.callees.map((c) => `${c.file}:${String(c.line)}`)).toEqual([
      'pkg/helpers.py:12',
      'pkg/other.py:4',
      'pkg/helpers.py:20',
      'pkg/helpers.py:21',
      'pkg/main.py:5',
    ]);
    expect(r.calleeBodies.map((b) => b.lines.join('\n'))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('return Result(item.qty * 100)'),
        expect.stringContaining('return Result(item.qty * 7)'),
        expect.stringContaining('return self.finish(item)'),
        expect.stringContaining('return Result(a.cents + b.cents)'),
      ]),
    );
    expect(JSON.stringify(r.calleeBodies)).not.toContain('aardvark');
    // The parameter named helper shadows the repo function: labeled, not resolved.
    expect(r.unresolved).toEqual([
      expect.objectContaining({ name: 'helper', site: false, line: 14 }),
    ]);
    expect(r.unresolved[0]?.reason).toMatch(/bound to a local/);
    // Signature types from annotations, including `Result | None`.
    expect(r.types.map((t) => `${t.file}:${String(t.start)}`)).toEqual([
      'pkg/helpers.py:1',
      'pkg/helpers.py:7',
    ]);
    expect(r.callSites.map((s) => `${s.context.file}:${String(s.line)}`)).toEqual([
      'pkg/main.py:20',
    ]);
  });

  it('proves method sites via assignment typing and inheritance; labels the unprovable', async () => {
    const { root } = await repo(PY_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'run', depth: 2 });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.callees.map((c) => c.line)).toEqual([24]); // self.finish
    expect(r.callSites.map((s) => s.line)).toEqual([13, 28]); // worker.run, Sub().run
    expect(r.unresolved).toEqual([expect.objectContaining({ name: 'run', site: true, line: 32 })]);
    expect(r.unresolved[0]?.reason).toMatch(/receiver type unknown/);
  });

  it('finds call sites through relative imports and module chains; strings/comments excluded', async () => {
    const { root } = await repo(PY_FILES);
    const r = await readSymbolHeuristic(root, {
      symbol: 'alpha',
      path: 'pkg/helpers.py',
      depth: 2,
    });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.callSiteTotal).toBe(4);
    expect(r.callSites.map((s) => `${s.context.file}:${String(s.line)}`)).toEqual([
      'pkg/helpers.py:25',
      'pkg/main.py:10',
      'pkg/sub.py:6',
      'pkg/sub.py:10',
    ]);
    expect(r.unresolvedTotal).toBe(0);
  });

  it('one depth-2 call replaces the manual trace, with fewer tokens', async () => {
    const { ctx } = await repo(PY_FILES);
    const one = (await readSymbolTool.run({ symbol: 'process', depth: 2 }, ctx)).content;
    expect(one).toContain('Callees (5):');
    expect(one).toContain('Unresolved (1):');
    expect(one).toContain('>   20     return process([Item("a", 2)], alpha)');
    const steps = [
      await searchTool.run({ pattern: 'def process' }, ctx),
      await readTool.run({ path: 'pkg/main.py' }, ctx),
      await searchTool.run({ pattern: 'def alpha' }, ctx),
      await readTool.run({ path: 'pkg/helpers.py' }, ctx),
      await readTool.run({ path: 'pkg/other.py' }, ctx),
      await searchTool.run({ pattern: 'process\\(' }, ctx),
    ];
    const multi = steps.map((s) => s.content).join('\n');
    // Measured: ~497 tokens in one call vs ~800 over six calls (and the manual path
    // still leaves alpha/helper ambiguous).
    expect(estimateTokens(one)).toBeLessThan(estimateTokens(multi));
  });
});

describe('read_symbol depth 2: Go parity', () => {
  it('resolves same-package, selector and method callees; labels the shadowed call', async () => {
    const { root } = await repo(GO_FILES);
    const r = await readSymbolHeuristic(root, {
      symbol: 'Process',
      path: 'shop/process.go',
      depth: 2,
    });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.callees.map((c) => `${c.file}:${String(c.line)}`)).toEqual([
      'shop/helpers.go:3', // shop.Alpha, not other.Alpha
      'other/other.go:5',
      'shop/helpers.go:17',
      'shop/helpers.go:7',
    ]);
    expect(r.unresolved).toEqual([
      expect.objectContaining({ name: 'helper', site: false, line: 10 }),
    ]);
    expect(r.types.map((t) => `${t.file}:${String(t.start)}`)).toEqual([
      'shop/item.go:3',
      'shop/item.go:8',
    ]);
    // Only the selector call in main is a site; main's own Process() is a different symbol.
    expect(r.callSites.map((s) => `${s.context.file}:${String(s.line)}`)).toEqual([
      'cmd/main.go:9',
    ]);
  });

  it('expands lowercase (unexported) signature types', async () => {
    const { root } = await repo(GO_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'load', depth: 2 });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.types.map((t) => t.lines[0])).toEqual([
      'type config struct {',
      'type Result struct {',
    ]);
  });

  it('proves method sites via receiver typing and embedding; labels interface dispatch', async () => {
    const { root } = await repo(GO_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'Run', depth: 2 });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.callees.map((c) => c.line)).toEqual([21]); // w.finish via receiver
    expect(r.callSites.map((s) => `${s.context.file}:${String(s.line)}`)).toEqual([
      'shop/helpers.go:39', // fw.Run via embedded Worker
      'shop/process.go:9', // w.Run via &Worker{}
    ]);
    expect(r.unresolved).toEqual([
      expect.objectContaining({ name: 'Run', site: true, file: 'shop/helpers.go', line: 34 }),
    ]);
    expect(r.unresolved[0]?.reason).toMatch(/interface dispatch/);
  });

  it('excludes string/comment decoys and other-package namesakes from call sites', async () => {
    const { root } = await repo(GO_FILES);
    const r = await readSymbolHeuristic(root, {
      symbol: 'Alpha',
      path: 'shop/helpers.go',
      depth: 2,
    });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.callSiteTotal).toBe(2);
    expect(r.callSites.map((s) => `${s.context.file}:${String(s.line)}`)).toEqual([
      'shop/helpers.go:22',
      'shop/process.go:6',
    ]);
  });

  it('one depth-2 call replaces the manual trace, with fewer tokens', async () => {
    const { ctx } = await repo(GO_FILES);
    const one = (
      await readSymbolTool.run({ symbol: 'Process', path: 'shop/process.go', depth: 2 }, ctx)
    ).content;
    expect(one).toContain('Callees (4):');
    expect(one).toContain('Unresolved (1):');
    const steps = [
      await searchTool.run({ pattern: 'func Process' }, ctx),
      await readTool.run({ path: 'shop/process.go' }, ctx),
      await searchTool.run({ pattern: 'func Alpha' }, ctx),
      await readTool.run({ path: 'shop/helpers.go' }, ctx),
      await readTool.run({ path: 'other/other.go' }, ctx),
      await readTool.run({ path: 'shop/item.go' }, ctx),
      await searchTool.run({ pattern: 'Process\\(' }, ctx),
    ];
    const multi = steps.map((s) => s.content).join('\n');
    // Measured: 398 tokens in one call vs 799 over seven calls.
    expect(estimateTokens(one) * 1.5).toBeLessThan(estimateTokens(multi));
  });
});

describe('read_symbol depth 2: TypeScript', () => {
  it('heuristic engine packs callee bodies and call sites with context', async () => {
    const { root } = await repo(TS_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'orderTotal', depth: 2 });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.calleeBodies.map((b) => b.lines.join('\n'))).toEqual([
      expect.stringContaining('return item.qty * 100;'),
    ]);
    expect(r.callSites.map((s) => `${s.context.file}:${String(s.line)}`)).toEqual([
      'src/checkout.ts:5',
      'src/checkout.ts:10',
    ]);
    expect(r.unresolvedTotal).toBe(0);
  });

  it('language service packs bodies and sites, and labels a shadowed callee', async () => {
    const { ctx } = await repo(TS_FILES, true);
    const r = await readSymbolTool.run({ symbol: 'orderTotal', depth: 2 }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('Callees (1):');
    expect(r.content).toContain('return item.qty * 100;');
    expect(r.content).toContain('Call sites (2):');
    expect(r.content).toContain('>    5   const t = orderTotal(order);');
    expect(r.content).not.toContain('Unresolved');
    const shadowed = await readSymbolTool.run({ symbol: 'apply', depth: 2 }, ctx);
    expect(shadowed.content).toContain('Unresolved (1):');
    expect(shadowed.content).toContain('helper — bound to a local; target unknown');
    expect(shadowed.content).not.toContain('return order.items.length;');
  }, 30_000);
});

describe('read_symbol depth 2: packing', () => {
  it('caps the slice at the budget, stubs bodies, and counts omissions', () => {
    const body = (file: string, start: number, n: number) => ({
      file,
      start,
      end: start + n - 1,
      lines: Array.from({ length: n }, (_, i) => `  const v${String(i)} = ${String(i)};`),
    });
    const out = renderSlice({
      kind: 'found',
      engine: 'heuristic',
      def: body('src/big.ts', 1, 300),
      types: [body('src/t.ts', 1, 80)],
      callers: [],
      callees: [],
      callerTotal: 0,
      calleeTotal: 12,
      calleeBodies: Array.from({ length: 12 }, (_, i) => body(`src/c${String(i)}.ts`, 1, 40)),
      callSites: Array.from({ length: 10 }, (_, i) => ({
        line: 5,
        context: body(`src/s${String(i)}.ts`, 3, 5),
      })),
      callSiteTotal: 10,
      unresolved: [
        {
          name: 'helper',
          reason: 'bound to a local; target unknown',
          file: 'src/big.ts',
          line: 9,
          site: false,
        },
      ],
      unresolvedTotal: 1,
    });
    expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(out).toContain('omitted for budget:');
    expect(out).toMatch(/… \(\d+ lines; read src\/c\d+\.ts start 1\)/); // a stubbed body
    expect(out).toContain('Unresolved (1):');
    expect(out).toContain('helper — bound to a local; target unknown (src/big.ts:9)');
  });
});
