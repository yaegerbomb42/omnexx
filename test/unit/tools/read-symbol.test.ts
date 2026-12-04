import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { estimateTokens } from '../../../src/core/tokens.js';
import { outlineTool } from '../../../src/tools/outline.js';
import { readTool } from '../../../src/tools/read.js';
import {
  lookupSymbol,
  MAX_CHARS,
  readSymbolTool,
  renderBatch,
  renderFound,
  renderResult,
  renderSlice,
  symbolRefFiles,
  symbolShownTargets,
} from '../../../src/tools/read-symbol.js';
import type { SourceBlock, SymbolFound } from '../../../src/tools/symbol-types.js';
import { searchTool } from '../../../src/tools/search.js';
import { readSymbolHeuristic } from '../../../src/tools/symbol-heuristic.js';
import { disposeTsWorkers } from '../../../src/tools/ts-worker.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeTsWorkers);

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
  'src/dup-a.ts': 'export function helper(): number {\n  return 1;\n}\n',
  'src/dup-b.ts': 'export function helper(): number {\n  return 2;\n}\n',
};

const PY_FILES: Record<string, string> = {
  'app/models.py': [
    'class Order:',
    '    def __init__(self, items):',
    '        self.items = items',
    '',
  ].join('\n'),
  'app/price.py': [
    'from app.models import Order',
    '',
    'def line_cents(qty):',
    '    return qty * 100',
    '',
    'def order_total(order: Order) -> int:',
    '    total = 0',
    '    for qty in order.items:',
    '        total += line_cents(qty)',
    '    return total',
    '',
    'def checkout(order):',
    '    return order_total(order)',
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

describe('read_symbol with the TypeScript language service', () => {
  it('returns the definition, signature types across files, callers and callees', async () => {
    const { ctx } = await repo(TS_FILES, true);
    const r = await readSymbolTool.run({ symbol: 'orderTotal', depth: 1 }, ctx);
    expect(r.isError).toBeFalsy();
    const out = r.content;
    expect(out).toContain('src/price.ts:7-11');
    expect(out).toContain('    9   for (const item of order.items) cents += lineCents(item);');
    // Types from the signature, resolved in another file.
    expect(out).toContain('src/types.ts:1-4');
    expect(out).toContain('src/types.ts:11-11');
    // Callers are the enclosing functions; imports are not callers.
    expect(out).toContain('Callers (2):');
    expect(out).toContain('src/checkout.ts:4  export function checkout(order: Order): string {');
    expect(out).toContain('src/checkout.ts:9  export function preview(order: Order): number {');
    expect(out).not.toContain('src/checkout.ts:1 ');
    expect(out).toContain('Callees (1):');
    expect(out).toContain('src/price.ts:3  export function lineCents(item: Item): number {');
    expect((await lookupSymbol(ctx, { symbol: 'orderTotal', depth: 0 })).kind).toBe('found');
    const viaTs = await lookupSymbol(ctx, { symbol: 'lineCents', depth: 0 });
    expect(viaTs.kind === 'found' && viaTs.engine).toBe('typescript');
  }, 30_000);

  it('lists candidates for an ambiguous name and resolves it with path', async () => {
    const { ctx } = await repo(TS_FILES, true);
    const amb = await readSymbolTool.run({ symbol: 'helper' }, ctx);
    expect(amb.content).toMatch(/^2 definitions named helper/);
    expect(amb.content).toContain('src/dup-a.ts:1');
    expect(amb.content).toContain('src/dup-b.ts:1');
    const one = await readSymbolTool.run({ symbol: 'helper', path: 'src/dup-b.ts' }, ctx);
    expect(one.content).toContain('return 2;');
    expect(one.content).not.toContain('return 1;');
  }, 30_000);

  it('suggests close names for a missing symbol', async () => {
    const { ctx } = await repo(TS_FILES, true);
    const r = await readSymbolTool.run({ symbol: 'ordrTotal' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/no definition of ordrTotal\. Close names: .*orderTotal/);
  }, 30_000);

  it('costs fewer tokens than the search + outline + read sequence it replaces', async () => {
    const { ctx } = await repo(TS_FILES, true);
    const one = (await readSymbolTool.run({ symbol: 'orderTotal', depth: 1 }, ctx)).content;
    // The usual turns: find the definition, outline it, read it, find the types, read them,
    // find the callers. Each tool call also costs a round trip of the whole context.
    const steps = [
      await searchTool.run({ pattern: 'function orderTotal' }, ctx),
      await outlineTool.run({ path: 'src/price.ts' }, ctx),
      await readTool.run({ path: 'src/price.ts' }, ctx),
      await searchTool.run({ pattern: 'interface Order|type Total' }, ctx),
      await readTool.run({ path: 'src/types.ts' }, ctx),
      await searchTool.run({ pattern: 'orderTotal\\(' }, ctx),
    ];
    const multi = steps.map((s) => s.content).join('\n');
    // Measured: 205 tokens in one call vs 468 over six calls.
    expect(estimateTokens(one) * 2).toBeLessThan(estimateTokens(multi));
  }, 30_000);
});

describe('read_symbol heuristic fallback', () => {
  it('reads a Python function with its annotated type, callers and callees', async () => {
    const { ctx } = await repo(PY_FILES);
    const r = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    const out = r.content;
    expect(out).toContain('app/price.py:6-10');
    expect(out).toContain('   10     return total');
    expect(out).toContain('app/models.py:1-3');
    expect(out).toContain('Callers (1):');
    expect(out).toContain('app/price.py:12  def checkout(order):');
    expect(out).toContain('Callees (1):');
    expect(out).toContain('app/price.py:3  def line_cents(qty):');
  });

  it('works for TS without a typescript install, and lists ambiguous names', async () => {
    const { root } = await repo(TS_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'orderTotal', depth: 1 });
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.engine).toBe('heuristic');
    expect([r.def.start, r.def.end]).toEqual([7, 11]);
    expect(r.types.map((t) => `${t.file}:${String(t.start)}`)).toEqual([
      'src/types.ts:1',
      'src/types.ts:11',
    ]);
    expect(r.callers.map((c) => c.line)).toEqual([4, 9]);
    const amb = await readSymbolHeuristic(root, { symbol: 'helper', depth: 0 });
    expect(amb.kind).toBe('ambiguous');
  });

  it('suggests close names when nothing matches', async () => {
    const { root } = await repo(PY_FILES);
    const r = await readSymbolHeuristic(root, { symbol: 'order_totl', depth: 0 });
    expect(r).toEqual({ kind: 'missing', suggestions: ['order_total'] });
  });

  it('rejects a path outside the repo', async () => {
    const { ctx } = await repo(PY_FILES);
    const r = await readSymbolTool.run({ symbol: 'checkout', path: '../elsewhere' }, ctx);
    expect(r.isError).toBe(true);
  });
});

describe('read_symbol output cap', () => {
  it('trims a huge definition to the budget and says how to read the rest', () => {
    const lines = Array.from({ length: 2_000 }, (_, i) => `  const v${String(i)} = ${String(i)};`);
    const out = renderFound(
      {
        kind: 'found',
        engine: 'heuristic',
        def: { file: 'src/big.ts', start: 1, end: 2_000, lines },
        types: [],
        callers: [],
        callees: [],
        callerTotal: 0,
        calleeTotal: 0,
        calleeBodies: [],
        callSites: [],
        callSiteTotal: 0,
        unresolved: [],
        unresolvedTotal: 0,
      },
      1,
    );
    expect(out.length).toBeLessThanOrEqual(MAX_CHARS + 100);
    expect(out).toMatch(/… lines \d+-2000 not shown \(read src\/big\.ts start \d+\)/);
    expect(out).toContain('output capped');
    expect(out).toContain('Callers: none found');
  });
});

/** Unrelated functions padding a file, so windowed reads pay for lines the slice skips. */
function filler(prefix: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => [
    `export function ${prefix}${String(i)}(x: number): number {`,
    `  return x + ${String(i)};`,
    '}',
    '',
  ]).flat();
}

function calleeFile(name: string, marker: string): string {
  return [
    ...filler(`${name}Filler`, 25),
    `export function ${name}(input: string): string {`,
    `  const tag = "${marker}";`,
    '  const parts = input.split(",");',
    '  let out = tag;',
    '  for (const part of parts) {',
    '    out += part.trim();',
    '    out += ";";',
    '  }',
    '  return out;',
    '}',
    '',
    ...filler(`${name}Tail`, 10),
  ].join('\n');
}

const GRAPH_FILES: Record<string, string> = {
  'src/load.ts': calleeFile('zetaLoad', 'ZETA_BODY'),
  'src/check.ts': calleeFile('alphaCheck', 'ALPHA_BODY'),
  'src/emit.ts': calleeFile('midEmit', 'MID_BODY'),
  'src/pipeline.ts': [
    "import { zetaLoad } from './load.js';",
    "import { alphaCheck } from './check.js';",
    "import { midEmit } from './emit.js';",
    '',
    'export function runPipeline(path: string): string {',
    '  const raw = zetaLoad(path);',
    '  const checked = alphaCheck(raw);',
    '  return midEmit(checked);',
    '}',
    '',
  ].join('\n'),
  'src/main.ts': [
    "import { runPipeline } from './pipeline.js';",
    '',
    'export function mainA(): string {',
    '  const out = runPipeline("a.txt");',
    '  return out.toUpperCase();',
    '}',
    '',
    'export function mainB(): string {',
    '  const label = "b";',
    '  return runPipeline(`${label}.txt`);',
    '}',
    '',
  ].join('\n'),
};

describe('read_symbol packed slice (depth 2)', () => {
  it('packs callee bodies and call-site context into one call', async () => {
    const { ctx } = await repo(GRAPH_FILES);
    const slice = (await readSymbolTool.run({ symbol: 'runPipeline', depth: 2 }, ctx)).content;
    // Callee bodies, not just signatures — depth 1 never shows these lines.
    expect(slice).toContain('ZETA_BODY');
    expect(slice).toContain('ALPHA_BODY');
    expect(slice).toContain('MID_BODY');
    const d1 = (await readSymbolTool.run({ symbol: 'runPipeline', depth: 1 }, ctx)).content;
    expect(d1).not.toContain('ZETA_BODY');
    // Callees in call order, not alphabetical.
    expect(slice.indexOf('ZETA_BODY')).toBeLessThan(slice.indexOf('ALPHA_BODY'));
    expect(slice.indexOf('ALPHA_BODY')).toBeLessThan(slice.indexOf('MID_BODY'));
    // Call sites with the call line marked and context around it.
    expect(slice).toContain('Call sites (2):');
    expect(slice).toMatch(/>\s+4\s+const out = runPipeline\("a\.txt"\);/);
    expect(slice).toContain('return out.toUpperCase();');
    expect(slice.length).toBeLessThanOrEqual(MAX_CHARS);
  });

  it('costs one call and >=40% fewer chars than depth 1 plus windowed reads', async () => {
    const { ctx } = await repo(GRAPH_FILES);
    const found = await lookupSymbol(ctx, { symbol: 'runPipeline', depth: 1 });
    if (found.kind !== 'found') throw new Error('fixture symbol not found');
    // Today's trajectory: depth 1 for the map, then a windowed read per callee body
    // (the ref gives only the start line) and per call site.
    let calls = 1;
    let chars = (await readSymbolTool.run({ symbol: 'runPipeline', depth: 1 }, ctx)).content.length;
    for (const c of found.callees) {
      const w = await readTool.run({ path: c.file, start: c.line, end: c.line + 39 }, ctx);
      calls++;
      chars += w.content.length;
    }
    for (const c of found.callers) {
      const w = await readTool.run({ path: c.file, start: c.line, end: c.line + 19 }, ctx);
      calls++;
      chars += w.content.length;
    }
    const slice = (await readSymbolTool.run({ symbol: 'runPipeline', depth: 2 }, ctx)).content;
    expect(calls).toBe(6);
    expect(slice.length).toBeLessThanOrEqual(chars * 0.6);
  });

  it('reads a Python slice with callee body and marked call site', async () => {
    const { ctx } = await repo(PY_FILES);
    const out = (await readSymbolTool.run({ symbol: 'order_total', depth: 2 }, ctx)).content;
    expect(out).toContain('Callees (1):');
    expect(out).toContain('return qty * 100');
    expect(out).toContain('Call sites (1):');
    expect(out).toMatch(/>\s+13\s+return order_total\(order\)/);
    expect(out).toContain('def checkout(order):');
  });

  it('says none found for a leaf symbol instead of omitting the sections', async () => {
    const { ctx } = await repo(TS_FILES);
    const out = (
      await readSymbolTool.run({ symbol: 'helper', path: 'src/dup-b.ts', depth: 2 }, ctx)
    ).content;
    expect(out).toContain('return 2;');
    expect(out).toContain('Callees: none found');
    expect(out).toContain('Call sites: none found');
    expect(out).not.toContain('omitted for budget');
  });

  it('packs under the budget, counts omissions, and keeps call order', () => {
    const block = (file: string, start: number, marker: string, n: number): SourceBlock => ({
      file,
      start,
      end: start + n - 1,
      lines: Array.from({ length: n }, (_, i) => `  ${marker} line ${String(i)};`),
    });
    const bodies = Array.from({ length: 10 }, (_, i) =>
      block(`src/c${String(i)}.ts`, 1, `BODY${String(i)}`, 50),
    );
    const found: SymbolFound = {
      kind: 'found',
      engine: 'heuristic',
      def: block('src/main.ts', 1, 'DEF', 80),
      types: [block('src/t.ts', 1, 'TYPE', 20)],
      callers: [],
      callees: [],
      callerTotal: 13,
      calleeTotal: 14,
      calleeBodies: bodies,
      callSites: Array.from({ length: 10 }, (_, i) => ({
        line: 5,
        context: block(`src/s${String(i)}.ts`, 3, `SITE${String(i)}`, 5),
      })),
      callSiteTotal: 13,
      unresolved: [],
      unresolvedTotal: 0,
    };
    const out = renderSlice(found);
    expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(out).toContain('src/main.ts:1-80');
    expect(out).toMatch(/Callees \(14, showing \d+\):/);
    expect(out).toMatch(/Call sites \(13, showing \d+\):/);
    expect(out).toMatch(/omitted for budget: \d+ callee bodies, \d+ call sites/);
    expect(out.indexOf('BODY0')).toBeLessThan(out.indexOf('BODY1'));
    expect(out).toMatch(/>\s+5\s+SITE0 line 2;/);
  });
});

describe('read_symbol slice via the TypeScript language service', () => {
  it('returns callee bodies and call-site context resolved by the service', async () => {
    const { ctx } = await repo(TS_FILES, true);
    const out = (await readSymbolTool.run({ symbol: 'orderTotal', depth: 2 }, ctx)).content;
    expect(out).toContain('Callees (1):');
    expect(out).toContain('return item.qty * 100;');
    expect(out).toContain('Call sites (2):');
    expect(out).toMatch(/>\s+5\s+const t = orderTotal\(order\);/);
    expect(out).toContain('return `paid ${String(t.cents)}`;');
    expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
  }, 30_000);
});

describe('read_symbol batch (symbols)', () => {
  it('reads several definitions in one call under one budget', async () => {
    const { ctx } = await repo(TS_FILES);
    const r = await readSymbolTool.run({ symbols: ['orderTotal', 'lineCents', 'checkout'] }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('=== orderTotal ===');
    expect(r.content).toContain('src/price.ts:7-11');
    expect(r.content).toContain('=== lineCents ===');
    expect(r.content).toContain('return item.qty * 100;');
    expect(r.content).toContain('=== checkout ===');
    expect(r.content.length).toBeLessThanOrEqual(MAX_CHARS);
  });

  it('reports missing and ambiguous names inline without failing the batch', async () => {
    const { ctx } = await repo(TS_FILES);
    const r = await readSymbolTool.run({ symbols: ['orderTotal', 'nope', 'helper'] }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('src/price.ts:7-11');
    expect(r.content).toContain('no definition of nope');
    expect(r.content).toContain('2 definitions named helper');
    const none = await readSymbolTool.run({ symbols: ['nope', 'alsono'] }, ctx);
    expect(none.isError).toBe(true);
  });

  it('rejects symbol+symbols together, neither, and oversized batches', async () => {
    const { ctx } = await repo(TS_FILES);
    expect((await readSymbolTool.run({}, ctx)).content).toMatch(
      /pass symbol \(one name\) or symbols/,
    );
    expect(
      (await readSymbolTool.run({ symbol: 'orderTotal', symbols: ['lineCents'] }, ctx)).content,
    ).toMatch(/not both/);
    const seven = Array.from({ length: 7 }, (_, i) => `s${String(i)}`);
    expect((await readSymbolTool.run({ symbols: seven }, ctx)).content).toMatch(/at most 6/);
  });

  it('packs six large definitions under one budget separate calls would exceed', () => {
    const entries = Array.from({ length: 6 }, (_, i) => {
      const name = `fn${String(i)}`;
      const r: SymbolFound = {
        kind: 'found',
        engine: 'heuristic',
        def: {
          file: `src/f${String(i)}.ts`,
          start: 1,
          end: 300,
          lines: Array.from({ length: 300 }, (_, k) => `  const v${String(k)} = ${String(k)};`),
        },
        types: [],
        callers: [],
        callees: [],
        callerTotal: 0,
        calleeTotal: 0,
        calleeBodies: [],
        callSites: [],
        callSiteTotal: 0,
        unresolved: [],
        unresolvedTotal: 0,
      };
      return { q: { symbol: name, depth: 0 as const }, r };
    });
    const separate = entries.reduce((sum, e) => sum + renderResult(e.q, e.r).length, 0);
    const batch = renderBatch(entries);
    expect(separate).toBeGreaterThan(MAX_CHARS);
    expect(batch.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(batch).toContain('=== fn0 ===');
    expect(batch).toMatch(/omitted for budget|not shown/);
  });
});

describe('symbolShownTargets / symbolRefFiles (prune coverage)', () => {
  const found = (depth: 0 | 1): string =>
    renderFound(
      {
        kind: 'found',
        engine: 'heuristic',
        def: {
          file: 'src/price.ts',
          start: 7,
          end: 11,
          lines: [
            'export function orderTotal(order: Order): Total {',
            '  let cents = 0;',
            '  return { cents };',
            '}',
            '',
          ],
        },
        types: [
          {
            file: 'src/types.ts',
            start: 1,
            end: 3,
            lines: ['export interface Order {', '  id: string;', '}'],
          },
        ],
        callers: [{ file: 'src/checkout.ts', line: 4, text: 'const t = orderTotal(order);' }],
        callees: [{ file: 'src/price.ts', line: 3, text: 'lineCents(item)' }],
        callerTotal: 1,
        calleeTotal: 1,
        calleeBodies: [],
        callSites: [],
        callSiteTotal: 0,
        unresolved: [],
        unresolvedTotal: 0,
      },
      depth,
    );

  it('registers the definition and type blocks with their shown ranges', () => {
    expect(symbolShownTargets(found(0))).toEqual([
      { path: 'src/price.ts', start: 7, end: 11 },
      { path: 'src/types.ts', start: 1, end: 3 },
    ]);
    expect(symbolRefFiles(found(0))).toEqual([]);
  });

  it('registers caller/callee files as refs, not byte coverage', () => {
    expect(symbolRefFiles(found(1)).sort()).toEqual(['src/checkout.ts', 'src/price.ts']);
    expect(symbolShownTargets(found(1))).toEqual(symbolShownTargets(found(0)));
  });

  it('a capped block claims only the rows on display', () => {
    const lines = Array.from({ length: 2_000 }, (_, i) => `  const v${String(i)} = ${String(i)};`);
    const out = renderFound(
      {
        kind: 'found',
        engine: 'heuristic',
        def: { file: 'src/big.ts', start: 1, end: 2_000, lines },
        types: [],
        callers: [],
        callees: [],
        callerTotal: 0,
        calleeTotal: 0,
        calleeBodies: [],
        callSites: [],
        callSiteTotal: 0,
        unresolved: [],
        unresolvedTotal: 0,
      },
      0,
    );
    const [t] = symbolShownTargets(out);
    expect(t?.path).toBe('src/big.ts');
    expect(t?.start).toBe(1);
    expect(t?.end).toBeLessThan(2_000);
    // The claimed end is the last numbered row rendered.
    expect(out).toContain(`${String(t?.end).padStart(5)} `);
    expect(out).toContain(`… lines ${String((t?.end ?? 0) + 1)}-2000 not shown`);
  });

  it('ambiguous and missing results show no byte blocks', () => {
    expect(
      symbolShownTargets(
        '2 definitions named helper; call again with path set to one:\n  src/a.ts:3  function helper() {}',
      ),
    ).toEqual([]);
    expect(symbolShownTargets('no definition of nope.')).toEqual([]);
    expect(symbolRefFiles('no definition of nope.')).toEqual([]);
  });
});
