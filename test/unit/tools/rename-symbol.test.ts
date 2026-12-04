import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { multiEditTool, strReplaceTool } from '../../../src/tools/edit.js';
import { diagnoseInMemory } from '../../../src/tools/post-edit.js';
import { readSymbolTool } from '../../../src/tools/read-symbol.js';
import { renameSymbolTool } from '../../../src/tools/rename-symbol.js';
import { searchTool } from '../../../src/tools/search.js';
import { disposeTsWorkers } from '../../../src/tools/ts-worker.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeTsWorkers);

const TSCONFIG = JSON.stringify({
  compilerOptions: { strict: true, target: 'es2022', module: 'nodenext', noEmit: true },
  include: ['src'],
});

const RENAME_FILES: Record<string, string> = {
  'tsconfig.json': TSCONFIG,
  'src/calc.ts': [
    '// computeTotal sums the items (this comment mentions the name).',
    'export function computeTotal(items: number[]): number {',
    '  return items.reduce((a, b) => a + b, 0);',
    '}',
    '',
    'export function describeTotal(items: number[]): string {',
    '  return `total=${String(computeTotal(items))}`;',
    '}',
    '',
    'export function label(): string {',
    "  return 'computeTotal is the adder';",
    '}',
    '',
    'export function shadowDemo(computeTotal: number): number {',
    '  return computeTotal * 2;',
    '}',
    '',
  ].join('\n'),
  'src/a.ts': [
    "import { computeTotal } from './calc.js';",
    '',
    'export function a(xs: number[]): number {',
    '  return computeTotal(xs) + computeTotal([1]);',
    '}',
    '',
  ].join('\n'),
  'src/b.ts': [
    "import { computeTotal as total } from './calc.js';",
    '',
    'export function b(xs: number[]): number {',
    '  return total(xs);',
    '}',
    '',
  ].join('\n'),
  'src/c.ts': [
    "import * as calc from './calc.js';",
    '',
    'export function c(xs: number[]): number {',
    '  return calc.computeTotal(xs);',
    '}',
    '',
  ].join('\n'),
  'src/d.ts': [
    "import { computeTotal } from './calc.js';",
    '',
    'export const d = (xs: number[]): number => computeTotal(xs);',
    '',
  ].join('\n'),
  'src/e.ts': [
    "import { computeTotal } from './calc.js';",
    '',
    'export interface Runner {',
    '  computeTotal: (xs: number[]) => number;',
    '}',
    '',
    'export function e(r: Runner, xs: number[]): number {',
    '  return r.computeTotal(xs) + computeTotal(xs);',
    '}',
    '',
  ].join('\n'),
  'src/f.ts': [
    'export function f(): number {',
    '  const computeTotal = (xs: number[]): number => xs.length;',
    '  return computeTotal([1, 2, 3]);',
    '}',
    '',
  ].join('\n'),
};

async function repo(files: Record<string, string>, withTypescript = true) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  if (withTypescript) {
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
  }
  return { root, ctx: await toolContext(root) };
}

const read = (root: string, p: string): Promise<string> => readFile(join(root, p), 'utf8');

async function snapshot(root: string, files: Record<string, string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const p of Object.keys(files)) out.set(p, await read(root, p));
  return out;
}

describe('rename_symbol (TypeScript language service)', () => {
  it('renames definition + verified references atomically in 1 call; decoys byte-identical', async () => {
    const { root, ctx } = await repo(RENAME_FILES);
    const calcBefore = await read(root, 'src/calc.ts');
    const fBefore = await read(root, 'src/f.ts');

    const r = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'sumItems', path: 'src/calc.ts' },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain('renamed computeTotal → sumItems');
    expect(r.content).toContain('verified by the TypeScript language service');
    expect(r.content).toContain('definition: src/calc.ts:2 (function)');
    expect(r.content).toContain('src/a.ts: 3');
    expect(r.content).toContain('src/b.ts: 1');
    expect(r.content).toContain('src/c.ts: 1');
    expect(r.content).toContain('no new errors');

    const calc = await read(root, 'src/calc.ts');
    expect(calc).toContain('export function sumItems(items: number[]): number {');
    expect(calc).toContain('String(sumItems(items))');
    // Decoys in the definition file are untouched, byte for byte.
    expect(calc).toContain('// computeTotal sums the items (this comment mentions the name).');
    expect(calc).toContain("return 'computeTotal is the adder';");
    expect(calc).toContain('export function shadowDemo(computeTotal: number): number {');
    expect(calc).toContain('return computeTotal * 2;');

    expect(await read(root, 'src/a.ts')).toContain('return sumItems(xs) + sumItems([1]);');
    const b = await read(root, 'src/b.ts');
    expect(b).toContain("import { sumItems as total } from './calc.js';");
    expect(b).toContain('return total(xs);');
    expect(await read(root, 'src/c.ts')).toContain('return calc.sumItems(xs);');
    expect(await read(root, 'src/d.ts')).toContain('=> sumItems(xs);');
    const e = await read(root, 'src/e.ts');
    expect(e).toContain("import { sumItems } from './calc.js';");
    expect(e).toContain('computeTotal: (xs: number[]) => number;');
    expect(e).toContain('return r.computeTotal(xs) + sumItems(xs);');
    // The unrelated local in f.ts is a different symbol: whole file untouched.
    expect(await read(root, 'src/f.ts')).toBe(fBefore);

    // Skipped occurrences are reported with reasons.
    expect(r.content).toContain('in comment');
    expect(r.content).toContain('in string literal');
    expect(r.content).toContain('property access');
    expect(r.content).toContain('different binding');

    // No broken intermediate: the renamed set introduces zero new diagnostics.
    const calcAfter = await read(root, 'src/calc.ts');
    const netNew = await diagnoseInMemory(
      ctx,
      join(root, 'src/calc.ts'),
      calcBefore,
      calcAfter,
      60_000,
    );
    expect(netNew).toEqual([]);
  }, 60_000);

  it('beats the manual search-and-edit path on calls and result chars', async () => {
    const manual = await repo(RENAME_FILES);
    let calls = 0;
    let chars = 0;
    const track = <T extends { content: string }>(r: T): T => {
      calls += 1;
      chars += r.content.length;
      return r;
    };
    track(await searchTool.run({ pattern: 'computeTotal' }, manual.ctx));
    track(await readSymbolTool.run({ symbol: 'computeTotal', depth: 1 }, manual.ctx));
    track(
      await multiEditTool.run(
        {
          path: 'src/calc.ts',
          edits: [
            { old_str: 'function computeTotal', new_str: 'function sumItems' },
            { old_str: 'computeTotal(items)', new_str: 'sumItems(items)' },
          ],
        },
        manual.ctx,
      ),
    );
    track(
      await multiEditTool.run(
        {
          path: 'src/a.ts',
          edits: [
            { old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
            {
              old_str: 'return computeTotal(xs) + computeTotal([1]);',
              new_str: 'return sumItems(xs) + sumItems([1]);',
            },
          ],
        },
        manual.ctx,
      ),
    );
    track(
      await strReplaceTool.run(
        { path: 'src/b.ts', old_str: 'computeTotal as total', new_str: 'sumItems as total' },
        manual.ctx,
      ),
    );
    track(
      await strReplaceTool.run(
        { path: 'src/c.ts', old_str: 'calc.computeTotal', new_str: 'calc.sumItems' },
        manual.ctx,
      ),
    );
    track(
      await multiEditTool.run(
        {
          path: 'src/d.ts',
          edits: [
            { old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
            { old_str: 'computeTotal(xs)', new_str: 'sumItems(xs)' },
          ],
        },
        manual.ctx,
      ),
    );
    track(
      await multiEditTool.run(
        {
          path: 'src/e.ts',
          edits: [
            { old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
            {
              old_str: 'r.computeTotal(xs) + computeTotal(xs)',
              new_str: 'r.computeTotal(xs) + sumItems(xs)',
            },
          ],
        },
        manual.ctx,
      ),
    );
    expect(calls).toBeGreaterThanOrEqual(8);

    const auto = await repo(RENAME_FILES);
    const r = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'sumItems', path: 'src/calc.ts' },
      auto.ctx,
    );
    expect(r.isError).toBeUndefined();
    // 1 call vs the manual path's 8+, and a smaller result payload.
    expect(r.content.length).toBeLessThan(chars);
    // Both paths land on the same final bytes.
    for (const p of Object.keys(RENAME_FILES)) {
      if (p === 'tsconfig.json') continue;
      expect(await read(auto.root, p)).toBe(await read(manual.root, p));
    }
  }, 60_000);

  it('refuses an ambiguous definition and writes nothing', async () => {
    const { root, ctx } = await repo(RENAME_FILES);
    const before = await snapshot(root, RENAME_FILES);
    const r = await renameSymbolTool.run({ symbol: 'computeTotal', newName: 'sumItems' }, ctx);
    expect(r.isError).toBe(true);
    // The function, the unrelated local const, and the Runner interface property.
    expect(r.content).toContain('3 definitions');
    expect(r.content).toContain('src/calc.ts:2');
    expect(r.content).toContain('src/f.ts:2');
    expect(r.content).toContain('src/e.ts:4');
    for (const [p, text] of before) expect(await read(root, p)).toBe(text);
  }, 60_000);

  it('refuses a colliding new name and writes nothing', async () => {
    const { root, ctx } = await repo(RENAME_FILES);
    const before = await snapshot(root, RENAME_FILES);
    const r = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'describeTotal', path: 'src/calc.ts' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('already bound');
    for (const [p, text] of before) expect(await read(root, p)).toBe(text);
  }, 60_000);

  it('refuses a rename that would break a re-export (set-level validation)', async () => {
    const files = {
      ...RENAME_FILES,
      'src/other.ts': [
        'export function sumItems(xs: number[]): number {',
        '  return xs.length;',
        '}',
        '',
      ].join('\n'),
      'src/g.ts': ["export * from './other.js';", "export * from './calc.js';", ''].join('\n'),
    };
    const { root, ctx } = await repo(files);
    const before = await snapshot(root, files);
    const r = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'sumItems', path: 'src/calc.ts' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('new error');
    expect(r.content).toContain('TS2308');
    for (const [p, text] of before) expect(await read(root, p)).toBe(text);
  }, 60_000);

  it('rolls back every written file when a mid-commit write fails', async () => {
    const { root, ctx } = await repo(RENAME_FILES);
    const before = await snapshot(root, RENAME_FILES);
    await chmod(join(root, 'src/c.ts'), 0o444);
    try {
      const r = await renameSymbolTool.run(
        { symbol: 'computeTotal', newName: 'sumItems', path: 'src/calc.ts' },
        ctx,
      );
      expect(r.isError).toBe(true);
      expect(r.content).toContain('rolled back');
    } finally {
      await chmod(join(root, 'src/c.ts'), 0o644);
    }
    for (const [p, text] of before) expect(await read(root, p)).toBe(text);
  }, 60_000);

  it('keeps shorthand property names via prefix text', async () => {
    const files = {
      'tsconfig.json': TSCONFIG,
      'src/calc.ts': RENAME_FILES['src/calc.ts'] ?? '',
      'src/h.ts': [
        "import { computeTotal } from './calc.js';",
        '',
        'export const bag = { computeTotal };',
        '',
      ].join('\n'),
    };
    const { root, ctx } = await repo(files);
    const r = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'sumItems', path: 'src/calc.ts' },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(await read(root, 'src/h.ts')).toContain(
      'export const bag = { computeTotal: sumItems };',
    );
  }, 60_000);

  it('refuses missing symbols, keywords, and no-op renames', async () => {
    const { ctx } = await repo(RENAME_FILES);
    const missing = await renameSymbolTool.run({ symbol: 'nopeSymbol', newName: 'x' }, ctx);
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("no definition of 'nopeSymbol'");
    const keyword = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'class', path: 'src/calc.ts' },
      ctx,
    );
    expect(keyword.isError).toBe(true);
    expect(keyword.content).toContain('keyword');
    const noop = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'computeTotal' },
      ctx,
    );
    expect(noop.isError).toBe(true);
    expect(noop.content).toContain('already has that name');
  }, 60_000);
});

describe('rename_symbol (heuristic fallback for TypeScript without a compiler)', () => {
  it('renames the same fixture correctly via scope/import analysis', async () => {
    const { root, ctx } = await repo(RENAME_FILES, false);
    const fBefore = await read(root, 'src/f.ts');
    const r = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'sumItems', path: 'src/calc.ts' },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain('verified by scope/import analysis');
    const calc = await read(root, 'src/calc.ts');
    expect(calc).toContain('export function sumItems(items: number[]): number {');
    expect(calc).toContain('String(sumItems(items))');
    expect(calc).toContain('// computeTotal sums the items');
    expect(calc).toContain("return 'computeTotal is the adder';");
    expect(calc).toContain('shadowDemo(computeTotal: number)');
    expect(calc).toContain('return computeTotal * 2;');
    expect(await read(root, 'src/a.ts')).toContain('return sumItems(xs) + sumItems([1]);');
    expect(await read(root, 'src/b.ts')).toContain('import { sumItems as total }');
    expect(await read(root, 'src/c.ts')).toContain('calc.sumItems(xs)');
    const e = await read(root, 'src/e.ts');
    expect(e).toContain('computeTotal: (xs: number[]) => number;');
    expect(e).toContain('r.computeTotal(xs) + sumItems(xs)');
    expect(await read(root, 'src/f.ts')).toBe(fBefore);
    expect(r.content).toContain('shadowed by parameter');
    expect(r.content).toContain('property declaration');
  }, 60_000);

  it('refuses ambiguity and collision heuristically, writing nothing', async () => {
    const { root, ctx } = await repo(RENAME_FILES, false);
    const before = await snapshot(root, RENAME_FILES);
    const amb = await renameSymbolTool.run({ symbol: 'computeTotal', newName: 'sumItems' }, ctx);
    expect(amb.isError).toBe(true);
    expect(amb.content).toContain('2 definitions');
    const col = await renameSymbolTool.run(
      { symbol: 'computeTotal', newName: 'describeTotal', path: 'src/calc.ts' },
      ctx,
    );
    expect(col.isError).toBe(true);
    expect(col.content).toContain('collides');
    for (const [p, text] of before) expect(await read(root, p)).toBe(text);
  }, 60_000);
});
