import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  argsHash,
  checkRepeat,
  createRepeatGuardState,
  fileFingerprint,
  MAX_REPEAT_ENTRIES,
  recordRepeatFailure,
  summarizeFailure,
} from '../../../src/guard/repeat-failure.js';
import { multiEditTool, strReplaceTool, writeFileTool } from '../../../src/tools/edit.js';
import { replaceLinesTool } from '../../../src/tools/replace-lines.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

async function repo(files: Record<string, string>) {
  const root = await tempDir();
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), text);
  }
  return { root, ctx: await toolContext(root) };
}

/** One long function: a miss against it returns a multi-thousand-char closest-region payload. */
function longFunction(): string {
  const lines = ['export function computeTotals(rows: Row[]): Totals {'];
  for (let i = 0; i < 28; i++) {
    lines.push(`  const partial${i} = rows.reduce((acc, row) => acc + row.amount * ${i + 2}, 0);`);
  }
  lines.push('  return { total: partial0, count: rows.length };');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

/** The whole function with one wrong constant: a miss whose closest-region payload is large. */
const MISS_OLD = longFunction().replace('row.amount * 2', 'row.amount * 999').trimEnd();

describe('repeat-failure guard: str_replace', () => {
  it('short-circuits the identical retry: 1 full run, compact note, escalation at 3', async () => {
    const text = longFunction();
    const { root, ctx } = await repo({ 'src/totals.ts': text });
    const args = { path: 'src/totals.ts', old_str: MISS_OLD, new_str: 'nope' };

    const first = await strReplaceTool.run(args, ctx);
    expect(first.isError).toBe(true);
    expect(first.miss).toBe(true);
    // First failure is the untouched full payload.
    expect(first.content.startsWith('miss: true\n')).toBe(true);
    expect(first.content).toMatch(/replace_lines can use expected_hash/);
    expect(first.content.length).toBeGreaterThan(1_500);

    const second = await strReplaceTool.run(args, ctx);
    expect(second.isError).toBe(true);
    expect(second.miss).toBe(true);
    expect(second.content).toMatch(/repeated failure/);
    expect(second.content).toMatch(/attempt 2/);
    expect(second.content).toMatch(/did not match/); // summary of the prior failure
    expect(second.content).toMatch(/closest lines shown in the previous result/);
    // The repeat costs a fraction of the full payload.
    expect(second.content.length).toBeLessThanOrEqual(first.content.length * 0.4);

    const third = await strReplaceTool.run(args, ctx);
    expect(third.content).toMatch(/attempt 3/);
    expect(third.content).toMatch(/Stop retrying this edit/);
    expect(third.content).toMatch(/outline src\/totals\.ts/);

    // Only the first call executed the full path.
    expect(ctx.repeatGuard?.fullRuns).toBe(1);
    expect(ctx.repeatGuard?.shortCircuits).toBe(2);
    expect(await readFile(join(root, 'src/totals.ts'), 'utf8')).toBe(text);
  });

  it('resets when the file changes externally', async () => {
    const text = longFunction();
    const { root, ctx } = await repo({ 'src/totals.ts': text });
    const args = { path: 'src/totals.ts', old_str: MISS_OLD, new_str: 'nope' };
    await strReplaceTool.run(args, ctx);
    const repeat = await strReplaceTool.run(args, ctx);
    expect(repeat.content).toMatch(/repeated failure/);

    // An external change (user edit, another process) must not be masked by the guard.
    await writeFile(join(root, 'src/totals.ts'), `${text}// touched\n`);
    const after = await strReplaceTool.run(args, ctx);
    expect(after.content.startsWith('miss: true\n')).toBe(true);
    expect(ctx.repeatGuard?.fullRuns).toBe(2);
  });

  it('resets on a successful edit to the same file, even a no-op write', async () => {
    const text = longFunction();
    const { ctx } = await repo({ 'src/totals.ts': text });
    const args = { path: 'src/totals.ts', old_str: MISS_OLD, new_str: 'nope' };
    await strReplaceTool.run(args, ctx);
    expect((await strReplaceTool.run(args, ctx)).content).toMatch(/repeated failure/);

    // A successful edit that leaves the bytes identical still counts as progress: the
    // fingerprint alone would not reset, the success hook must.
    const noop = await strReplaceTool.run(
      { path: 'src/totals.ts', old_str: 'count: rows.length', new_str: 'count: rows.length' },
      ctx,
    );
    expect(noop.isError).toBeUndefined();
    const after = await strReplaceTool.run(args, ctx);
    expect(after.content.startsWith('miss: true\n')).toBe(true);
  });

  it('does not reset when a different file is edited (per-file precision)', async () => {
    const text = longFunction();
    const { ctx } = await repo({ 'src/totals.ts': text, 'src/other.ts': 'export const x = 1;\n' });
    const args = { path: 'src/totals.ts', old_str: MISS_OLD, new_str: 'nope' };
    await strReplaceTool.run(args, ctx);

    const other = await strReplaceTool.run(
      { path: 'src/other.ts', old_str: 'x = 1', new_str: 'x = 2' },
      ctx,
    );
    expect(other.isError).toBeUndefined();

    // The loop-level cache clears on any successful mutation and would re-run this at full
    // price; the tool-layer guard is per file, so the repeat still short-circuits.
    const repeat = await strReplaceTool.run(args, ctx);
    expect(repeat.content).toMatch(/repeated failure/);
    expect(ctx.repeatGuard?.fullRuns).toBe(2); // totals miss + other.ts success, no totals re-run
  });

  it('collides path spellings (./src/x vs src/x) and distinguishes changed args', async () => {
    const text = longFunction();
    const { ctx } = await repo({ 'src/totals.ts': text });
    await strReplaceTool.run({ path: 'src/totals.ts', old_str: MISS_OLD, new_str: 'nope' }, ctx);
    const spelled = await strReplaceTool.run(
      { path: './src/totals.ts', old_str: MISS_OLD, new_str: 'nope' },
      ctx,
    );
    expect(spelled.content).toMatch(/repeated failure/);

    const changed = await strReplaceTool.run(
      { path: 'src/totals.ts', old_str: MISS_OLD.replace('999', '998'), new_str: 'nope' },
      ctx,
    );
    expect(changed.content.startsWith('miss: true\n')).toBe(true);
  });

  it('guards multi_edit failures under their own tool name', async () => {
    const text = longFunction();
    const { ctx } = await repo({ 'src/totals.ts': text });
    const args = {
      path: 'src/totals.ts',
      edits: [
        { old_str: 'count: rows.length', new_str: 'count: rows.length' },
        { old_str: MISS_OLD, new_str: 'nope' },
      ],
    };
    const first = await multiEditTool.run(args, ctx);
    expect(first.isError).toBe(true);
    const second = await multiEditTool.run(args, ctx);
    expect(second.content).toMatch(/this exact multi_edit call/);
    expect(ctx.repeatGuard?.fullRuns).toBe(1);
  });
});

describe('repeat-failure guard: write_file and replace_lines', () => {
  it('short-circuits an identical syntax-failing write; fixed content succeeds', async () => {
    const { root, ctx } = await repo({ 'src/keep.ts': 'export const k = 1;\n' });
    const broken = 'export const n: number = ;\n';
    const first = await writeFileTool.run({ path: 'src/new.ts', content: broken }, ctx);
    expect(first.isError).toBe(true);

    const second = await writeFileTool.run({ path: 'src/new.ts', content: broken }, ctx);
    expect(second.isError).toBe(true);
    expect(second.content).toMatch(/this exact write_file call/);
    expect(second.content).toMatch(/fix the reported problem in the content/);
    expect(ctx.repeatGuard?.fullRuns).toBe(1);
    await expect(readFile(join(root, 'src/new.ts'), 'utf8')).rejects.toThrow();

    const fixed = await writeFileTool.run(
      { path: 'src/new.ts', content: 'export const n: number = 1;\n' },
      ctx,
    );
    expect(fixed.isError).toBeUndefined();
    expect(await readFile(join(root, 'src/new.ts'), 'utf8')).toContain('= 1;');
  });

  it('short-circuits an identical stale replace_lines call', async () => {
    const text = 'alpha\nbeta\ngamma\n';
    const { ctx } = await repo({ 'a.txt': text });
    const args = { path: 'a.txt', start: 2, end: 2, expected_hash: 'k3pq', new_text: 'BETA' };
    const first = await replaceLinesTool.run(args, ctx);
    expect(first.isError).toBe(true);
    const second = await replaceLinesTool.run(args, ctx);
    expect(second.content).toMatch(/this exact replace_lines call/);
    expect(second.content).toMatch(/anchors: true/);
    expect(ctx.repeatGuard?.fullRuns).toBe(1);
  });
});

describe('repeat-failure guard: units', () => {
  it('summarizeFailure skips the miss tag and clips', () => {
    expect(summarizeFailure('miss: true\nedit 1: old_str did not match\nbody')).toBe(
      'edit 1: old_str did not match',
    );
    expect(summarizeFailure('x'.repeat(400)).length).toBeLessThanOrEqual(160);
  });

  it('argsHash is key-order independent; fingerprints are content-exact', () => {
    expect(argsHash({ a: 1, b: [2, 3] })).toBe(argsHash({ b: [2, 3], a: 1 }));
    expect(argsHash({ a: 1 })).not.toBe(argsHash({ a: 2 }));
    expect(fileFingerprint('same')).toBe(fileFingerprint('same'));
    expect(fileFingerprint('same')).not.toBe(fileFingerprint('same '));
  });

  it('bounds entries and stays inert when disabled', () => {
    const state = createRepeatGuardState();
    for (let i = 0; i < MAX_REPEAT_ENTRIES + 10; i++) {
      recordRepeatFailure(state, 'str_replace', `/r/f${i}.ts`, argsHash(i), 'fp', 'boom', false);
    }
    expect(state.entries.size).toBeLessThanOrEqual(MAX_REPEAT_ENTRIES);

    state.disabled = true;
    const hash = argsHash('x');
    recordRepeatFailure(state, 'str_replace', '/r/a.ts', hash, 'fp', 'boom', false);
    expect(checkRepeat(state, 'str_replace', '/r/a.ts', hash, 'fp', 'a.ts')).toBeUndefined();
  });
});
