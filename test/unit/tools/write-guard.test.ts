import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { writeFileTool } from '../../../src/tools/edit.js';
import {
  diagnoseInMemory,
  guardPreWriteDiagnostics,
  isBlockingDiag,
  MAX_GUARD_CHARS,
} from '../../../src/tools/post-edit.js';
import { disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

const TSCONFIG = JSON.stringify({
  compilerOptions: { strict: true, noEmit: true, moduleResolution: 'node', target: 'ES2022' },
  include: ['src/**/*'],
});

async function tsRepo(files: Record<string, string>) {
  const root = await tempDir();
  await writeFile(join(root, 'tsconfig.json'), TSCONFIG);
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  const ctx = await toolContext(root);
  // Warm the checker worker: the guard's 1.5s budget fails open while it cold-starts.
  const warmAbs = join(root, 'src/warm.ts');
  await diagnoseInMemory(ctx, warmAbs, '', 'export const warm = 1;\n', 60_000);
  return { root, ctx };
}

describe('write guard classification', () => {
  it('blocks only net-new type errors in the written file itself', () => {
    expect(isBlockingDiag({ line: 1, code: 'TS2322', message: 'x' })).toBe(true);
    expect(isBlockingDiag({ line: 1, code: 'TS2304', message: 'x' })).toBe(true);
    // Module resolution is normal mid-task: warning class.
    expect(isBlockingDiag({ line: 1, code: 'TS2307', message: 'x' })).toBe(false);
    expect(isBlockingDiag({ line: 1, code: 'TS7016', message: 'x' })).toBe(false);
    expect(isBlockingDiag({ line: 1, code: 'TS2792', message: 'x' })).toBe(false);
    // Breakage in an importing file: warning class.
    expect(isBlockingDiag({ file: 'src/b.ts', line: 1, code: 'TS2322', message: 'x' })).toBe(false);
  });
});

describe('write_file pre-write diagnostic guard', () => {
  it('rejects a type-error overwrite pre-disk; recovery lands in 2 calls', async () => {
    const filler = Array.from({ length: 58 }, (_, i) => `export const v${i} = ${i};`);
    const clean = [
      ...filler.slice(0, 29),
      'export const n: number = 1;',
      ...filler.slice(29),
      '',
    ].join('\n');
    const broken = clean.replace('export const n: number = 1;', "export const n: number = 'x';");
    const { root, ctx } = await tsRepo({ 'src/a.ts': clean });

    const rejected = await writeFileTool.run({ path: 'src/a.ts', content: broken }, ctx);
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toMatch(/write rejected: .* introduces 1 type error /);
    expect(rejected.content).toContain('Nothing was written');
    expect(rejected.content).toMatch(
      /✗ line 30: TS2322 Type 'string' is not assignable to type 'number'/,
    );
    expect(rejected.content).toContain('fix: make the value match the declared type');
    // Quantitative: the rejection is cheaper than re-reading the file it refused.
    expect(rejected.content.length).toBeLessThanOrEqual(MAX_GUARD_CHARS);
    expect(rejected.content.length).toBeLessThan(broken.length);
    // Disk is byte-identical and the file never joined `edited`.
    expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toBe(clean);
    expect(ctx.edited.has('src/a.ts')).toBe(false);

    // The corrected retry — derived from the rejection alone — succeeds: 2 calls total,
    // vs write + verify-gate + fix (≥3) unguarded.
    const fixed = await writeFileTool.run(
      {
        path: 'src/a.ts',
        content: clean.replace('export const n: number = 1;', 'export const n: number = 2;'),
      },
      ctx,
    );
    expect(fixed.isError).toBeUndefined();
    expect(fixed.content).toMatch(/^wrote src\/a\.ts/);
    expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toContain('export const n: number = 2;');
  }, 90_000);

  it('does not block on pre-existing errors (baseline comparison)', async () => {
    const broken = "export const n: number = 'x';\nexport const m = 1;\n";
    const { root, ctx } = await tsRepo({ 'src/a.ts': broken });
    // Same TS2322 stays; only m changes. Net-new errors: none.
    const r = await writeFileTool.run(
      { path: 'src/a.ts', content: broken.replace('m = 1', 'm = 2') },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toContain('export const m = 2;');
  }, 90_000);

  it('rejects a new file with a type error and creates nothing', async () => {
    const { root, ctx } = await tsRepo({});
    const r = await writeFileTool.run(
      { path: 'src/new.ts', content: "export const n: number = 'x';\n" },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/✗ line 1: TS2322/);
    await expect(readFile(join(root, 'src/new.ts'), 'utf8')).rejects.toThrow();
  }, 90_000);

  it('lets a new file with an unresolved import through (TS2307 warns, never blocks)', async () => {
    const { root, ctx } = await tsRepo({});
    const content = "import { helper } from './not-yet-written';\nexport const n = helper;\n";
    const r = await writeFileTool.run({ path: 'src/new.ts', content }, ctx);
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/^wrote src\/new\.ts/);
    expect(await readFile(join(root, 'src/new.ts'), 'utf8')).toBe(content);
  }, 90_000);

  it('lets importer breakage through as a warning', async () => {
    const { root, ctx } = await tsRepo({
      'src/a.ts': 'export const n: number = 1;\n',
      'src/b.ts': "import { n } from './a';\nexport const m: number = n;\n",
    });
    // a.ts stays type-clean; b.ts breaks. Warning class: the write lands.
    const r = await writeFileTool.run(
      { path: 'src/a.ts', content: "export const n: string = 'x';\n" },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toBe("export const n: string = 'x';\n");
  }, 90_000);

  it('fails open on checker timeout, blocks once warm', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'tsconfig.json'), TSCONFIG);
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
    await mkdir(join(root, 'src'), { recursive: true });
    const ctx = await toolContext(root);
    const abs = join(root, 'src/a.ts');
    const broken = "export const n: number = 'x';\n";
    // Cold worker + 1ms budget: the checker cannot answer, the guard must not stall the write.
    expect((await guardPreWriteDiagnostics(ctx, abs, '', broken, 1)).blocking).toEqual([]);
    await diagnoseInMemory(ctx, abs, '', 'export const warm = 1;\n', 60_000);
    const warm = await guardPreWriteDiagnostics(ctx, abs, '', broken);
    expect(warm.blocking.length).toBeGreaterThan(0);
  }, 90_000);

  it('bounds the rejection payload even with very long lines', async () => {
    const long = `export const pad = '${'x'.repeat(500)}';\n`;
    const content = `${long.repeat(6)}export const n: number = 'x';\n`;
    const { ctx } = await tsRepo({ 'src/a.ts': 'export const n: number = 1;\n' });
    const r = await writeFileTool.run({ path: 'src/a.ts', content }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content.length).toBeLessThanOrEqual(MAX_GUARD_CHARS);
  }, 90_000);

  it('is a no-op in a sandbox and for non-code files', async () => {
    const { root, ctx } = await tsRepo({ 'src/a.ts': 'export const n: number = 1;\n' });
    const sandboxed = await toolContext(root, {
      exec: () => Promise.reject(new Error('sandbox must not run')),
    });
    const r = await writeFileTool.run(
      { path: 'src/a.ts', content: "export const n: number = 'x';\n" },
      sandboxed,
    );
    expect(r.isError).toBeUndefined();
    expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toBe("export const n: number = 'x';\n");
    const md = await writeFileTool.run({ path: 'notes.md', content: '# hi\n' }, ctx);
    expect(md.isError).toBeUndefined();
  }, 90_000);
});
