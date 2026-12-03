import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  commitFileSet,
  multiEditTool,
  strReplaceTool,
  type FilePlan,
} from '../../../src/tools/edit.js';
import { diagnoseBatchInMemory, diagnoseInMemory } from '../../../src/tools/post-edit.js';
import { checkTs, checkTsBatch, disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

const CALC =
  'export function computeTotal(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n';
const caller = (name: string) =>
  [
    `import { computeTotal } from './calc';`,
    '',
    `export function ${name}Label(): string {`,
    `  return '${name}';`,
    '}',
    '',
    `export function ${name}Double(xs: number[]): number {`,
    '  return xs.length * 2;',
    '}',
    '',
    `export function ${name}(xs: number[]): number {`,
    '  return computeTotal(xs) * 2;',
    '}',
    '',
    `export function ${name}Triple(xs: number[]): number {`,
    '  return xs.length * 3;',
    '}',
    '',
  ].join('\n');

const RENAME_FILES: Record<string, string> = {
  'src/calc.ts': CALC,
  'src/a.ts': caller('aTotal'),
  'src/b.ts': caller('bTotal'),
  'src/c.ts': caller('cTotal'),
  'src/d.ts': caller('dTotal'),
  'src/e.ts': caller('eTotal'),
};

// calc.ts has one occurrence in the definition; each caller has two (import + call), so the
// rename needs two edits per caller file.
const RENAME_SET = [
  { path: 'src/calc.ts', old_str: 'function computeTotal', new_str: 'function sumItems' },
  ...['a', 'b', 'c', 'd', 'e'].flatMap((f) => [
    { path: `src/${f}.ts`, old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
    { path: `src/${f}.ts`, old_str: 'return computeTotal(xs)', new_str: 'return sumItems(xs)' },
  ]),
];

async function tsRepo(files: Record<string, string> = RENAME_FILES) {
  const root = await tempDir();
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, moduleResolution: 'node', target: 'ES2022' },
      include: ['src/**/*'],
    }),
  );
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return { root, ctx: await toolContext(root) };
}

async function readAll(
  root: string,
  files: Record<string, string>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of Object.keys(files)) out[p] = await readFile(join(root, p), 'utf8');
  return out;
}

/** Warm the batch checker worker for this root so tool-level type checks don't fail open cold. */
async function warmBatch(root: string) {
  const calc = join(root, 'src/calc.ts');
  const text = await readFile(calc, 'utf8').catch(() => CALC);
  await checkTsBatch(root, [{ file: calc, before: text, after: text }], 60_000);
  await checkTs(root, calc, text, text, 60_000);
}

describe('atomic multi-file edit', () => {
  it('renames across 6 files in one call, type-checked as a set', async () => {
    const { root, ctx } = await tsRepo();
    await warmBatch(root);
    const r = await multiEditTool.run({ path: 'src/calc.ts', edits: RENAME_SET }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(
      'edited 6 file(s) atomically (11 replacements, type-checked as a set)',
    );
    for (const p of Object.keys(RENAME_FILES)) {
      const text = await readFile(join(root, p), 'utf8');
      expect(text).toContain('sumItems');
      expect(text).not.toContain('computeTotal');
      expect(r.content).toContain(p);
    }
    expect(ctx.edited.size).toBe(6);
  }, 90_000);

  it('one atomic call vs six sequential calls: fewer chars, zero broken intermediates', async () => {
    // Sequential path (today): rename the definition first, then fix callers one by one.
    const seq = await tsRepo();
    await warmBatch(seq.root);
    let seqChars = 0;
    let brokenStates = 0;
    const calcAbs = join(seq.root, 'src/calc.ts');
    const calcBefore = await readFile(calcAbs, 'utf8');
    const defEdit = await strReplaceTool.run(
      { path: 'src/calc.ts', old_str: 'function computeTotal', new_str: 'function sumItems' },
      seq.ctx,
    );
    seqChars += defEdit.content.length;
    // After the definition-only edit the repo no longer type-checks: a broken intermediate.
    const calcAfter = await readFile(calcAbs, 'utf8');
    const midDiags = await diagnoseInMemory(seq.ctx, calcAbs, calcBefore, calcAfter, 60_000);
    if (midDiags.length) brokenStates++;
    for (const f of ['a', 'b', 'c', 'd', 'e']) {
      const r = await multiEditTool.run(
        {
          path: `src/${f}.ts`,
          edits: [
            { old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
            { old_str: 'return computeTotal(xs)', new_str: 'return sumItems(xs)' },
          ],
        },
        seq.ctx,
      );
      expect(r.isError).toBeFalsy();
      seqChars += r.content.length;
    }
    expect(brokenStates).toBeGreaterThanOrEqual(1);

    // Atomic path: one call, and the batch check proves the set consistent (per-file
    // diagnosis of the definition alone flags the importers the set already fixed).
    const atomic = await tsRepo();
    await warmBatch(atomic.root);
    const plans = Object.entries(RENAME_FILES).map(([p, before]) => ({
      abs: join(atomic.root, p),
      before,
      after: before.replaceAll('computeTotal', 'sumItems'),
    }));
    const batchDiags = await diagnoseBatchInMemory(atomic.ctx, plans, 60_000);
    expect(batchDiags).toEqual([]);
    const r = await multiEditTool.run({ path: 'src/calc.ts', edits: RENAME_SET }, atomic.ctx);
    expect(r.isError).toBeFalsy();
    console.log(
      `sequential: 6 calls, ${seqChars} chars; atomic: 1 call, ${r.content.length} chars`,
    );
    expect(r.content.length).toBeLessThan(seqChars * 0.65);
  }, 120_000);

  it('a missed call site blocks the set and names the file to add; nothing is written', async () => {
    const { root, ctx } = await tsRepo();
    await warmBatch(root);
    const before = await readAll(root, RENAME_FILES);
    const incomplete = RENAME_SET.filter((e) => e.path !== 'src/e.ts');
    const r = await multiEditTool.run({ path: 'src/calc.ts', edits: incomplete }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('nothing was written');
    expect(r.content).toContain('src/e.ts');
    expect(r.content).toContain('not in the edit set');
    expect(await readAll(root, RENAME_FILES)).toEqual(before);
    expect(ctx.edited.size).toBe(0);
  }, 90_000);

  it('a miss in one file rejects the set with candidates; every file stays byte-identical', async () => {
    const { root, ctx } = await tsRepo();
    const before = await readAll(root, RENAME_FILES);
    const edits = RENAME_SET.map((e) =>
      e.path === 'src/c.ts' && e.old_str.startsWith('return')
        ? { ...e, old_str: 'return computeTotal(ys)' }
        : e,
    );
    const r = await multiEditTool.run({ path: 'src/calc.ts', edits }, ctx);
    expect(r.isError).toBe(true);
    expect(r.miss).toBe(true);
    expect(r.content).toContain('nothing was written');
    expect(r.content).toContain('src/c.ts');
    expect(r.content).toContain('Would have changed (not written):');
    expect(r.content).toContain('src/a.ts');
    expect(await readAll(root, RENAME_FILES)).toEqual(before);
  }, 90_000);

  it('a syntax error in one file rejects the set; nothing is written', async () => {
    const { root, ctx } = await tsRepo();
    const before = await readAll(root, RENAME_FILES);
    const edits = RENAME_SET.map((e) =>
      e.path === 'src/calc.ts' ? { ...e, new_str: 'function sumItems(' } : e,
    );
    const r = await multiEditTool.run({ path: 'src/calc.ts', edits }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('nothing was written');
    expect(r.content).toContain('Syntax error');
    expect(await readAll(root, RENAME_FILES)).toEqual(before);
  }, 90_000);

  it('module-resolution errors warn but do not block', async () => {
    const { root, ctx } = await tsRepo({
      'src/calc.ts': CALC,
      'src/a.ts': caller('aTotal'),
    });
    await warmBatch(root);
    const r = await multiEditTool.run(
      {
        path: 'src/calc.ts',
        edits: [
          { path: 'src/calc.ts', old_str: 'function computeTotal', new_str: 'function sumItems' },
          { path: 'src/a.ts', old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
          { path: 'src/a.ts', old_str: 'return computeTotal(xs)', new_str: 'return sumItems(xs)' },
          {
            path: 'src/a.ts',
            old_str: "import { sumItems } from './calc';",
            new_str:
              "import { sumItems } from './calc';\nimport { helper } from './not-yet-created';\nexport { helper };",
          },
        ],
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('TS2307');
    expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toContain('not-yet-created');
  }, 90_000);

  it('an unchanged file in the set is reported, the rest commit', async () => {
    const { root, ctx } = await tsRepo({
      'src/calc.ts': CALC,
      'src/a.ts': caller('aTotal'),
      'src/b.ts': 'export const B = 1;\n',
    });
    await warmBatch(root);
    const r = await multiEditTool.run(
      {
        path: 'src/calc.ts',
        edits: [
          { path: 'src/calc.ts', old_str: 'function computeTotal', new_str: 'function sumItems' },
          { path: 'src/a.ts', old_str: 'import { computeTotal }', new_str: 'import { sumItems }' },
          { path: 'src/a.ts', old_str: 'return computeTotal(xs)', new_str: 'return sumItems(xs)' },
          { path: 'src/b.ts', old_str: 'export const B = 1;', new_str: 'export const B = 1;' },
        ],
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('edited 2 file(s) atomically');
    expect(r.content).toContain('src/b.ts (unchanged)');
    expect(await readFile(join(root, 'src/b.ts'), 'utf8')).toBe('export const B = 1;\n');
  }, 90_000);

  it('rejects sets spanning more than 12 files before touching disk', async () => {
    const { ctx } = await tsRepo({ 'src/calc.ts': CALC });
    const edits = Array.from({ length: 13 }, (_, i) => ({
      path: `src/f${i}.ts`,
      old_str: 'x',
      new_str: 'y',
    }));
    const r = await multiEditTool.run({ path: 'src/f0.ts', edits }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('at most 12 files per call');
  });

  it('single-file multi_edit keeps its exact result shape', async () => {
    const { ctx } = await tsRepo({ 'src/calc.ts': CALC });
    const r = await multiEditTool.run(
      { path: 'src/calc.ts', edits: [{ old_str: 'computeTotal', new_str: 'sumItems' }] },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/^edited src\/calc\.ts \(1 replacement\)/);
  });

  it('normalize flattens files:[{path, edits}] and preserves per-edit paths', () => {
    const norm = multiEditTool.normalize?.({
      files: [
        { path: 'src/a.ts', edits: [{ old_string: 'x', new_string: 'y' }] },
        { path: 'src/b.ts', edits: [{ old_str: 'p', new_str: 'q', path: 'src/b.ts' }] },
      ],
    }) as { path: string; edits: { path?: string; old_str: string }[] };
    expect(norm.path).toBe('src/a.ts');
    // The first file's per-edit paths equal the top-level path and are stripped as redundant;
    // the second file's are kept — that is what makes the set span files.
    expect(norm.edits).toEqual([
      { old_str: 'x', new_str: 'y' },
      { old_str: 'p', new_str: 'q', path: 'src/b.ts' },
    ]);
  });
});

describe('commitFileSet rollback', () => {
  const plans: FilePlan[] = [
    { path: 'src/a.ts', abs: '/repo/src/a.ts', before: 'a-before', after: 'a-after' },
    { path: 'src/b.ts', abs: '/repo/src/b.ts', before: 'b-before', after: 'b-after' },
    { path: 'src/c.ts', abs: '/repo/src/c.ts', before: 'c-before', after: 'c-after' },
  ];

  it('restores already-written files when a write fails mid-commit', async () => {
    const disk = new Map(plans.map((p) => [p.abs, p.before]));
    const io = {
      read: (abs: string) => Promise.resolve(disk.get(abs) ?? ''),
      write: (abs: string, text: string) => {
        if (abs.endsWith('b.ts') && text === 'b-after')
          return Promise.reject(new Error('EIO: simulated disk failure'));
        disk.set(abs, text);
        return Promise.resolve();
      },
    };
    const r = await commitFileSet(plans, io);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('writing src/b.ts failed');
      expect(r.error).toContain('rolled back 1 already-written file(s)');
    }
    expect(disk.get('/repo/src/a.ts')).toBe('a-before');
    expect(disk.get('/repo/src/b.ts')).toBe('b-before');
    expect(disk.get('/repo/src/c.ts')).toBe('c-before');
  });

  it('aborts before any write when a file changed on disk since validation', async () => {
    let writes = 0;
    const io = {
      read: (abs: string) =>
        Promise.resolve(
          abs.endsWith('b.ts')
            ? 'someone else edited this'
            : (plans.find((p) => p.abs === abs)?.before ?? ''),
        ),
      write: () => {
        writes++;
        return Promise.resolve();
      },
    };
    const r = await commitFileSet(plans, io);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('changed on disk');
    expect(writes).toBe(0);
  });
});
