import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../../../src/core/tokens.js';
import {
  extractSymbols,
  OUTLINE_TOKEN_BUDGET,
  REMAINDER_OUTLINE_TOKEN_BUDGET,
  renderBudgetedOutline,
} from '../../../src/tools/outline.js';
import { MAX_READ_CHARS, readTool } from '../../../src/tools/read.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

/** 2100 lines, 77 symbols: exported fns, helpers, a 20-method class, and a late targetFn. */
function bigFixture(): { text: string; lines: string[] } {
  const out: string[] = ['// generated fixture'];
  for (let i = 0; i < 30; i++) {
    out.push(`export function exportedFn${i}(input: number, scale: number): number {`);
    for (let j = 0; j < 10; j++) out.push(`  const step${j} = input + ${j};`);
    out.push(`  return input * scale + ${i};`, `}`, ``);
  }
  for (let i = 0; i < 25; i++) {
    out.push(`function helper${i}(value: string): string {`);
    for (let j = 0; j < 8; j++) out.push(`  const part${j} = value + '${j}';`);
    out.push(`  return value.trim();`, `}`, ``);
  }
  out.push(`export class Engine {`);
  for (let i = 0; i < 20; i++) {
    out.push(`  run${i}(job: string): boolean {`);
    for (let j = 0; j < 6; j++) out.push(`    const flag${j} = job.length > ${j};`);
    out.push(`    return job.length > 0;`, `  }`, ``);
  }
  out.push(`}`, ``);
  out.push(`export function targetFn(payload: string, retries: number): string {`);
  out.push(`  const marker = 'TARGET-BODY-MARKER';`);
  for (let j = 0; j < 20; j++) out.push(`  const chunk${j} = payload.slice(${j});`);
  out.push(`  return marker + payload + retries;`, `}`, ``);
  while (out.length < 2100) out.push(`// filler ${out.length}`);
  return { text: out.join('\n'), lines: out };
}

function targetRange(lines: readonly string[]): [number, number] {
  const start = lines.findIndex((l) => l.startsWith('export function targetFn')) + 1;
  let end = start;
  while (lines[end - 1] !== '}') end++;
  return [start, end];
}

async function repoWithBig(): Promise<{ root: string; lines: string[] }> {
  const root = await tempDir();
  await mkdir(join(root, 'src'));
  const { text, lines } = bigFixture();
  await writeFile(join(root, 'src/big.ts'), text);
  await writeFile(join(root, 'src/small.ts'), 'export function small() {\n  return 1;\n}\n');
  return { root, lines };
}

function outlinePortion(content: string): string {
  const at = content.indexOf('Outline:\n');
  return at === -1 ? '' : content.slice(at + 'Outline:\n'.length);
}

describe('oversized read outline', () => {
  it('returns a budgeted ranked outline with signatures and exact ranges', async () => {
    const { root, lines } = await repoWithBig();
    const ctx = await toolContext(root);
    const out = await readTool.run({ path: 'src/big.ts' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toMatch(/has 2100 lines; read it by range/);

    const outline = outlinePortion(out.content);
    const outlineTokens = estimateTokens(outline);
    // Budget holds (header line rides on top of the symbol budget).
    expect(outlineTokens).toBeLessThanOrEqual(OUTLINE_TOKEN_BUDGET + 8);
    // The outline is a small fraction of the file it replaces.
    expect(outlineTokens / estimateTokens(lines.join('\n'))).toBeLessThan(0.15);
    // 77 symbols cannot fit 400 tokens with signatures: the tail is elided, not dumped.
    expect(outline).toMatch(/… \+\d+ more symbols \(use outline tool for full map\)/);
    // Signatures carry parameter types, not just names.
    expect(outline).toContain('export function exportedFn0(input: number, scale: number): number');

    // Turns saved: the exact range is in this one result, so the next read is precise.
    const [start, end] = targetRange(lines);
    expect(outline).toContain(
      `${start}-${end}  export function targetFn(payload: string, retries: number): string`,
    );
    const parsed = /(\d+)-(\d+)\s+export function targetFn/.exec(outline);
    expect(parsed).not.toBeNull();
    const ranged = await readTool.run(
      { path: 'src/big.ts', start: Number(parsed?.[1]), end: Number(parsed?.[2]) },
      ctx,
    );
    expect(ranged.content).toContain('TARGET-BODY-MARKER');
    expect(ranged.content).not.toContain('exportedFn0');
  });

  it('shows every symbol with no elision when the outline fits the budget', async () => {
    const root = await tempDir();
    const lines = [
      'export function alpha(x: number): number {',
      '  return x + 1;',
      '}',
      'export function beta(y: number): number {',
      '  return y + 2;',
      '}',
      'export const GAMMA = 3;',
    ];
    while (lines.length < 500) lines.push(`// filler ${lines.length}`);
    await writeFile(join(root, 'few.ts'), lines.join('\n'));
    const out = await readTool.run({ path: 'few.ts' }, await toolContext(root));
    expect(out.content).toMatch(/has 500 lines; read it by range/);
    expect(out.content).toContain('1-3  export function alpha(x: number): number');
    expect(out.content).toContain('4-6  export function beta(y: number): number');
    expect(out.content).toContain('export const GAMMA = 3');
    expect(out.content).not.toContain('more symbols');
  });
});

describe('batched reads with oversized files', () => {
  it('outlines the oversized section per-file and keeps the small file intact', async () => {
    const { root } = await repoWithBig();
    const ctx = await toolContext(root);
    for (const files of [
      [{ path: 'src/small.ts' }, { path: 'src/big.ts' }],
      [{ path: 'src/big.ts' }, { path: 'src/small.ts' }],
    ]) {
      const out = await readTool.run({ files }, ctx);
      expect(out.isError).toBeUndefined();
      expect(out.content).toContain('export function small()');
      expect(out.content).toMatch(
        /== src\/big\.ts ==\nsrc\/big\.ts has 2100 lines; read it by range/,
      );
      expect(out.content).toMatch(/… \+\d+ more symbols/);
      expect(out.content.length).toBeLessThan(MAX_READ_CHARS + 2_000);
    }
  });

  it('sheds outline detail before later content when the batch budget runs low', async () => {
    const { root } = await repoWithBig();
    const row = 'x'.repeat(390);
    // 148 rows shown in full leave ~1.1k chars: the outline shrinks below its ceiling.
    await writeFile(join(root, 'huge.txt'), Array.from({ length: 148 }, () => row).join('\n'));
    // 160 rows truncate at the char cap and leave ~240 chars: no room even for a stub outline.
    await writeFile(join(root, 'huge2.txt'), Array.from({ length: 160 }, () => row).join('\n'));
    const ctx = await toolContext(root);

    const shrunk = await readTool.run(
      { files: [{ path: 'huge.txt' }, { path: 'src/big.ts' }] },
      ctx,
    );
    const bigSection = shrunk.content.split('== src/big.ts ==\n')[1] ?? '';
    expect(bigSection).toMatch(/has 2100 lines; read it by range/);
    expect(estimateTokens(outlinePortion(bigSection))).toBeLessThan(OUTLINE_TOKEN_BUDGET);
    expect(bigSection).toMatch(/… \+\d+ more symbols/);

    const omitted = await readTool.run(
      { files: [{ path: 'huge2.txt' }, { path: 'src/big.ts' }] },
      ctx,
    );
    expect(omitted.content).toContain('(outline omitted: this call reached its size limit');
    expect(omitted.content.length).toBeLessThan(MAX_READ_CHARS + 2_000);
  });
});

describe('ranged read clamp continuation', () => {
  it('names the exact continuation and outlines the remainder', async () => {
    const { root, lines } = await repoWithBig();
    const ctx = await toolContext(root);
    const out = await readTool.run({ path: 'src/big.ts', start: 1, end: 2000 }, ctx);
    expect(out.content).toContain('(lines 401-2100 not shown)');
    expect(out.content).toContain('… showing lines 1-400 of 2100; continue with start=401');
    expect(out.content).toContain('Symbols after line 400:');
    const [start, end] = targetRange(lines);
    expect(out.content).toContain(`${start}-${end}  export function targetFn`);
    const remainder = out.content.split('Symbols after line 400:\n')[1] ?? '';
    expect(estimateTokens(remainder)).toBeLessThanOrEqual(REMAINDER_OUTLINE_TOKEN_BUDGET + 4);
    // The shown body is still numbered rows, untouched by the outline below it.
    expect(out.content.split('\n')[0]).toMatch(/^\s+1\s+\/\/ generated fixture/);
  });

  it('adds no continuation when the requested range itself ends mid-file', async () => {
    const { root } = await repoWithBig();
    const out = await readTool.run(
      { path: 'src/big.ts', start: 10, end: 50 },
      await toolContext(root),
    );
    expect(out.content).toContain('(lines 51-2100 not shown)');
    expect(out.content).not.toContain('continue with start=');
    expect(out.content).not.toContain('Symbols after line');
  });
});

describe('renderBudgetedOutline', () => {
  it('ranks exported symbols over larger indented members under a tight budget', () => {
    const lines = [
      'export class Box {',
      '  bigMethod(a: number): number {',
      '    const x = a + 1;',
      '    const y = x + 1;',
      '    const z = y + 1;',
      '    return z;',
      '  }',
      '}',
      'export function tiny(): number {',
      '  return 0;',
      '}',
    ];
    const syms = extractSymbols(lines.join('\n'));
    const out = renderBudgetedOutline(syms, lines, 60);
    expect(out.text).toContain('export function tiny(): number');
    expect(out.text).toContain('export class Box');
    expect(out.tokens).toBeLessThanOrEqual(60);
  });

  it('renders picked symbols in file order and respects the budget at scale', () => {
    const { text, lines } = bigFixture();
    const syms = extractSymbols(text);
    expect(syms.length).toBeGreaterThanOrEqual(60);
    const out = renderBudgetedOutline(syms, lines, OUTLINE_TOKEN_BUDGET);
    expect(out.tokens).toBeLessThanOrEqual(OUTLINE_TOKEN_BUDGET);
    expect(out.shown).toBeLessThan(out.total);
    const starts = [...out.text.matchAll(/^ {2}(\d+)/gm)].map((m) => Number(m[1]));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    // Exported surface survives the cut; elided tail is counted.
    expect(out.text).toContain('export class Engine');
    expect(out.text).toContain(`… +${out.total - out.shown} more symbols`);
    // Two-tier density: top symbols keep signatures, the rest degrade to name-only ranges
    // instead of vanishing, so most ranges survive the budget.
    expect(out.text).toMatch(/export function exportedFn0\(input: number/);
    expect(out.text).toMatch(/^ {2}\d+-\d+ {2}function exportedFn\d+$/m);
    expect(out.shown).toBeGreaterThanOrEqual(20);
  });
});
