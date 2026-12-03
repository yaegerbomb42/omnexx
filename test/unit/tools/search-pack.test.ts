import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../../../src/core/tokens.js';
import { collapseSignature } from '../../../src/core/repomap/signature.js';
import { extractSymbols } from '../../../src/tools/outline.js';
import { formatHits } from '../../../src/tools/search-format.js';
import { packSearchResults, type PackedSymbol } from '../../../src/tools/search-pack.js';

/** rg --null -C 2 style lines for `re` over `text` in `file`. */
function rgOut(file: string, text: string, re: RegExp): string[] {
  const lines = text.split('\n');
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (!re.test(l)) return;
    for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 2); k++) {
      out.push(`${file}\0${String(k + 1)}${k === i ? ':' : '-'}${lines[k] ?? ''}`);
    }
  });
  return out;
}

/** The real symbol pipeline (outline rules + collapsed signatures) over in-memory files. */
function sourceOf(files: Record<string, string>) {
  return (file: string): Promise<PackedSymbol[] | undefined> => {
    const text = files[file];
    if (text === undefined) return Promise.resolve(undefined);
    const lines = text.split('\n');
    return Promise.resolve(
      extractSymbols(text).map((s) => ({
        name: s.name,
        kind: s.kind,
        line: s.line,
        ...(s.endLine !== undefined ? { endLine: s.endLine } : {}),
        signature: collapseSignature(lines, s.line, 120),
      })),
    );
  };
}

const THREE_SYMBOLS = [
  'export const LIMIT = 10;',
  'export function alpha(x: number) {',
  '  const y = x + LIMIT;',
  '  return y * 2;',
  '}',
  'export function beta(x: number) {',
  '  const z = x - LIMIT;',
  '  return z * 3;',
  '}',
  'export function gamma(x: number) {',
  '  return alpha(x) + beta(x);',
  '}',
].join('\n');

describe('packSearchResults', () => {
  it('groups matches under their enclosing symbol with signature and range', async () => {
    const files = { 'src/a.ts': THREE_SYMBOLS };
    const out = await packSearchResults(rgOut('src/a.ts', THREE_SYMBOLS, /LIMIT/), {
      pattern: 'LIMIT',
      symbolsFor: sourceOf(files),
    });
    expect(out).toMatch(/^3 matches in 1 files/);
    expect(out).toContain('src/a.ts — const LIMIT 1 (export const LIMIT = 10)');
    expect(out).toContain('src/a.ts — function alpha 2-5 (export function alpha(x: number))');
    expect(out).toContain('src/a.ts — function beta 6-9 (export function beta(x: number))');
    // Every shown match keeps its line anchor; no context rows survive.
    const rows = out.split('\n').filter((l) => /^\s+\d+:/.test(l));
    expect(rows).toHaveLength(3);
    expect(out).not.toMatch(/^\s+\d+-/m);
    // Turns saved: the enclosing span is in the result, so the next turn can read 2-5 directly.
    expect(out).toContain('function alpha 2-5');
  });

  it('puts matches outside any symbol under a top-level group', async () => {
    const text = ['import { x } from "./x.js";', 'const note = "needle";', THREE_SYMBOLS].join(
      '\n',
    );
    const out = await packSearchResults(rgOut('src/a.ts', text, /needle|LIMIT/), {
      pattern: 'needle|LIMIT',
      symbolsFor: sourceOf({ 'src/a.ts': text }),
    });
    expect(out).toContain('src/a.ts — (top level)');
    expect(out).toMatch(/^\s+2: const note = "needle";/m);
  });

  it('packs a dense context-band fixture to at most half the legacy tokens', async () => {
    // 12 matches across 2 symbols, spaced so legacy keeps ±2 context for every match.
    const body = (name: string) =>
      [
        `export function ${name}(input: string) {`,
        ...Array.from({ length: 6 }, (_, i) => [
          `  const step${String(i)} = transform(input, ${String(i)});`,
          `  audit(step${String(i)});`,
          `  log(step${String(i)});`,
          `  check(step${String(i)});`,
        ]).flat(),
        '  return input;',
        '}',
      ].join('\n');
    const text = `${body('first')}\n${body('second')}`;
    const lines = rgOut('src/dense.ts', text, /audit\(/);
    const legacy = formatHits(lines);
    const packed = await packSearchResults(lines, {
      pattern: 'audit\\(',
      symbolsFor: sourceOf({ 'src/dense.ts': text }),
    });
    expect(legacy).toContain('transform'); // legacy really is carrying context lines
    expect(packed).not.toContain('transform');
    expect(estimateTokens(packed)).toBeLessThanOrEqual(estimateTokens(legacy) / 2);
    expect(packed).toContain('function first');
    expect(packed).toContain('function second');
  });

  it('ranks the definition file first and never elides the definition', async () => {
    const defFile = 'export function computeTotal(xs: number[]) {\n  return xs.length;\n}';
    const mentionFile = Array.from(
      { length: 12 },
      (_, i) => `export const r${String(i)} = computeTotal([${String(i)}]);`,
    ).join('\n');
    const files = { 'src/def.ts': defFile, 'src/use.ts': mentionFile };
    const lines = [
      ...rgOut('src/use.ts', mentionFile, /computeTotal/),
      ...rgOut('src/def.ts', defFile, /computeTotal/),
    ];
    const out = await packSearchResults(lines, {
      pattern: 'computeTotal',
      symbolsFor: sourceOf(files),
    });
    expect(out.indexOf('src/def.ts')).toBeLessThan(out.indexOf('src/use.ts'));
    expect(out).toContain('function computeTotal 1-3');

    const tight = await packSearchResults(lines, {
      pattern: 'computeTotal',
      symbolsFor: sourceOf(files),
      tokenBudget: 120,
    });
    expect(tight).toContain('function computeTotal 1-3');
    expect(tight).toMatch(/showing \d+/);
  });

  it('caps per-symbol lines and counts every elided match', async () => {
    const text = [
      'export function noisy() {',
      ...Array.from({ length: 20 }, (_, i) => `  tick(${String(i)});`),
      '}',
    ].join('\n');
    const out = await packSearchResults(rgOut('src/n.ts', text, /tick\(/), {
      pattern: 'tick\\(',
      symbolsFor: sourceOf({ 'src/n.ts': text }),
    });
    expect(out).toContain('… +12 more in this symbol');
    expect(out).toMatch(/^20 matches in 1 files; showing 8/);
    expect(out).toContain('12 more matches elided');
    const rows = out.split('\n').filter((l) => /^\s+\d+:/.test(l));
    expect(rows).toHaveLength(8);
  });

  it('holds the global token budget with exact shown+elided accounting', async () => {
    const files: Record<string, string> = {};
    const all: string[] = [];
    for (let f = 0; f < 20; f++) {
      const name = `src/f${String(f)}.ts`;
      const text = Array.from(
        { length: 10 },
        (_, i) => `export function fn${String(f)}_${String(i)}() { return needle${String(i)}; }`,
      ).join('\n');
      files[name] = text;
      all.push(...rgOut(name, text, /needle/));
    }
    const out = await packSearchResults(all, {
      pattern: 'needle',
      symbolsFor: sourceOf(files),
      tokenBudget: 400,
    });
    expect(estimateTokens(out)).toBeLessThanOrEqual(440);
    const showing = /showing (\d+)/.exec(out);
    const elided = /(\d+) more matches elided/.exec(out);
    expect(showing).not.toBeNull();
    expect(elided).not.toBeNull();
    expect(Number(showing?.[1]) + Number(elided?.[1])).toBe(200);
    expect(out).toContain('narrow with path or glob');
  });

  it('keeps non-code files at file level under the same budget and counts', async () => {
    const md = Array.from({ length: 15 }, (_, i) => `line ${String(i)} mentions widget`).join(
      '\n',
    );
    const out = await packSearchResults(rgOut('docs/guide.md', md, /widget/), {
      pattern: 'widget',
      symbolsFor: sourceOf({}),
    });
    expect(out).toMatch(/^15 matches in 1 files; showing 8/);
    expect(out).toContain('docs/guide.md (15 matches)');
    expect(out).toContain('… +7 more in this file');
  });

  it('bounds symbol extraction to the top-ranked files', async () => {
    const files: Record<string, string> = {};
    const all: string[] = [];
    for (let f = 0; f < 10; f++) {
      const name = `src/g${String(f)}.ts`;
      const text = `export function g${String(f)}() {\n  return probe;\n}`;
      files[name] = text;
      all.push(...rgOut(name, text, /probe/));
    }
    let asked = 0;
    const base = sourceOf(files);
    const out = await packSearchResults(all, {
      pattern: 'probe',
      maxSymbolFiles: 3,
      symbolsFor: (file) => {
        asked++;
        return base(file);
      },
    });
    expect(asked).toBe(3);
    expect(out).toContain('function g0');
    expect(out).toContain('src/g9.ts (1 matches)');
  });
});
