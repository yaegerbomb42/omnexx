import { execFile } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractSymbols, MAX_PACKED_SYMBOLS, renderOutline } from '../../../src/tools/outline.js';
import { MAX_READ_CHARS, readTool } from '../../../src/tools/read.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

const mkfifo = (path: string): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile('mkfifo', [path], (err) =>
      err ? reject(new Error(`mkfifo ${path} failed: ${err.message}`)) : resolve(),
    );
  });

/** One class with `methods` methods plus `tops` top-level functions; well over 400 lines. */
function bigFile(methods: number, tops: number): string {
  const parts: string[] = ['export class Big {'];
  for (let i = 0; i < methods; i++) {
    parts.push(`  method${i}(): number {`, `    return ${i};`, '  }');
  }
  parts.push('}');
  for (let i = 0; i < tops; i++) {
    parts.push(`export function top${i}(): number {`, `  return ${i};`, '}');
  }
  return parts.join('\n');
}

describe('read auto-outline packing', () => {
  it('oversized read answers with a packed outline: top-level map kept, payload bounded', async () => {
    const root = await tempDir();
    const text = bigFile(200, 10);
    await writeFile(join(root, 'big.ts'), text);
    const ctx = await toolContext(root);

    const out = await readTool.run({ path: 'big.ts' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toMatch(/has \d+ lines; read it by range/);
    // The whole top-level map survives packing: class + every top function, with ranges.
    expect(out.content).toContain('class Big');
    for (let i = 0; i < 10; i++) expect(out.content).toContain(`function top${i} (lines `);
    expect(out.content).toMatch(/more symbols not shown/);

    // Quantitative: packed outline is a fraction of the uncapped one, and the symbol
    // rows shown never exceed the cap.
    const symbols = extractSymbols(text);
    const uncapped = renderOutline(symbols, text.split('\n').length);
    expect(symbols.length).toBeGreaterThan(MAX_PACKED_SYMBOLS);
    expect(out.content.length).toBeLessThan(uncapped.length * 0.6);
    const rows = out.content.split('\n').filter((l) => /^\s*\d+\s+(class|function|method)/.test(l));
    expect(rows.length).toBeLessThanOrEqual(MAX_PACKED_SYMBOLS);
  });

  it('truncated ranged read maps the withheld lines instead of forcing an outline call', async () => {
    const root = await tempDir();
    const parts: string[] = [];
    for (let i = 0; i < 60; i++) {
      parts.push(`export function fn${i}(): number {`);
      for (let j = 0; j < 7; j++) parts.push(`  const x${j} = ${j};`);
      parts.push('  return 0;', '}');
    }
    const text = parts.join('\n'); // 600 lines, fnN starts at line 10N+1
    await writeFile(join(root, 'many.ts'), text);
    const ctx = await toolContext(root);

    const out = await readTool.run({ path: 'many.ts', start: 10, end: 2000 }, ctx);
    expect(out.content).toContain('(lines 410-600 not shown)');
    // fn41 starts at 411: named with its exact range, so the next read needs no outline call.
    expect(out.content).toContain('Outline of lines 410-600:');
    expect(out.content).toContain('function fn41 (lines 411-420)');
    expect(out.content).toContain('function fn59 (lines 591-600)');
    // Symbols already shown are not repeated in the remainder map.
    expect(out.content).not.toContain('function fn0 (lines');

    // Quantitative: the remainder map costs less than the separate full outline call
    // it replaces.
    const fullOutline = renderOutline(extractSymbols(text), 600);
    const remainder = out.content.slice(out.content.indexOf('Outline of lines'));
    expect(remainder.length).toBeLessThan(fullOutline.length);
  });

  it('multi-file budget tail still returns the outline a follow-up read would give', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    // First file eats nearly the whole MAX_READ_CHARS budget on its own.
    const filler = Array.from({ length: 400 }, (_, i) => `const v${i} = "${'x'.repeat(140)}";`);
    await writeFile(join(root, 'src/first.ts'), filler.join('\n'));
    await writeFile(join(root, 'src/second.ts'), bigFile(150, 3));
    const ctx = await toolContext(root);

    const out = await readTool.run(
      { files: [{ path: 'src/first.ts' }, { path: 'src/second.ts' }] },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    const second = out.content.slice(out.content.indexOf('== src/second.ts =='));
    // Not a bare "read it next": the packed outline is already here (turn saved).
    expect(second).toMatch(/has \d+ lines; read it by range/);
    expect(second).toContain('class Big');
    expect(second).toContain('function top0 (lines ');
    expect(second).not.toContain('not read: this call reached its size limit');
    // Total stays within the call budget plus the two bounded outlines.
    expect(out.content.length).toBeLessThan(MAX_READ_CHARS + 12_000);
  });
});

describe('read regular-file guard', () => {
  it.skipIf(process.platform === 'win32')(
    'reading a FIFO fails fast naming the type instead of wedging',
    async () => {
      const root = await tempDir();
      await mkfifo(join(root, 'pipe'));
      const ctx = await toolContext(root);
      const t0 = performance.now();
      const out = await readTool.run({ path: 'pipe' }, ctx);
      const elapsed = performance.now() - t0;
      expect(out.isError).toBe(true);
      expect(out.content).toMatch(/not a regular file \(FIFO\)/);
      // Quantitative: bounded well under the chaos suite's 3s wedge race.
      expect(elapsed).toBeLessThan(1_000);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a symlink to a FIFO is guarded; a symlink to a regular file reads normally',
    async () => {
      const root = await tempDir();
      await mkfifo(join(root, 'pipe'));
      await writeFile(join(root, 'real.ts'), 'export const x = 1;\n');
      await symlink(join(root, 'pipe'), join(root, 'pipe-link'));
      await symlink(join(root, 'real.ts'), join(root, 'real-link.ts'));
      const ctx = await toolContext(root);

      const viaPipe = await readTool.run({ path: 'pipe-link' }, ctx);
      expect(viaPipe.isError).toBe(true);
      expect(viaPipe.content).toMatch(/not a regular file/);

      const viaReal = await readTool.run({ path: 'real-link.ts' }, ctx);
      expect(viaReal.isError).toBeUndefined();
      expect(viaReal.content).toContain('export const x = 1;');
    },
  );

  it('reading a directory keeps the existing EISDIR error', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    const ctx = await toolContext(root);
    const out = await readTool.run({ path: 'src' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/EISDIR/);
  });
});
