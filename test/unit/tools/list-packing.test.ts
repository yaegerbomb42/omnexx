import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIST_BUDGET_CHARS, listTree } from '../../../src/tools/list.js';
import { tempDir } from '../../support/tmp.js';

/** Parse a packed listing and check shown + elided = summary total. */
function assertElisionIntegrity(out: string): { total: number; shown: number } {
  const lines = out.split('\n');
  const summary = /^(\d+) files in (\d+) dirs/.exec(lines[0] ?? '');
  expect(summary, 'summary line').not.toBeNull();
  const total = Number(summary?.[1]);
  let accounted = 0;
  let shown = 0;
  for (const line of lines.slice(1)) {
    const more = /… \+(\d+) more files in/.exec(line);
    if (more) {
      accounted += Number(more[1]);
      continue;
    }
    const dirs = /… \+(\d+) dirs \((\d+) files\) not shown/.exec(line);
    if (dirs) {
      accounted += Number(dirs[2]);
      continue;
    }
    if (line.includes('/ (')) continue; // dir header or collapsed line
    if (/^\s*\S+(?: \d+L| \d+B| \d+K| \d+\.\d+M)?$/.test(line)) {
      accounted++;
      shown++;
    }
  }
  expect(accounted, 'shown + elided = total').toBe(total);
  return { total, shown };
}

describe('list packing', () => {
  it('packs a huge tree under budget with exact elision and collapsed counts', async () => {
    const root = await tempDir();
    for (const dir of ['alpha', 'beta', 'gamma']) {
      await mkdir(join(root, dir), { recursive: true });
      for (let i = 0; i < 200; i++) {
        await writeFile(join(root, dir, `file-${String(i).padStart(3, '0')}.ts`), 'x\n');
      }
    }
    await mkdir(join(root, 'node_modules/pkg-a'), { recursive: true });
    await mkdir(join(root, 'node_modules/pkg-b'), { recursive: true });
    for (let i = 0; i < 300; i++)
      await writeFile(join(root, 'node_modules/pkg-a', `m${i}.js`), 'x\n');
    for (let i = 0; i < 200; i++)
      await writeFile(join(root, 'node_modules/pkg-b', `m${i}.js`), 'x\n');
    await writeFile(join(root, '.env'), 'K=1');

    const out = await listTree(root, root, 3);
    expect(out.length).toBeLessThanOrEqual(LIST_BUDGET_CHARS + 150);
    expect(out).toContain('600 files in 3 dirs (depth 3)');
    expect(out).toContain('node_modules/ (500 files, 1000B) collapsed');
    expect(out).not.toContain('.env');
    expect(out).toContain('… +160 more files in alpha');
    const { total, shown } = assertElisionIntegrity(out);
    expect(total).toBe(600);
    expect(shown).toBeGreaterThan(0);

    const legacy = await listTree(root, root, 3, { full: true });
    expect(out.length).toBeLessThan(legacy.length * 0.5);
  });

  it('annotates exact line counts; binary and oversize files get size only', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'three.ts'), 'a\nb\nc'); // no trailing newline: 3 lines
    await writeFile(join(root, 'empty.ts'), '');
    await writeFile(join(root, 'one.txt'), 'hello\n');
    await writeFile(join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await writeFile(join(root, 'big.dat'), Buffer.alloc(600 * 1024, 0x61));

    const out = await listTree(root, root, 1);
    expect(out).toContain('three.ts 3L');
    expect(out).toContain('empty.ts 0L');
    expect(out).toContain('one.txt 1L');
    expect(out).toContain('blob.bin 4B');
    expect(out).toContain('big.dat 600K');
    expect(out).not.toContain('blob.bin 4B 1L');
  });

  it('spends the budget on code-heaviest folders first', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'aaa-docs'), { recursive: true });
    await mkdir(join(root, 'zzz-code'), { recursive: true });
    for (let i = 0; i < 300; i++) {
      await writeFile(join(root, 'aaa-docs', `doc-${String(i).padStart(3, '0')}.md`), 'x\n');
    }
    for (let i = 0; i < 300; i++) {
      await writeFile(join(root, 'zzz-code', `mod-${String(i).padStart(3, '0')}.ts`), 'x\n');
    }
    const out = await listTree(root, root, 2);
    const codeAt = out.indexOf('zzz-code/');
    const docsAt = out.indexOf('aaa-docs/');
    expect(codeAt).toBeGreaterThan(-1);
    expect(docsAt).toBeGreaterThan(codeAt);
    assertElisionIntegrity(out);
  });

  it('is deterministic: two runs are byte-identical', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src/deep'), { recursive: true });
    await writeFile(join(root, 'src/b.ts'), 'b\n');
    await writeFile(join(root, 'src/a.ts'), 'a\n');
    await writeFile(join(root, 'src/deep/c.ts'), 'c\n');
    const first = await listTree(root, root, 3);
    const second = await listTree(root, root, 3);
    expect(second).toBe(first);
    expect(first.indexOf('a.ts')).toBeLessThan(first.indexOf('b.ts'));
  });

  it('small subdir listing: packed beats legacy chars and annotates every file', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src/tools'), { recursive: true });
    for (let i = 0; i < 38; i++) {
      await writeFile(
        join(root, 'src/tools', `module-${String(i).padStart(2, '0')}.ts`),
        'line\n'.repeat(i + 1),
      );
    }
    const packed = await listTree(join(root, 'src/tools'), root, 1);
    const legacy = await listTree(join(root, 'src/tools'), root, 1, { full: true });
    expect(packed.length).toBeLessThanOrEqual(legacy.length);
    const fileLines = packed.split('\n').filter((l) => l.includes('.ts'));
    expect(fileLines).toHaveLength(38);
    for (const line of fileLines) expect(line).toMatch(/module-\d+\.ts \d+L$/);
    expect(packed).toContain('module-37.ts 38L');
  });

  it('repo src listing: packed is a fraction of legacy with full annotation', async () => {
    const root = process.cwd();
    const packed = await listTree(join(root, 'src'), root, 3);
    const legacy = await listTree(join(root, 'src'), root, 3, { full: true });
    expect(legacy.length).toBeGreaterThan(8000);
    expect(packed.length).toBeLessThanOrEqual(LIST_BUDGET_CHARS + 150);
    expect(packed.length).toBeLessThan(legacy.length * 0.35);
    const tsLines = packed.split('\n').filter((l) => /\.tsx? \d+L$/.test(l));
    expect(tsLines.length).toBeGreaterThan(20);
    assertElisionIntegrity(packed);
  });
});
