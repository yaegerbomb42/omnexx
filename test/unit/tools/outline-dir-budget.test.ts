import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeJsonAtomic } from '../../../src/core/atomic.js';
import { MAX_DIR_CHARS, MAX_DIR_FILES, outlineTool } from '../../../src/tools/outline.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

const LONG_PURPOSE =
  'Handles the full request lifecycle for this module including validation, transformation, persistence and response shaping for downstream consumers';

describe('directory outline budget', () => {
  it('packs a large disk slice top-level-first under the char budget', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'packages'), { recursive: true });
    await writeFile(join(root, 'packages/top.ts'), 'export function topLevel() { return 1; }\n');
    for (let d = 0; d < 30; d++) {
      const dir = join(root, 'packages', `module-${String(d).padStart(2, '0')}`, 'src', 'deep');
      await mkdir(dir, { recursive: true });
      for (let f = 0; f < 10; f++) {
        const lines = Array.from(
          { length: 10 },
          (_, s) => `export function handler${d}_${f}_${s}() { return ${s}; }`,
        );
        await writeFile(join(dir, `handler-file-${f}.ts`), lines.join('\n'));
      }
    }
    const ctx = await toolContext(root);
    const out = await outlineTool.run({ path: 'packages' }, ctx);
    expect(out.isError).toBeUndefined();
    // Budget compliance: the count caps alone returned ~19k chars on this shape.
    expect(out.content.length).toBeLessThanOrEqual(MAX_DIR_CHARS);
    expect(out.content).toMatch(
      /^packages \(\d+ files shown; outline a subdirectory for the rest\)/,
    );
    const lines = out.content.split('\n');
    // Top-level entries pack first: packages/top.ts leads, deep module files follow.
    expect(lines[1]).toContain('packages/top.ts');
    expect(out.content).toContain('function topLevel');
    // The budget cut deep entries rather than dumping all 80 the count cap allows.
    expect(lines.length - 1).toBeLessThan(MAX_DIR_FILES);
    expect(out.content).not.toContain('module-29');
    // Recovery is one call: a subdirectory outline shows what the budget held back.
    const sub = await outlineTool.run({ path: 'packages/module-29' }, ctx);
    expect(sub.content).toContain('handler-file-0.ts');
  });

  it('budgets stored-map slices and clips long purposes', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'packages'), { recursive: true });
    await writeFile(join(root, 'packages/top.ts'), 'export const t = 1;\n');
    const ctx = await toolContext(root);
    const entries = Array.from({ length: 300 }, (_, i) => ({
      path: `packages/module-${String(i % 30).padStart(2, '0')}/src/deep/handler-file-${i % 10}.ts`,
      lines: 120,
      symbols: Array.from({ length: 8 }, (_, s) => `function handlerWithLongName${i}_${s}`),
      purpose: LONG_PURPOSE,
    }));
    await writeJsonAtomic(ctx.store.file('codemap.json'), { version: 1, entries });

    const out = await outlineTool.run({ path: 'packages' }, ctx);
    expect(out.isError).toBeUndefined();
    // Count caps alone returned ~38k chars here; the budget cuts that by over two thirds.
    expect(out.content.length).toBeLessThanOrEqual(MAX_DIR_CHARS);
    expect(out.content.length).toBeLessThan(38_222 / 3);
    expect(out.content).not.toContain(LONG_PURPOSE);
    expect(out.content).toContain('…');
    expect(out.content.split('\n').length - 1).toBeLessThan(MAX_DIR_FILES);
    expect(out.content).toMatch(/files shown; outline a subdirectory for the rest/);
  });

  it('leaves a small directory slice unchanged', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(
      join(root, 'src/a.ts'),
      'export function add(a: number, b: number) { return a + b; }\n',
    );
    await writeFile(join(root, 'src/b.ts'), 'export const PI = 3;\n');
    await writeFile(join(root, 'src/c.ts'), 'export class Thing {}\n');
    const ctx = await toolContext(root);
    const out = await outlineTool.run({ path: 'src' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toMatch(/^src \(3 files\)/);
    expect(out.content).toContain('src/a.ts');
    expect(out.content).toContain('function add');
    expect(out.content).toContain('src/c.ts');
    expect(out.content).not.toContain('outline a subdirectory');
  });
});
