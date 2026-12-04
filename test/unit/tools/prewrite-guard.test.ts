import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  multiEditTool,
  runCandidateTournament,
  strReplaceTool,
  writeFileTool,
} from '../../../src/tools/edit.js';
import {
  diagnosisCacheStats,
  GUARD_MAX_CHARS,
  resetDiagnosisCache,
} from '../../../src/tools/post-edit.js';
import { replaceLinesTool } from '../../../src/tools/replace-lines.js';
import { checkTs, disposeCheckers } from '../../../src/tools/ts-check.js';
import type { ToolContext } from '../../../src/tools/types.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

beforeEach(() => {
  resetDiagnosisCache();
});

/** A fresh TS repo per test (tempDir cleans up after each test), checker warmed. */
async function repo(): Promise<{ root: string; ctx: ToolContext }> {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, moduleResolution: 'node', target: 'ES2022' },
      include: ['src/**/*'],
    }),
  );
  await writeFile(join(root, 'src/warm.ts'), 'export const warm: number = 1;\n');
  // Warm the TS worker so the guard's 1.5s diagnosis budget is never why a test passes.
  const warm = await checkTs(
    root,
    join(root, 'src/warm.ts'),
    'export const warm: number = 1;\n',
    'export const warm: number = 2;\n',
    60_000,
  );
  expect(warm).not.toBeNull();
  return { root, ctx: await toolContext(root) };
}

async function put(root: string, path: string, text: string): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), text);
}

function disk(root: string, path: string): Promise<string> {
  return readFile(join(root, path), 'utf8');
}

describe('pre-write diagnostic guard', () => {
  it('rejects a type-breaking str_replace pre-disk with an actionable, compact result', async () => {
    const { root, ctx } = await repo();
    const original = 'export const n: number = 1;\n';
    await put(root, 'src/break.ts', original);
    const r = await strReplaceTool.run(
      { path: 'src/break.ts', old_str: '1;', new_str: "'x';" },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('TS2322');
    expect(r.content).toContain('unchanged on disk');
    // Actionable in the same turn: location, expected/actual (in the message), and the source line.
    expect(r.content).toContain('line 1');
    expect(r.content).toContain("Type 'string' is not assignable to type 'number'");
    expect(r.content).toContain("export const n: number = 'x';");
    // Measured signal: the whole rejection is cheaper than one write+verify round-trip.
    expect(r.content.length).toBeLessThan(GUARD_MAX_CHARS);
    // Disk is byte-identical and the file never entered the edited set: zero broken-state turns.
    expect(await disk(root, 'src/break.ts')).toBe(original);
    expect(ctx.edited.has('src/break.ts')).toBe(false);
  }, 90_000);

  it('writes a clean edit exactly as before', async () => {
    const { root, ctx } = await repo();
    await put(root, 'src/clean.ts', 'export const n: number = 1;\n');
    const r = await strReplaceTool.run({ path: 'src/clean.ts', old_str: '1;', new_str: '2;' }, ctx);
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/^edited src\/clean\.ts \(1 replacement\)/);
    expect(await disk(root, 'src/clean.ts')).toBe('export const n: number = 2;\n');
  }, 90_000);

  it('keeps files with pre-existing errors editable when the edit adds none', async () => {
    const { root, ctx } = await repo();
    const original = "export const bad: number = 'x';\nexport const ok = 1;\n";
    await put(root, 'src/preexisting.ts', original);
    const r = await strReplaceTool.run(
      { path: 'src/preexisting.ts', old_str: 'ok = 1', new_str: 'ok = 2' },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(await disk(root, 'src/preexisting.ts')).toBe(original.replace('ok = 1', 'ok = 2'));
  }, 90_000);

  it('rejects when an edit adds a second error and reports only the new one', async () => {
    const { root, ctx } = await repo();
    const original = "export const a: number = 'x';\nexport const b: string = 'y';\n";
    await put(root, 'src/second.ts', original);
    const r = await strReplaceTool.run(
      { path: 'src/second.ts', old_str: "b: string = 'y'", new_str: 'b: string = 3' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Type 'number' is not assignable to type 'string'");
    expect(r.content).not.toContain("Type 'string' is not assignable to type 'number'");
    expect(await disk(root, 'src/second.ts')).toBe(original);
  }, 90_000);

  it('rejects a multi_edit atomically when one sub-edit breaks types', async () => {
    const { root, ctx } = await repo();
    const original = 'export const n: number = 1;\nexport const s: string = "a";\n';
    await put(root, 'src/multi.ts', original);
    const r = await multiEditTool.run(
      {
        path: 'src/multi.ts',
        edits: [
          { old_str: 'n: number = 1', new_str: 'n: number = 2' },
          { old_str: 's: string = "a"', new_str: 's: string = 3' },
        ],
      },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('TS2322');
    // Neither sub-edit landed.
    expect(await disk(root, 'src/multi.ts')).toBe(original);
  }, 90_000);

  it('rejects a type-breaking replace_lines pre-disk', async () => {
    const { root, ctx } = await repo();
    const original = 'export const n: number = 1;\n';
    await put(root, 'src/lines.ts', original);
    const r = await replaceLinesTool.run(
      { path: 'src/lines.ts', start: 1, end: 1, new_text: "export const n: number = 'x';" },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('TS2322');
    expect(await disk(root, 'src/lines.ts')).toBe(original);
  }, 90_000);

  it('rejects a type-breaking write_file overwrite; new files keep creation order', async () => {
    const { root, ctx } = await repo();
    const original = 'export const n: number = 1;\n';
    await put(root, 'src/overwrite.ts', original);
    const bad = await writeFileTool.run(
      { path: 'src/overwrite.ts', content: "export const n: number = 'x';\n" },
      ctx,
    );
    expect(bad.isError).toBe(true);
    expect(await disk(root, 'src/overwrite.ts')).toBe(original);

    const fresh = await writeFileTool.run(
      { path: 'src/fresh.ts', content: "export const n: number = 'x';\n" },
      ctx,
    );
    expect(fresh.isError).toBe(true);
    await expect(disk(root, 'src/fresh.ts')).rejects.toThrow();

    // Only an unresolved import (module not created yet) must not block creation order.
    const ordered = await writeFileTool.run(
      {
        path: 'src/ordered.ts',
        content: 'import { later } from "./later";\nexport const v: number = later;\n',
      },
      ctx,
    );
    expect(ordered.isError).toBeUndefined();
    expect(await disk(root, 'src/ordered.ts')).toContain('later');
  }, 90_000);

  it('rejects an edit that breaks a reverse importer, naming the importer', async () => {
    const { root, ctx } = await repo();
    await put(root, 'src/types.ts', 'export interface User { id: number; name: string; }\n');
    await put(
      root,
      'src/consumer.ts',
      'import { User } from "./types";\nexport function getName(u: User): string { return u.name; }\n',
    );
    const original = await disk(root, 'src/types.ts');
    const r = await strReplaceTool.run(
      { path: 'src/types.ts', old_str: '; name: string;', new_str: ';' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('consumer.ts');
    expect(r.content).toContain('TS2339');
    expect(await disk(root, 'src/types.ts')).toBe(original);
  }, 90_000);

  it('reuses the cached baseline on the rejection-retry loop and invalidates on write', async () => {
    const { root, ctx } = await repo();
    const original = 'export const n: number = 1;\n';
    await put(root, 'src/cache.ts', original);
    const bad = { path: 'src/cache.ts', old_str: '1;', new_str: "'x';" };
    const first = await strReplaceTool.run(bad, ctx);
    expect(first.isError).toBe(true);
    expect(diagnosisCacheStats().misses).toBeGreaterThanOrEqual(1);
    expect(diagnosisCacheStats().hits).toBe(0);

    // Same unchanged file, same breaking edit: baseline comes from cache (one LS pass saved).
    const retry = await strReplaceTool.run(bad, ctx);
    expect(retry.isError).toBe(true);
    expect(diagnosisCacheStats().hits).toBeGreaterThanOrEqual(1);

    // A successful write invalidates: the next diagnosis recomputes its baseline.
    const clean = await strReplaceTool.run(
      { path: 'src/cache.ts', old_str: '1;', new_str: '2;' },
      ctx,
    );
    expect(clean.isError).toBeUndefined();
    const missesBefore = diagnosisCacheStats().misses;
    const after = await strReplaceTool.run(
      { path: 'src/cache.ts', old_str: '2;', new_str: "'y';" },
      ctx,
    );
    expect(after.isError).toBe(true);
    expect(diagnosisCacheStats().misses).toBeGreaterThan(missesBefore);
  }, 90_000);

  it('tournament picks the clean candidate and writes nothing when all break', async () => {
    const { root, ctx } = await repo();
    const original = 'export const n: number = 1;\n';
    await put(root, 'src/tourney.ts', original);
    const win = await runCandidateTournament(
      'src/tourney.ts',
      [
        { id: 'bad', edits: [{ old_str: '1;', new_str: "'x';" }] },
        { id: 'good', edits: [{ old_str: '1;', new_str: '2;' }] },
      ],
      ctx,
    );
    expect(win.winnerId).toBe('good');
    expect(await disk(root, 'src/tourney.ts')).toBe('export const n: number = 2;\n');

    await put(root, 'src/tourney.ts', original);
    const none = await runCandidateTournament(
      'src/tourney.ts',
      [
        { id: 'bad1', edits: [{ old_str: '1;', new_str: "'x';" }] },
        { id: 'bad2', edits: [{ old_str: 'number', new_str: 'string' }] },
      ],
      ctx,
    );
    expect(none.winnerId).toBe('none');
    expect(none.output.isError).toBe(true);
    expect(await disk(root, 'src/tourney.ts')).toBe(original);
  }, 90_000);
});
