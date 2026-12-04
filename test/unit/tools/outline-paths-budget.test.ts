import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractSymbols,
  MAX_PATHS_CHARS,
  outlineTool,
  renderOutline,
} from '../../../src/tools/outline.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

function symbolHeavyFile(symbols: number, prefix: string): string {
  const lines: string[] = [];
  for (let i = 0; i < symbols; i++) {
    lines.push(`export function ${prefix}Fn${i}(a: number, b: string): number {`);
    lines.push(`  return a + b.length + ${i};`);
    lines.push('}');
  }
  return lines.join('\n');
}

async function repoWith(files: Record<string, string>): Promise<string> {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return root;
}

describe('outline paths-mode total budget', () => {
  it('bounds the 20-file join that used to return 158,958 chars', async () => {
    const files: Record<string, string> = {};
    const paths: string[] = [];
    for (let f = 0; f < 20; f++) {
      const name = `src/mod${String(f).padStart(2, '0')}.ts`;
      files[name] = symbolHeavyFile(200, `m${f}`);
      paths.push(name);
    }
    const ctx = await toolContext(await repoWith(files));
    const out = await outlineTool.run({ paths }, ctx);
    expect(out.isError).toBeUndefined();
    // Baseline measured on main: 158,958 chars (~39,740 tokens) for this fixture.
    expect(out.content.length).toBeLessThanOrEqual(MAX_PATHS_CHARS);
    expect(out.content.length).toBeLessThan(158_958 * 0.1);
    const sections = out.content.split('\n\n');
    expect(sections).toHaveLength(20);
    for (const [i, section] of sections.entries()) {
      expect(section.startsWith(`== ${paths[i]} ==\n600 lines\n`)).toBe(true);
      const shown = section.split('\n').filter((l) => /function m\d+Fn\d+/.test(l)).length;
      const omitted = Number(/… \+(\d+) more symbols/.exec(section)?.[1] ?? 0);
      expect(shown).toBeGreaterThan(0);
      expect(shown + omitted).toBe(200);
      expect(section).toContain(`outline ${paths[i]} directly for the full list`);
    }
  });

  it('truncates fairly: small files render whole beside one huge file', async () => {
    const files: Record<string, string> = { 'src/huge.ts': symbolHeavyFile(1_000, 'h') };
    const paths = ['src/huge.ts'];
    for (let f = 0; f < 19; f++) {
      const name = `src/tiny${f}.ts`;
      files[name] = symbolHeavyFile(2, `t${f}`);
      paths.push(name);
    }
    const ctx = await toolContext(await repoWith(files));
    const out = await outlineTool.run({ paths }, ctx);
    expect(out.content.length).toBeLessThanOrEqual(MAX_PATHS_CHARS);
    const sections = out.content.split('\n\n');
    // Every tiny file keeps both symbols — no first-file-takes-all.
    for (const section of sections.slice(1)) {
      expect(section).not.toContain('more symbols');
      expect(section.split('\n').filter((l) => /function t\d+Fn\d+/.test(l))).toHaveLength(2);
    }
    const huge = sections[0] ?? '';
    const shown = huge.split('\n').filter((l) => /function hFn\d+/.test(l)).length;
    const omitted = Number(/… \+(\d+) more symbols/.exec(huge)?.[1] ?? 0);
    expect(shown + omitted).toBe(1_000);
    expect(shown).toBeGreaterThan(100);
  });

  it('is byte-identical to the old join when the total fits the budget', async () => {
    const a = symbolHeavyFile(3, 'a');
    const b = 'export const PI = 3;\n';
    const ctx = await toolContext(await repoWith({ 'src/a.ts': a, 'src/b.ts': b }));
    const out = await outlineTool.run({ paths: ['src/a.ts', 'src/b.ts', 'nope.ts'] }, ctx);
    expect(out.isError).toBeUndefined();
    const expectedHead = `== src/a.ts ==\n${renderOutline(extractSymbols(a), a.split('\n').length)}\n\n== src/b.ts ==\n${renderOutline(extractSymbols(b), b.split('\n').length)}\n\n== nope.ts ==\n`;
    expect(out.content.startsWith(expectedHead)).toBe(true);
    expect(out.content).toMatch(/== nope\.ts ==\n.*ENOENT/);
    const allBad = await outlineTool.run({ paths: ['nope.ts', 'gone.ts'] }, ctx);
    expect(allBad.isError).toBe(true);
  });
});
