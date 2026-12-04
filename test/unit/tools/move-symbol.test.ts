import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { estimateTokens } from '../../../src/core/tokens.js';
import { strReplaceTool } from '../../../src/tools/edit.js';
import { commitFiles, moveSymbolTool } from '../../../src/tools/move-symbol.js';
import { maskPython } from '../../../src/tools/move-py.js';
import { diagnoseInMemory } from '../../../src/tools/post-edit.js';
import { readTool } from '../../../src/tools/read.js';
import { searchTool } from '../../../src/tools/search.js';
import { disposeTsWorkers } from '../../../src/tools/ts-worker.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeTsWorkers);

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

const read = (root: string, p: string): Promise<string> => readFile(join(root, p), 'utf8');

const TS_FILES: Record<string, string> = {
  'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, target: 'es2022', module: 'nodenext', noEmit: true },
    include: ['src'],
  }),
  'src/types.ts': ['export interface Order {', '  items: number[];', '}', ''].join('\n'),
  'src/util.ts': [
    "import type { Order } from './types.js';",
    '',
    'export function clamp(n: number): number {',
    '  return Math.max(0, n);',
    '}',
    '',
    '/** Total of an order, clamped at zero. */',
    'export function computeTotal(order: Order): number {',
    '  return clamp(order.items.reduce((a, b) => a + b, 0));',
    '}',
    '',
    'export function label(): string {',
    "  return 'total';",
    '}',
    '',
  ].join('\n'),
  'src/report.ts': ['export function heading(): string {', "  return 'report';", '}', ''].join(
    '\n',
  ),
  'src/a.ts': [
    "import { computeTotal } from './util.js';",
    "import type { Order } from './types.js';",
    '',
    'export function a(order: Order): number {',
    '  return computeTotal(order);',
    '}',
    '',
  ].join('\n'),
  'src/b.ts': [
    "import { clamp, computeTotal } from './util.js';",
    "import type { Order } from './types.js';",
    '',
    'export function b(order: Order): number {',
    '  return clamp(computeTotal(order));',
    '}',
    '',
  ].join('\n'),
  'src/c.ts': [
    "import { computeTotal as total } from './util.js';",
    "import type { Order } from './types.js';",
    '',
    'export function c(order: Order): number {',
    '  return total(order);',
    '}',
    '',
  ].join('\n'),
  'src/d.ts': [
    "import { computeTotal } from './util.js';",
    '',
    'export const d = computeTotal;',
    '',
  ].join('\n'),
  'src/index.ts': [
    "export { computeTotal } from './util.js';",
    "export { label } from './util.js';",
    '',
  ].join('\n'),
  'src/decoy.ts': [
    'export function decoy(): string {',
    "  return 'computeTotal is just a string here';",
    '}',
    '',
    'function computeTotal(): number {',
    '  return -1;',
    '}',
    '',
    'export function useLocal(): number {',
    '  return computeTotal();',
    '}',
    '',
  ].join('\n'),
};

describe('move_symbol (TypeScript)', () => {
  it('moves a function with its dependencies and rewrites every importer in one call', async () => {
    const { root, ctx } = await repo(TS_FILES, true);
    const r = await moveSymbolTool.run(
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('moved function computeTotal: src/util.ts → src/report.ts');
    expect(r.content).toContain('type-checked as a set: 0 new diagnostics');

    const util = await read(root, 'src/util.ts');
    expect(util).not.toContain('computeTotal');
    expect(util).not.toContain("from './types.js'"); // unused type import pruned
    expect(util).toContain('export function clamp');
    expect(util).toContain('export function label');

    const report = await read(root, 'src/report.ts');
    expect(report).toContain("import { clamp } from './util.js';");
    expect(report).toContain("import type { Order } from './types.js';");
    expect(report).toContain('/** Total of an order, clamped at zero. */');
    expect(report).toContain('export function computeTotal(order: Order): number {');
    expect(report).toContain('export function heading');

    expect(await read(root, 'src/a.ts')).toContain("import { computeTotal } from './report.js';");
    const b = await read(root, 'src/b.ts');
    expect(b).toContain("import { clamp } from './util.js';");
    expect(b).toContain("import { computeTotal } from './report.js';");
    expect(await read(root, 'src/c.ts')).toContain(
      "import { computeTotal as total } from './report.js';",
    );
    expect(await read(root, 'src/d.ts')).toContain("import { computeTotal } from './report.js';");
    const index = await read(root, 'src/index.ts');
    expect(index).toContain("export { computeTotal } from './report.js';");
    expect(index).toContain("export { label } from './util.js';");
    // The decoy (string + shadowed local) is untouched.
    expect(await read(root, 'src/decoy.ts')).toBe(TS_FILES['src/decoy.ts']);

    // The whole set type-checks: no net-new diagnostics on any changed file.
    for (const p of [
      'src/util.ts',
      'src/report.ts',
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
      'src/index.ts',
    ]) {
      const diags = await diagnoseInMemory(
        ctx,
        join(root, p),
        TS_FILES[p] ?? '',
        await read(root, p),
        60_000,
      );
      expect(diags, p).toEqual([]);
    }
  }, 60_000);

  it('one call vs the manual sequence: fewer calls, fewer chars, no broken intermediate', async () => {
    const { root, ctx } = await repo(TS_FILES, true);
    const move = await moveSymbolTool.run(
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      ctx,
    );
    expect(move.isError).toBeFalsy();

    // The manual path on a fresh copy: find usages, read both files, cut, paste with
    // imports, then fix each importer and the barrel.
    const manual = await repo(TS_FILES, true);
    const steps: string[] = [];
    const push = async (p: Promise<{ content: string; isError?: boolean }>): Promise<void> => {
      const r = await p;
      expect(r.isError).toBeFalsy();
      steps.push(r.content);
    };
    await push(searchTool.run({ pattern: 'computeTotal' }, manual.ctx));
    await push(readTool.run({ path: 'src/util.ts' }, manual.ctx));
    await push(readTool.run({ path: 'src/report.ts' }, manual.ctx));
    const utilBefore = TS_FILES['src/util.ts'] ?? '';
    const cut = await strReplaceTool.run(
      {
        path: 'src/util.ts',
        old_str:
          '/** Total of an order, clamped at zero. */\nexport function computeTotal(order: Order): number {\n  return clamp(order.items.reduce((a, b) => a + b, 0));\n}\n\n',
        new_str: '',
      },
      manual.ctx,
    );
    expect(cut.isError).toBeFalsy();
    steps.push(cut.content);
    // The intermediate state is broken: importers still point at a missing export.
    const broken = await diagnoseInMemory(
      manual.ctx,
      join(manual.root, 'src/util.ts'),
      utilBefore,
      await read(manual.root, 'src/util.ts'),
      60_000,
    );
    expect(broken.length).toBeGreaterThan(0);
    await push(
      strReplaceTool.run(
        {
          path: 'src/report.ts',
          old_str: 'export function heading',
          new_str:
            "import { clamp } from './util.js';\nimport type { Order } from './types.js';\n\nexport function computeTotal(order: Order): number {\n  return clamp(order.items.reduce((a, b) => a + b, 0));\n}\n\nexport function heading",
        },
        manual.ctx,
      ),
    );
    for (const f of ['src/a.ts', 'src/d.ts'])
      await push(
        strReplaceTool.run(
          { path: f, old_str: "from './util.js'", new_str: "from './report.js'" },
          manual.ctx,
        ),
      );
    await push(
      strReplaceTool.run(
        {
          path: 'src/b.ts',
          old_str: "import { clamp, computeTotal } from './util.js';",
          new_str:
            "import { clamp } from './util.js';\nimport { computeTotal } from './report.js';",
        },
        manual.ctx,
      ),
    );
    await push(
      strReplaceTool.run(
        { path: 'src/c.ts', old_str: "from './util.js'", new_str: "from './report.js'" },
        manual.ctx,
      ),
    );
    await push(
      strReplaceTool.run(
        {
          path: 'src/index.ts',
          old_str: "export { computeTotal } from './util.js';",
          new_str: "export { computeTotal } from './report.js';",
        },
        manual.ctx,
      ),
    );
    // Measured: 1 call vs 10; the move result is a fraction of the manual payload.
    expect(steps.length).toBeGreaterThanOrEqual(6);
    expect(move.content.length).toBeLessThan(steps.join('\n').length);
    expect(estimateTokens(move.content) * 2).toBeLessThan(estimateTokens(steps.join('\n')));
    // Both paths land on equivalent trees (modulo the pruned type import in util).
    expect(await read(manual.root, 'src/report.ts')).toContain('export function computeTotal');
    expect(await read(root, 'src/report.ts')).toContain('export function computeTotal');
  }, 120_000);

  it('keeps a re-export shim when asked, leaving importers untouched', async () => {
    const { root, ctx } = await repo(TS_FILES, true);
    const r = await moveSymbolTool.run(
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts', shim: true },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(await read(root, 'src/util.ts')).toContain(
      "export { computeTotal } from './report.js';",
    );
    expect(await read(root, 'src/a.ts')).toBe(TS_FILES['src/a.ts']);
    expect(await read(root, 'src/index.ts')).toBe(TS_FILES['src/index.ts']);
    expect(await read(root, 'src/report.ts')).toContain('export function computeTotal');
  }, 60_000);

  it('imports the symbol back into the source when the source still uses it', async () => {
    const files = {
      ...TS_FILES,
      'src/util.ts': [
        "import type { Order } from './types.js';",
        '',
        'export function computeTotal(order: Order): number {',
        '  return order.items.reduce((a, b) => a + b, 0);',
        '}',
        '',
        'export function summary(order: Order): string {',
        '  return `total ${String(computeTotal(order))}`;',
        '}',
        '',
      ].join('\n'),
    };
    const { root, ctx } = await repo(files, true);
    const r = await moveSymbolTool.run(
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const util = await read(root, 'src/util.ts');
    expect(util).toContain("import { computeTotal } from './report.js';");
    expect(util).toContain('export function summary');
    expect(util).not.toContain('export function computeTotal');
  }, 60_000);

  it('creates the target file when it does not exist', async () => {
    const { root, ctx } = await repo(TS_FILES, true);
    const r = await moveSymbolTool.run(
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/totals.ts' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const created = await read(root, 'src/totals.ts');
    expect(created).toContain("import { clamp } from './util.js';");
    expect(created).toContain('export function computeTotal');
    expect(await read(root, 'src/a.ts')).toContain("from './totals.js'");
  }, 60_000);

  it('preserves a star re-export surface with an explicit re-export', async () => {
    const files = { ...TS_FILES, 'src/index.ts': "export * from './util.js';\n" };
    const { root, ctx } = await repo(files, true);
    const r = await moveSymbolTool.run(
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const index = await read(root, 'src/index.ts');
    expect(index).toContain("export * from './util.js';");
    expect(index).toContain("export { computeTotal } from './report.js';");
  }, 60_000);

  it('moves overloads together and rewrites default imports', async () => {
    const files = {
      'tsconfig.json': TS_FILES['tsconfig.json'] ?? '',
      'src/util.ts': [
        'export function pick(n: number): number;',
        'export function pick(s: string): string;',
        'export function pick(v: number | string): number | string {',
        '  return v;',
        '}',
        '',
        'export default function main(): number {',
        '  return 1;',
        '}',
        '',
      ].join('\n'),
      'src/report.ts': 'export const x = 1;\n',
      'src/a.ts': [
        "import main, { pick } from './util.js';",
        '',
        'export const y = pick(main());',
        '',
      ].join('\n'),
    };
    const { root, ctx } = await repo(files, true);
    const r1 = await moveSymbolTool.run(
      { symbol: 'pick', from: 'src/util.ts', to: 'src/report.ts' },
      ctx,
    );
    expect(r1.isError).toBeFalsy();
    const report = await read(root, 'src/report.ts');
    expect(report).toContain('export function pick(n: number): number;');
    expect(report).toContain('export function pick(v: number | string): number | string {');
    const r2 = await moveSymbolTool.run(
      { symbol: 'main', from: 'src/util.ts', to: 'src/report.ts' },
      ctx,
    );
    expect(r2.isError).toBeFalsy();
    const a = await read(root, 'src/a.ts');
    expect(a).toContain("import main, { pick } from './report.js';");
    expect(await read(root, 'src/util.ts')).not.toContain('pick');
  }, 60_000);
});

describe('move_symbol refusals write nothing', () => {
  async function expectRefusal(
    files: Record<string, string>,
    input: { symbol: string; from: string; to: string; shim?: boolean },
    pattern: RegExp,
  ): Promise<void> {
    const { root, ctx } = await repo(files, true);
    const r = await moveSymbolTool.run(input, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(pattern);
    for (const [p, text] of Object.entries(files)) expect(await read(root, p), p).toBe(text);
  }

  it('missing, ambiguous and nested symbols', async () => {
    await expectRefusal(
      TS_FILES,
      { symbol: 'nope', from: 'src/util.ts', to: 'src/report.ts' },
      /no top-level definition of nope/,
    );
    await expectRefusal(
      {
        ...TS_FILES,
        'src/util.ts':
          'export function f(): number {\n  return 1;\n}\n\nexport function f(): number {\n  return 2;\n}\n',
      },
      { symbol: 'f', from: 'src/util.ts', to: 'src/report.ts' },
      /defined 2 times/,
    );
    await expectRefusal(
      {
        ...TS_FILES,
        'src/util.ts': 'export class Box {\n  computeTotal(): number {\n    return 1;\n  }\n}\n',
      },
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      /nested/,
    );
  }, 60_000);

  it('cycle, unexported dependency, namespace access, target collision', async () => {
    await expectRefusal(
      {
        ...TS_FILES,
        'src/util.ts': [
          'export function format(n: number): string {',
          '  return String(n);',
          '}',
          '',
          'export function computeTotal(n: number): string {',
          '  return format(n);',
          '}',
          '',
          'export function summary(n: number): string {',
          '  return computeTotal(n);',
          '}',
          '',
        ].join('\n'),
      },
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      /import cycle/,
    );
    await expectRefusal(
      {
        ...TS_FILES,
        'src/util.ts': [
          'function secret(n: number): number {',
          '  return n * 2;',
          '}',
          '',
          'export function computeTotal(n: number): number {',
          '  return secret(n);',
          '}',
          '',
        ].join('\n'),
      },
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      /depends on secret, which src\/util\.ts does not export/,
    );
    await expectRefusal(
      {
        ...TS_FILES,
        'src/a.ts': [
          "import * as util from './util.js';",
          "import type { Order } from './types.js';",
          '',
          'export function a(order: Order): number {',
          '  return util.computeTotal(order);',
          '}',
          '',
        ].join('\n'),
      },
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      /namespace import/,
    );
    await expectRefusal(
      {
        ...TS_FILES,
        'src/report.ts': 'export function computeTotal(): number {\n  return 0;\n}\n',
      },
      { symbol: 'computeTotal', from: 'src/util.ts', to: 'src/report.ts' },
      /already declares computeTotal/,
    );
  }, 60_000);
});

describe('commitFiles rollback', () => {
  it('restores written files and removes created ones when a write fails', async () => {
    const { root } = await repo({ 'a.txt': 'old-a', 'b.txt': 'old-b' });
    const files = [
      { path: 'a.txt', abs: join(root, 'a.txt'), before: 'old-a', after: 'new-a', notes: [] },
      {
        path: 'c.txt',
        abs: join(root, 'c.txt'),
        before: '',
        after: 'new-c',
        created: true,
        notes: [],
      },
      { path: 'b.txt', abs: join(root, 'b.txt'), before: 'old-b', after: 'new-b', notes: [] },
    ];
    const write = async (abs: string, text: string): Promise<void> => {
      if (abs.endsWith('b.txt') && text === 'new-b') throw new Error('disk full');
      await writeFile(abs, text);
    };
    const r = await commitFiles(files, write);
    expect(r.ok).toBe(false);
    expect(r.rollbackFailures).toEqual([]);
    expect(await read(root, 'a.txt')).toBe('old-a');
    expect(await read(root, 'b.txt')).toBe('old-b');
    await expect(read(root, 'c.txt')).rejects.toThrow();
  });
});

const PY_FILES: Record<string, string> = {
  'app/__init__.py': '',
  'app/types.py': [
    'class Order:',
    '    def __init__(self, items):',
    '        self.items = items',
    '',
  ].join('\n'),
  'app/util.py': [
    'from app.types import Order',
    '',
    '__all__ = ["clamp", "compute_total"]',
    '',
    '',
    'def clamp(n):',
    '    return max(0, n)',
    '',
    '',
    'def compute_total(order: Order):',
    '    return clamp(sum(order.items))',
    '',
  ].join('\n'),
  'app/report.py': ['def heading():', "    return 'report'", ''].join('\n'),
  'app/a.py': [
    'from app.util import compute_total',
    '',
    '',
    'def a(order):',
    '    return compute_total(order)',
    '',
  ].join('\n'),
  'app/b.py': [
    'from .util import clamp, compute_total',
    '',
    '',
    'def b(order):',
    '    return clamp(compute_total(order))',
    '',
  ].join('\n'),
  'app/c.py': [
    'from app.util import compute_total as ct',
    '',
    '',
    'def c(order):',
    '    return ct(order)',
    '',
  ].join('\n'),
};

describe('move_symbol (Python)', () => {
  it('moves a function, rewrites absolute and relative imports, prunes __all__', async () => {
    const { root, ctx } = await repo(PY_FILES);
    const r = await moveSymbolTool.run(
      { symbol: 'compute_total', from: 'app/util.py', to: 'app/report.py' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('moved function compute_total: app/util.py → app/report.py');

    const util = await read(root, 'app/util.py');
    expect(util).not.toContain('compute_total');
    expect(util).toContain('__all__ = ["clamp"]');
    expect(util).not.toContain('from app.types import Order');
    expect(util).toContain('def clamp');

    const report = await read(root, 'app/report.py');
    expect(report).toContain('from app.types import Order');
    expect(report).toContain('from app.util import clamp');
    expect(report).toContain('def compute_total(order: Order):');
    expect(report).toContain('def heading');

    expect(await read(root, 'app/a.py')).toContain('from app.report import compute_total');
    const b = await read(root, 'app/b.py');
    expect(b).toContain('from .util import clamp');
    expect(b).toContain('from .report import compute_total');
    expect(await read(root, 'app/c.py')).toContain('from app.report import compute_total as ct');
  }, 60_000);

  it('refuses module-attribute access and star imports, writing nothing', async () => {
    const files = {
      ...PY_FILES,
      'app/a.py': [
        'import app.util',
        '',
        '',
        'def a(order):',
        '    return app.util.compute_total(order)',
        '',
      ].join('\n'),
    };
    const { root, ctx } = await repo(files);
    const r = await moveSymbolTool.run(
      { symbol: 'compute_total', from: 'app/util.py', to: 'app/report.py' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/accesses app\.util\.compute_total/);
    for (const [p, text] of Object.entries(files)) expect(await read(root, p), p).toBe(text);

    const star = { ...PY_FILES, 'app/a.py': 'from app.util import *\n' };
    const s2 = await repo(star);
    const r2 = await moveSymbolTool.run(
      { symbol: 'compute_total', from: 'app/util.py', to: 'app/report.py' },
      s2.ctx,
    );
    expect(r2.isError).toBe(true);
    expect(r2.content).toMatch(/star-imports/);
    expect(await read(s2.root, 'app/util.py')).toBe(PY_FILES['app/util.py']);
  }, 60_000);

  it('maskPython blanks strings and comments but keeps f-string code', () => {
    const masked = maskPython('x = "compute_total"  # compute_total\ny = f"{compute_total(x)}"\n');
    expect(masked).not.toContain('"compute_total"');
    expect(masked).toContain('{compute_total(x)}');
    expect(masked.split('\n')[0]).not.toContain('compute_total');
  });
});
