import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractSymbols, renderOutline } from '../../../src/tools/outline.js';
import { searchTool } from '../../../src/tools/search.js';
import {
  enclosingSymbol,
  formatHits,
  MAX_TAG_CHARS,
  matchLinesByFile,
  type EnclosingSymbol,
} from '../../../src/tools/search-format.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

const sym = (line: number, endLine: number, kind: string, name: string): EnclosingSymbol => ({
  line,
  endLine,
  kind,
  name,
});

describe('enclosingSymbol', () => {
  it('picks the innermost spanning symbol: method inside class', () => {
    const symbols = [sym(1, 20, 'class', 'Runner'), sym(5, 9, 'method', 'run')];
    expect(enclosingSymbol(symbols, 7)?.name).toBe('run');
    expect(enclosingSymbol(symbols, 15)?.name).toBe('Runner');
  });

  it('tags a hit on the declaration line with that symbol and its range', () => {
    const symbols = [sym(5, 40, 'function', 'foo')];
    expect(enclosingSymbol(symbols, 5)).toEqual(symbols[0]);
    expect(enclosingSymbol(symbols, 40)).toEqual(symbols[0]);
  });

  it('returns undefined outside every span', () => {
    const symbols = [sym(5, 40, 'function', 'foo')];
    expect(enclosingSymbol(symbols, 4)).toBeUndefined();
    expect(enclosingSymbol(symbols, 41)).toBeUndefined();
    expect(enclosingSymbol([], 10)).toBeUndefined();
  });

  it('ignores single-line symbols: their tag would repeat the match text', () => {
    const symbols: EnclosingSymbol[] = [
      { line: 1, kind: 'const', name: 'PI' },
      sym(3, 6, 'class', 'A'),
      { line: 4, kind: 'method', name: 'm' },
    ];
    expect(enclosingSymbol(symbols, 1)).toBeUndefined();
    // A one-line method falls back to its spanning class.
    expect(enclosingSymbol(symbols, 4)?.name).toBe('A');
  });

  it('resolves nested Python defs through extractSymbols', () => {
    const code = [
      'class Worker:',
      '    def run(self):',
      '        return target()',
      '',
      'def helper():',
      '    return target()',
    ].join('\n');
    const symbols = extractSymbols(code);
    expect(enclosingSymbol(symbols, 3)).toMatchObject({ kind: 'def', name: 'run' });
    expect(enclosingSymbol(symbols, 6)).toMatchObject({ kind: 'def', name: 'helper' });
    expect(enclosingSymbol(symbols, 1)).toMatchObject({ kind: 'class', name: 'Worker' });
  });
});

describe('formatHits with symbol tags', () => {
  const lines = [
    'src/a.ts-9-  before',
    'src/a.ts:10:  hit one',
    'src/a.ts-11-  after',
    'src/a.ts:20:  hit two',
    'src/a.ts:50:  hit three',
  ];
  const symbols = new Map<string, EnclosingSymbol[]>([
    ['src/a.ts', [sym(5, 40, 'function', 'foo'), sym(45, 60, 'function', 'bar')]],
  ]);

  it('emits one header per match group, with range and match count', () => {
    const out = formatHits(lines, symbols);
    expect(out).toBe(
      [
        'src/a.ts',
        '  in function foo (lines 5-40) · 2 matches',
        '   9-  before',
        '  10:  hit one',
        '  11-  after',
        '  20:  hit two',
        '  in function bar (lines 45-60)',
        '  50:  hit three',
      ].join('\n'),
    );
  });

  it('renders leading context under its match header, not the previous group', () => {
    const out = formatHits(
      ['src/a.ts:10:  in foo', 'src/a.ts-48-  lead', 'src/a.ts:50:  in bar'],
      symbols,
    );
    const rows = out.split('\n');
    expect(rows.indexOf('  in function bar (lines 45-60)')).toBeLessThan(
      rows.indexOf('  48-  lead'),
    );
  });

  it('re-emits the header after a top-level match interrupts a group', () => {
    const out = formatHits(
      ['src/a.ts:10:  a', 'src/a.ts:42:  top', 'src/a.ts:20:  b'],
      new Map([['src/a.ts', [sym(5, 40, 'function', 'foo')]]]),
    );
    expect(out.match(/in function foo/g)).toHaveLength(2);
    expect(out).toContain('  42:  top');
  });

  it('is byte-identical to the plain rendering without symbols, or when none enclose', () => {
    expect(formatHits(lines, undefined)).toBe(formatHits(lines));
    expect(formatHits(lines, new Map())).toBe(formatHits(lines));
    expect(formatHits(lines, new Map([['src/a.ts', [sym(100, 120, 'function', 'far')]]]))).toBe(
      formatHits(lines),
    );
  });

  it('caps tag chars and counts the omitted groups', () => {
    const many: string[] = [];
    const syms: EnclosingSymbol[] = [];
    for (let i = 0; i < 40; i++) {
      many.push(`src/a.ts:${String(10 + i * 10)}:  hit ${String(i)}`);
      syms.push(sym(5 + i * 10, 15 + i * 10, 'function', `fn${String(i)}`));
    }
    const out = formatHits(many, new Map([['src/a.ts', syms]]));
    const plain = formatHits(many);
    expect(out).toMatch(/\(symbol tags omitted for \d+ more match groups\)/);
    expect(out.length - plain.length).toBeLessThanOrEqual(MAX_TAG_CHARS + 60);
    expect(out).toContain('in function fn0');
  });
});

describe('formatHits overview with symbol tags', () => {
  function rgLines(file: string, n: number, start = 10): string[] {
    return Array.from({ length: n }, (_, i) => `${file}:${String(start + i * 10)}:  match`);
  }

  it('summarizes a file whose matches all sit in one symbol, with its range', () => {
    const lines = [...rgLines('src/a.ts', 30), ...rgLines('src/b.ts', 15)];
    const out = formatHits(
      lines,
      new Map([['src/a.ts', [sym(5, 400, 'function', 'foo')]]]),
    );
    expect(out).toContain('src/a.ts (30)  10:  match  [in function foo (lines 5-400)]');
    expect(out).toContain('src/b.ts (15)  10:  match');
    expect(out).not.toContain('src/b.ts (15)  10:  match  [');
  });

  it('gives per-symbol match counts when matches span symbols, top-level included', () => {
    const lines = [
      ...rgLines('src/a.ts', 2, 10),
      ...rgLines('src/a.ts', 1, 50),
      ...rgLines('src/a.ts', 1, 90),
      ...rgLines('src/b.ts', 40),
    ];
    const out = formatHits(
      lines,
      new Map([
        ['src/a.ts', [sym(5, 40, 'function', 'foo'), sym(45, 60, 'function', 'bar')]],
      ]),
    );
    expect(out).toContain('[function foo×2, function bar×1, top-level×1]');
  });

  it('collapses symbols beyond the third into a count', () => {
    const lines = [
      ...rgLines('src/a.ts', 1, 10),
      ...rgLines('src/a.ts', 1, 30),
      ...rgLines('src/a.ts', 1, 50),
      ...rgLines('src/a.ts', 1, 70),
      ...rgLines('src/b.ts', 40),
    ];
    const out = formatHits(
      lines,
      new Map([
        [
          'src/a.ts',
          [
            sym(5, 20, 'function', 'a'),
            sym(25, 40, 'function', 'b'),
            sym(45, 60, 'function', 'c'),
            sym(65, 80, 'function', 'd'),
          ],
        ],
      ]),
    );
    expect(out).toContain('[function a×1, function b×1, function c×1, +1 more]');
  });
});

describe('matchLinesByFile', () => {
  it('collects match lines per file, ignoring context', () => {
    expect(matchLinesByFile(['src/a.ts-1-x', 'src/a.ts:2:y', 'src/b.ts:5:z'])).toEqual(
      new Map([
        ['src/a.ts', [2]],
        ['src/b.ts', [5]],
      ]),
    );
  });
});

describe('search tool symbol tags', () => {
  async function usageRepo(): Promise<{ root: string; files: Map<string, string> }> {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    const files = new Map<string, string>();
    files.set('src/lib.ts', 'export function targetFn(x: number) {\n  return x * 2;\n}\n');
    for (let i = 0; i < 8; i++) {
      files.set(
        `src/use${String(i)}.ts`,
        `import { targetFn } from './lib.js';\n\nexport function caller${String(i)}(n: number) {\n  return targetFn(n) + ${String(i)};\n}\n`,
      );
    }
    for (const [rel, text] of files) await writeFile(join(root, rel), text);
    return { root, files };
  }

  it('answers "where is it used, in what functions" with zero follow-up calls', async () => {
    const { root, files } = await usageRepo();
    const ctx = await toolContext(root);
    const r = await searchTool.run({ pattern: 'targetFn' }, ctx);
    expect(r.isError).toBeFalsy();
    // Every enclosing function is named in the one result: no outline/read follow-ups needed.
    for (let i = 0; i < 8; i++)
      expect(r.content).toContain(`in function caller${String(i)} (lines 3-5)`);
    expect(r.content).toContain('in function targetFn (lines 1-3)');
    // The unenriched rendering names none of them: each file would cost an outline call.
    const plain = formatHits(
      [...files].flatMap(([rel, text]) =>
        text
          .split('\n')
          .flatMap((l, i) => (l.includes('targetFn') ? [`${rel}:${String(i + 1)}:${l}`] : [])),
      ),
    );
    for (let i = 0; i < 8; i++) expect(plain).not.toContain(`caller${String(i)}`);
    // Quantitative: the tag delta costs less than the 9 outline payloads it replaces.
    const outlinePayload = [...files.values()].reduce(
      (n, text) => n + renderOutline(extractSymbols(text), text.split('\n').length).length,
      0,
    );
    const delta = r.content.length - plain.length;
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThan(outlinePayload);
    expect(delta).toBeLessThanOrEqual(MAX_TAG_CHARS + 60);
  });

  it('tags matches when the search path is a single file', async () => {
    const { root } = await usageRepo();
    const ctx = await toolContext(root);
    const r = await searchTool.run({ pattern: 'targetFn', path: 'src/use3.ts' }, ctx);
    expect(r.content).toContain('in function caller3 (lines 3-5)');
  });

  it('does not tag non-source files or files over the size bound', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'notes.md'), 'function targetFn() {\n  targetFn\n}\n');
    const big = `export function big() {\n  return targetFn();\n}\n${'// pad\n'.repeat(150_000)}`;
    await writeFile(join(root, 'src/big.ts'), big);
    await writeFile(
      join(root, 'src/small.ts'),
      'export function small() {\n  return targetFn();\n}\n',
    );
    const ctx = await toolContext(root);
    const r = await searchTool.run({ pattern: 'targetFn' }, ctx);
    expect(r.content).toContain('in function small (lines 1-3)');
    expect(r.content).not.toContain('in function big');
    expect(r.content).toContain('notes.md');
    expect(r.content).not.toMatch(/notes\.md\n\s+in function/);
  });

  it('enriches at most 25 files, most-matched first', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    for (let i = 0; i < 26; i++) {
      const body =
        i === 25 ? '  const a = needle;\n  return needle + a;\n' : '  return needle;\n';
      await writeFile(
        join(root, `src/f${String(i)}.ts`),
        `export function fn${String(i)}() {\n${body}}\n`,
      );
    }
    const ctx = await toolContext(root);
    const r = await searchTool.run({ pattern: 'needle' }, ctx);
    expect(r.content.match(/in function fn\d+/g)).toHaveLength(25);
    // The two-match file wins a slot deterministically; exactly one single-match file loses.
    expect(r.content).toContain('in function fn25 (lines 1-4) · 2 matches');
  });
});
