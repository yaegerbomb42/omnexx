import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { _internal, outlineTool } from '../../../src/tools/outline.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

beforeEach(() => {
  _internal.resetReplay();
});

const A = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
const B = 'export function sub(a: number, b: number): number {\n  return a - b;\n}\n';
const C = 'export const PI = 3.14;\n';

async function repo(files: Record<string, string>) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return { root, ctx: await toolContext(root) };
}

describe('outline replay', () => {
  it('replays an unchanged file: 3 calls, 1 execution, marker on replays only', async () => {
    const { ctx } = await repo({ 'src/a.ts': A });
    const first = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    const second = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    const third = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    expect(first.content).not.toContain('[cached:');
    expect(second.content).toBe(`${first.content}\n[cached: file unchanged]`);
    expect(third.content).toBe(second.content);
    expect(_internal.executions()).toBe(1);
    expect(_internal.replayStats().hits).toBe(2);
  });

  it('re-executes after an edit and serves the new map', async () => {
    const { root, ctx } = await repo({ 'src/a.ts': A });
    await outlineTool.run({ path: 'src/a.ts' }, ctx);
    await writeFile(
      join(root, 'src/a.ts'),
      `${A}\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n`,
    );
    const after = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    expect(after.content).toContain('function mul');
    expect(after.content).not.toContain('[cached:');
    expect(_internal.executions()).toBe(2);
  });

  it('misses on a same-size edit (mtime is part of the fingerprint)', async () => {
    const { root, ctx } = await repo({ 'src/a.ts': A });
    await outlineTool.run({ path: 'src/a.ts' }, ctx);
    const renamed = A.replace('add', 'sum');
    expect(renamed.length).toBe(A.length);
    await writeFile(join(root, 'src/a.ts'), renamed);
    const later = new Date(Date.now() + 2_000);
    await utimes(join(root, 'src/a.ts'), later, later);
    const after = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    expect(after.content).toContain('function sum');
    expect(_internal.executions()).toBe(2);
  });

  it('paths mode replays per file: one edit re-executes one file', async () => {
    const { root, ctx } = await repo({ 'src/a.ts': A, 'src/b.ts': B, 'src/c.ts': C });
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    await outlineTool.run({ paths }, ctx);
    expect(_internal.executions()).toBe(3);
    await writeFile(
      join(root, 'src/b.ts'),
      `${B}\nexport function neg(a: number) {\n  return -a;\n}\n`,
    );
    const second = await outlineTool.run({ paths }, ctx);
    expect(_internal.executions()).toBe(4);
    expect(second.content).toContain('function neg');
    const sections = second.content.split('\n\n');
    expect(sections[0]).toContain('[cached: file unchanged]');
    expect(sections[1]).not.toContain('[cached:');
    expect(sections[2]).toContain('[cached: file unchanged]');
  });

  it('never caches errors: a missing file outlines once created', async () => {
    const { root, ctx } = await repo({});
    const missing = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    expect(missing.isError).toBe(true);
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.ts'), A);
    const created = await outlineTool.run({ path: 'src/a.ts' }, ctx);
    expect(created.isError).toBeFalsy();
    expect(created.content).toContain('function add');
    expect(_internal.executions()).toBe(1);
  });

  it('replays a directory disk slice until a file in it changes', async () => {
    const { root, ctx } = await repo({ 'src/a.ts': A, 'src/b.ts': B });
    const first = await outlineTool.run({ path: 'src' }, ctx);
    expect(_internal.executions()).toBe(2);
    const second = await outlineTool.run({ path: 'src' }, ctx);
    expect(second.content).toBe(`${first.content}\n[cached: directory unchanged]`);
    expect(_internal.executions()).toBe(2);
    await writeFile(join(root, 'src/c.ts'), C);
    const third = await outlineTool.run({ path: 'src' }, ctx);
    expect(third.content).toContain('src/c.ts');
    expect(third.content).not.toContain('[cached:');
    expect(_internal.executions()).toBe(5);
  });

  it('replays a stored codebase-map slice while codemap.json is unchanged', async () => {
    const { ctx } = await repo({ 'src/a.ts': A });
    const map = JSON.stringify({
      entries: [{ path: 'src/a.ts', lines: 3, symbols: ['function add'], purpose: 'math' }],
    });
    await writeFile(ctx.store.file('codemap.json'), map);
    const first = await outlineTool.run({ path: 'src' }, ctx);
    expect(first.content).toContain('src/a.ts (3) — math: function add');
    const second = await outlineTool.run({ path: 'src' }, ctx);
    expect(second.content).toBe(`${first.content}\n[cached: codebase map unchanged]`);
    expect(_internal.executions()).toBe(0);
    await writeFile(
      ctx.store.file('codemap.json'),
      JSON.stringify({ entries: [{ path: 'src/a.ts', lines: 9, symbols: [], purpose: 'grown' }] }),
    );
    const third = await outlineTool.run({ path: 'src' }, ctx);
    expect(third.content).toContain('src/a.ts (9) — grown');
    expect(third.content).not.toContain('[cached:');
  });

  it('replay latency is a stat, not a re-read + extraction', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 300; i++) {
      lines.push(`export function f${String(i)}(x: number): number {`, '  return x + 1;', '}', '');
    }
    const { ctx } = await repo({ 'src/big.ts': lines.join('\n') });
    const t0 = performance.now();
    await outlineTool.run({ path: 'src/big.ts' }, ctx);
    const freshMs = performance.now() - t0;
    let replayMs = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await outlineTool.run({ path: 'src/big.ts' }, ctx);
      replayMs = Math.min(replayMs, performance.now() - t);
    }
    expect(_internal.executions()).toBe(1);
    expect(replayMs).toBeLessThan(freshMs);
  });
});
