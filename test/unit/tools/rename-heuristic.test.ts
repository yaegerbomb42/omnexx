import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findOccurrences, maskCode } from '../../../src/tools/rename-mask.js';
import { renameSymbolTool } from '../../../src/tools/rename-symbol.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

async function repo(files: Record<string, string>) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return { root, ctx: await toolContext(root) };
}

const read = (root: string, p: string): Promise<string> => readFile(join(root, p), 'utf8');

describe('maskCode / findOccurrences', () => {
  it('treats template interpolation as code and literal parts as strings', () => {
    const text = 'const s = `sum=${computeTotal(xs)} computeTotal`;\ncomputeTotal(xs);\n';
    const occ = findOccurrences(text, maskCode(text, 'ts'), 'computeTotal');
    expect(occ.map((o) => o.maskedKind)).toEqual([undefined, 'string', undefined]);
  });

  it('masks regex literals but not division', () => {
    const text = 'const re = /computeTotal/;\nconst q = total / computeTotal;\n';
    const occ = findOccurrences(text, maskCode(text, 'ts'), 'computeTotal');
    expect(occ.map((o) => o.maskedKind)).toEqual(['regex', undefined]);
  });

  it('treats f-string interpolation as code', () => {
    const text = 's = f"sum={compute_total(xs)} compute_total"\ncompute_total(xs)\n';
    const occ = findOccurrences(text, maskCode(text, 'py'), 'compute_total');
    expect(occ.map((o) => o.maskedKind)).toEqual([undefined, 'string', undefined]);
  });

  it('handles Rust nested block comments and lifetimes', () => {
    const text =
      "/* outer /* compute_total */ still comment */\nfn f<'a>(x: &'a str) -> usize { compute_total(x) }\n";
    const occ = findOccurrences(text, maskCode(text, 'rs'), 'compute_total');
    expect(occ.map((o) => o.maskedKind)).toEqual(['comment', undefined]);
  });

  it('masks Go raw strings and runes', () => {
    const text = "var s = `computeTotal`\nvar r = 'c'\nvar x = computeTotal\n";
    const occ = findOccurrences(text, maskCode(text, 'go'), 'computeTotal');
    expect(occ.map((o) => o.maskedKind)).toEqual(['string', undefined]);
  });
});

const PY_FILES: Record<string, string> = {
  'price.py': [
    '# compute_total adds the items',
    'def compute_total(items):',
    '    return sum(items)',
    '',
    '',
    'def describe(items):',
    '    label = "compute_total is the adder"',
    '    return f"{label}: {compute_total(items)}"',
    '',
    '',
    'def shadow(compute_total):',
    '    return compute_total * 2',
    '',
  ].join('\n'),
  'main.py': [
    'from price import compute_total',
    '',
    '',
    'def main(xs):',
    '    return compute_total(xs) + compute_total([1])',
    '',
  ].join('\n'),
  'alias.py': [
    'from price import compute_total as ct',
    '',
    '',
    'def run(xs):',
    '    return ct(xs)',
    '',
  ].join('\n'),
  'mod.py': ['import price', '', '', 'def run(xs):', '    return price.compute_total(xs)', ''].join(
    '\n',
  ),
  'other.py': [
    'def run():',
    '    compute_total = lambda xs: len(xs)',
    '    return compute_total([1, 2])',
    '',
    '',
    'def kw():',
    '    return dict(compute_total=3)',
    '',
  ].join('\n'),
};

describe('rename_symbol (Python heuristic)', () => {
  it('renames verified references; decoys byte-identical', async () => {
    const { root, ctx } = await repo(PY_FILES);
    const otherBefore = await read(root, 'other.py');
    const r = await renameSymbolTool.run({ symbol: 'compute_total', newName: 'sum_items' }, ctx);
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain('verified by scope/import analysis');

    const price = await read(root, 'price.py');
    expect(price).toContain('def sum_items(items):');
    expect(price).toContain('{sum_items(items)}');
    expect(price).toContain('# compute_total adds the items');
    expect(price).toContain('"compute_total is the adder"');
    expect(price).toContain('def shadow(compute_total):');
    expect(price).toContain('return compute_total * 2');

    expect(await read(root, 'main.py')).toContain('from price import sum_items');
    expect(await read(root, 'main.py')).toContain('return sum_items(xs) + sum_items([1])');
    const alias = await read(root, 'alias.py');
    expect(alias).toContain('from price import sum_items as ct');
    expect(alias).toContain('return ct(xs)');
    expect(await read(root, 'mod.py')).toContain('return price.sum_items(xs)');
    expect(await read(root, 'other.py')).toBe(otherBefore);

    expect(r.content).toContain('in comment');
    expect(r.content).toContain('in string literal');
    expect(r.content).toContain('shadowed by parameter');
    expect(r.content).toContain('keyword argument');
  });

  it('refuses collisions and ambiguity, writing nothing', async () => {
    const { root, ctx } = await repo(PY_FILES);
    const priceBefore = await read(root, 'price.py');
    const col = await renameSymbolTool.run({ symbol: 'compute_total', newName: 'describe' }, ctx);
    expect(col.isError).toBe(true);
    expect(col.content).toContain('collides');
    expect(await read(root, 'price.py')).toBe(priceBefore);

    const amb = await repo({
      ...PY_FILES,
      'second.py': ['def compute_total(items):', '    return 0', ''].join('\n'),
    });
    const r = await renameSymbolTool.run(
      { symbol: 'compute_total', newName: 'sum_items' },
      amb.ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('2 definitions');
    expect(await read(amb.root, 'price.py')).toBe(priceBefore);
  });
});

const GO_FILES: Record<string, string> = {
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'calc/calc.go': [
    'package calc',
    '',
    '// ComputeTotal sums the items.',
    'func ComputeTotal(items []int) int {',
    '\tsum := 0',
    '\tfor _, v := range items {',
    '\t\tsum += v',
    '\t}',
    '\treturn sum',
    '}',
    '',
    'func Describe(items []int) int {',
    '\treturn ComputeTotal(items) * 2',
    '}',
    '',
    'func Shadow() int {',
    '\tComputeTotal := func() int { return 1 }',
    '\treturn ComputeTotal()',
    '}',
    '',
  ].join('\n'),
  'calc/calc_test.go': [
    'package calc',
    '',
    'import "testing"',
    '',
    'func TestComputeTotal(t *testing.T) {',
    '\tif ComputeTotal([]int{1, 2}) != 3 {',
    '\t\tt.Fail()',
    '\t}',
    '}',
    '',
  ].join('\n'),
  'main.go': [
    'package main',
    '',
    'import "example.com/shop/calc"',
    '',
    'func main() {',
    '\tprintln(calc.ComputeTotal([]int{1}))',
    '}',
    '',
  ].join('\n'),
};

describe('rename_symbol (Go heuristic)', () => {
  it('renames across the package and importers; shadows untouched', async () => {
    const { root, ctx } = await repo(GO_FILES);
    const r = await renameSymbolTool.run({ symbol: 'ComputeTotal', newName: 'SumItems' }, ctx);
    expect(r.isError).toBeUndefined();
    const calc = await read(root, 'calc/calc.go');
    expect(calc).toContain('func SumItems(items []int) int {');
    expect(calc).toContain('return SumItems(items) * 2');
    expect(calc).toContain('// ComputeTotal sums the items.');
    expect(calc).toContain('ComputeTotal := func() int { return 1 }');
    expect(calc).toContain('return ComputeTotal()');
    expect(await read(root, 'calc/calc_test.go')).toContain('if SumItems([]int{1, 2}) != 3 {');
    expect(await read(root, 'main.go')).toContain('calc.SumItems([]int{1})');
    expect(r.content).toContain('in comment');
  });

  it('refuses an exportedness flip while other packages reference it', async () => {
    const { root, ctx } = await repo(GO_FILES);
    const before = await read(root, 'calc/calc.go');
    const r = await renameSymbolTool.run({ symbol: 'ComputeTotal', newName: 'sumItems' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('exportedness');
    expect(await read(root, 'calc/calc.go')).toBe(before);
  });
});

const RS_FILES: Record<string, string> = {
  'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n',
  'src/lib.rs': ['pub mod calc;', '', 'pub use calc::compute_total;', ''].join('\n'),
  'src/calc.rs': [
    '// compute_total sums the items',
    'pub fn compute_total(items: &[i64]) -> i64 {',
    '    items.iter().sum()',
    '}',
    '',
    'pub fn describe(items: &[i64]) -> i64 {',
    '    let label = "compute_total is the adder";',
    '    let _ = label;',
    '    compute_total(items) * 2',
    '}',
    '',
    'pub fn shadow() -> i64 {',
    '    let compute_total = |xs: &[i64]| xs.len() as i64;',
    '    compute_total(&[1, 2])',
    '}',
    '',
  ].join('\n'),
  'src/main.rs': [
    'use shop::calc::compute_total;',
    '',
    'fn main() {',
    '    println!("{}", compute_total(&[1]));',
    '    println!("{}", shop::calc::compute_total(&[2]));',
    '}',
    '',
  ].join('\n'),
};

describe('rename_symbol (Rust heuristic)', () => {
  it('renames via use paths and qualified paths; shadows untouched', async () => {
    const { root, ctx } = await repo(RS_FILES);
    const r = await renameSymbolTool.run({ symbol: 'compute_total', newName: 'sum_items' }, ctx);
    expect(r.isError).toBeUndefined();
    const calc = await read(root, 'src/calc.rs');
    expect(calc).toContain('pub fn sum_items(items: &[i64]) -> i64 {');
    expect(calc).toContain('sum_items(items) * 2');
    expect(calc).toContain('// compute_total sums the items');
    expect(calc).toContain('"compute_total is the adder"');
    expect(calc).toContain('let compute_total = |xs: &[i64]|');
    expect(calc).toContain('compute_total(&[1, 2])');
    expect(await read(root, 'src/lib.rs')).toContain('pub use calc::sum_items;');
    const main = await read(root, 'src/main.rs');
    expect(main).toContain('use shop::calc::sum_items;');
    expect(main).toContain('sum_items(&[1])');
    expect(main).toContain('shop::calc::sum_items(&[2])');
  });
});
