import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { multiEditTool, strReplaceTool } from '../../../src/tools/edit.js';
import { diagnoseInMemory } from '../../../src/tools/post-edit.js';
import { replaceLinesTool } from '../../../src/tools/replace-lines.js';
import { disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

const A_TS = [
  'export function add(a: number, b: number): number {',
  '  return a + b;',
  '}',
  '',
  'export function greet(name: string): string {',
  '  return `hi ${name}`;',
  '}',
  '',
  'export function clamp(n: number, lo: number, hi: number): number {',
  '  return Math.min(hi, Math.max(lo, n));',
  '}',
  '',
  'export function double(n: number): number {',
  '  return n * 2;',
  '}',
  '',
  'export function triple(n: number): number {',
  '  return n * 3;',
  '}',
  '',
  'export function negate(n: number): number {',
  '  return -n;',
  '}',
  '',
  'export function isEven(n: number): boolean {',
  '  return n % 2 === 0;',
  '}',
  '',
  'export function label(n: number): string {',
  '  return `n=${String(n)}`;',
  '}',
  '',
].join('\n');

const B_TS = ["import { add } from './a';", '', 'export const total: number = add(1, 2);', ''].join(
  '\n',
);

async function tsRepo() {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
  );
  await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
  await writeFile(join(root, 'src/a.ts'), A_TS);
  await writeFile(join(root, 'src/b.ts'), B_TS);
  const ctx = await toolContext(root);
  // Warm this root's checker worker: in production it stays warm across a run's edits, so the
  // guard's 1.5s budget measures the incremental check, not worker startup.
  await diagnoseInMemory(ctx, join(root, 'src/a.ts'), A_TS, A_TS, 60_000);
  return { root, ctx };
}

const disk = (root: string, rel = 'src/a.ts'): Promise<string> => readFile(join(root, rel), 'utf8');

describe('pre-write diagnostic guard', () => {
  it('rejects a type-error edit before it reaches disk, with the fix in the same result', async () => {
    const { root, ctx } = await tsRepo();
    const started = performance.now();
    const result = await strReplaceTool.run(
      { path: 'src/a.ts', old_str: 'return a + b;', new_str: "return 'x';" },
      ctx,
    );
    const elapsedMs = performance.now() - started;

    expect(result.isError).toBe(true);
    // The broken patch never landed: disk is byte-identical to before the call.
    expect(await disk(root)).toBe(A_TS);
    // One tool call carries everything the model needs to repair the edit: the diagnostic,
    // its location, and the fix direction. Write-then-verify needs at least an edit call, a
    // verify/fix cycle, and a second edit to reach the same knowledge — with broken code on
    // disk in between.
    expect(result.content).toContain('TS2322');
    expect(result.content).toContain('line 2');
    expect(result.content).toContain('align one side');
    expect(result.content).toContain('unchanged');
    // Quantitative: the recovery payload is cheaper than re-reading the file to find the error.
    expect(result.content.length).toBeLessThan(A_TS.length);
    // Warm guard latency stays inside its 1.5s diagnostic budget.
    expect(elapsedMs).toBeLessThan(1_500);
  });

  it('a clean edit writes exactly as before (single-candidate path unchanged)', async () => {
    const { root, ctx } = await tsRepo();
    const result = await strReplaceTool.run(
      { path: 'src/a.ts', old_str: 'return `hi ${name}`;', new_str: 'return `hello ${name}`;' },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('edited src/a.ts');
    expect(await disk(root)).toContain('hello ${name}');
  });

  it('breakage confined to a reverse importer still writes (rename-first refactors proceed)', async () => {
    const { root, ctx } = await tsRepo();
    const result = await strReplaceTool.run(
      { path: 'src/a.ts', old_str: 'export function add(', new_str: 'export function sum(' },
      ctx,
    );
    // a.ts itself is clean; b.ts now references a missing export. That is a warning for the
    // next edit to fix, not a reason to block this one.
    expect(result.isError).toBeUndefined();
    expect(await disk(root)).toContain('export function sum(');
  });

  it('an unresolved-module import still writes (module may land in a later edit)', async () => {
    const { root, ctx } = await tsRepo();
    const result = await strReplaceTool.run(
      {
        path: 'src/a.ts',
        old_str: 'export function add(',
        new_str: "import { thing } from './missing';\n\nexport function add(",
      },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(await disk(root)).toContain("from './missing'");
  });

  it('replace_lines gets the same pre-write guard', async () => {
    const { root, ctx } = await tsRepo();
    const result = await replaceLinesTool.run(
      { path: 'src/a.ts', start: 2, end: 2, new_text: "  return 'x';" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('TS2322');
    expect(await disk(root)).toBe(A_TS);
  });
});

describe('candidate tournament in the live edit tools', () => {
  it('str_replace alternatives: the first candidate that type-checks wins', async () => {
    const { root, ctx } = await tsRepo();
    const result = await strReplaceTool.run(
      {
        path: 'src/a.ts',
        old_str: 'return a + b;',
        new_str: "return 'x';",
        alternatives: ['return a * b;'],
      },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('candidate "alt-1"');
    expect(result.content).toContain('primary (TS2322 line 2)');
    const after = await disk(root);
    expect(after).toContain('return a * b;');
    expect(after).not.toContain("return 'x';");
  });

  it('all candidates failing leaves disk untouched with per-candidate diagnostics', async () => {
    const { root, ctx } = await tsRepo();
    const result = await strReplaceTool.run(
      {
        path: 'src/a.ts',
        old_str: 'return a + b;',
        new_str: "return 'x';",
        alternatives: ['return a +;'],
      },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(await disk(root)).toBe(A_TS);
    expect(result.content).toContain('[primary]');
    expect(result.content).toContain('TS2322');
    expect(result.content).toContain('[alt-1]');
    // Recovery hint: the closest candidate is named with its fix direction.
    expect(result.content).toContain('Closest candidate "primary"');
    expect(result.content).toContain('align one side');
  });

  it('multi_edit candidates: a clean alternative set beats a type-error primary set', async () => {
    const { root, ctx } = await tsRepo();
    const result = await multiEditTool.run(
      {
        path: 'src/a.ts',
        edits: [{ old_str: 'return `hi ${name}`;', new_str: 'return 42;' }],
        candidates: [[{ old_str: 'return `hi ${name}`;', new_str: 'return `hello ${name}`;' }]],
      },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('candidate "alt-1"');
    const after = await disk(root);
    expect(after).toContain('hello ${name}');
    expect(after).not.toContain('return 42;');
  });

  it('tournament prefers the candidate with fewer non-blocking diagnostics', async () => {
    const { root, ctx } = await tsRepo();
    // Primary renames the export (breaks b.ts: one warning); alt keeps the name (clean).
    // Both pass the guard; the clean one must win on score.
    const result = await strReplaceTool.run(
      {
        path: 'src/a.ts',
        old_str: 'export function add(',
        new_str: 'export function sum(',
        alternatives: ['export function add('],
      },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('candidate "alt-1"');
    expect(await disk(root)).toContain('export function add(');
  });
});
