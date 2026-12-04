import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ContractGate } from '../../../src/core/contract.js';
import {
  applyPatchTool,
  commitPatchSet,
  parsePatch,
  type PatchIo,
} from '../../../src/tools/apply-patch.js';
import { multiEditTool } from '../../../src/tools/edit.js';
import { checkTsBatch, disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

async function repo(files: Record<string, string>): Promise<string> {
  const root = await tempDir();
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  }
  return root;
}

const read = (root: string, rel: string): Promise<string> => readFile(join(root, rel), 'utf8');

describe('parsePatch', () => {
  it('parses git-style multi-file diffs, creates, and timestamps', () => {
    const parsed = parsePatch(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        'index 1234567..89abcde 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        ' const c = 4;',
        '--- /dev/null\t2026-01-01',
        '+++ b/src/new.ts',
        '@@ -0,0 +1 @@',
        '+export const x = 1;',
        '',
      ].join('\n'),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.files).toHaveLength(2);
    expect(parsed.files[0]?.oldPath).toBe('src/a.ts');
    expect(parsed.files[0]?.hunks[0]?.lines.map((l) => l.kind)).toEqual([
      'context',
      'remove',
      'add',
      'context',
    ]);
    expect(parsed.files[1]?.oldPath).toBeNull();
    expect(parsed.files[1]?.newPath).toBe('src/new.ts');
  });

  it('rejects malformed diffs naming the offending patch line', () => {
    const bad = parsePatch('--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n?bogus\n');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('line 4');
    const truncated = parsePatch('--- a/x.ts\n+++ b/x.ts\n@@ -1,5 +1,5 @@\n only\n');
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) expect(truncated.error).toContain('truncated');
    const binary = parsePatch(
      'diff --git a/x.bin b/x.bin\nBinary files a/x.bin and b/x.bin differ\n',
    );
    expect(binary.ok).toBe(false);
    if (!binary.ok) expect(binary.error).toContain('binary');
  });

  it('refuses duplicate files and oversized patches', () => {
    const one = '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n';
    const dup = parsePatch(one + one);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toContain('more than one file patch');
    const many = Array.from(
      { length: 21 },
      (_, i) => `--- a/f${i}.ts\n+++ b/f${i}.ts\n@@ -1 +1 @@\n-a\n+b\n`,
    ).join('');
    const capped = parsePatch(many);
    expect(capped.ok).toBe(false);
    if (!capped.ok) expect(capped.error).toContain('20 files');
  });
});

describe('apply_patch', () => {
  it('applies a multi-file patch in one call and reports per-file lines', async () => {
    const root = await repo({
      'src/a.ts': 'export const a = 1;\nexport const b = 2;\n',
      'src/b.ts': 'export const c = 3;\n',
    });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          'diff --git a/src/a.ts b/src/a.ts',
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -1,2 +1,2 @@',
          ' export const a = 1;',
          '-export const b = 2;',
          '+export const b = 20;',
          'diff --git a/src/b.ts b/src/b.ts',
          '--- a/src/b.ts',
          '+++ b/src/b.ts',
          '@@ -1 +1,2 @@',
          ' export const c = 3;',
          '+export const d = 4;',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('applied patch: 2 file(s) changed, 2 hunk(s) (+2/−1)');
    expect(out.content).toContain('src/a.ts: 1 hunk (+1/−1)');
    expect(out.content).toContain('src/b.ts: 1 hunk (+1/−0)');
    expect(await read(root, 'src/a.ts')).toBe('export const a = 1;\nexport const b = 20;\n');
    expect(await read(root, 'src/b.ts')).toBe('export const c = 3;\nexport const d = 4;\n');
    expect(ctx.edited).toContain('src/a.ts');
  });

  it('tolerates line drift and reports the offset', async () => {
    const filler = Array.from({ length: 6 }, (_, i) => `// filler ${i}`).join('\n');
    const root = await repo({
      'src/a.ts': `${filler}\nexport const a = 1;\nexport const b = 2;\n`,
    });
    const ctx = await toolContext(root);
    // The patch was authored against the file without the filler: positions are off by 6.
    const out = await applyPatchTool.run(
      {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n export const a = 1;\n-export const b = 2;\n+export const b = 20;\n',
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('hunk 1 offset +6');
    expect(await read(root, 'src/a.ts')).toContain('export const b = 20;');
  });

  it('matches context ignoring whitespace drift', async () => {
    const root = await repo({ 'src/a.ts': 'export function f() {\n        return 1;\n}\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n export function f() {\n-  return 1;\n+  return 2;\n }\n',
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('matched ignoring whitespace');
    expect(await read(root, 'src/a.ts')).toBe('export function f() {\n  return 2;\n}\n');
  });

  it('detects already-applied hunks instead of failing', async () => {
    const root = await repo({ 'src/a.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
    const ctx = await toolContext(root);
    const patch =
      '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 20;\n const c = 3;\n';
    const first = await applyPatchTool.run({ patch }, ctx);
    expect(first.isError).toBeUndefined();
    const second = await applyPatchTool.run({ patch }, ctx);
    expect(second.isError).toBeUndefined();
    expect(second.content).toContain('already applied');
    expect(await read(root, 'src/a.ts')).toBe('const a = 1;\nconst b = 20;\nconst c = 3;\n');
  });

  it('fails with nearest-match context and writes nothing when context is absent', async () => {
    const root = await repo({
      'src/a.ts': 'export const a = 1;\nexport const b = 2;\n',
      'src/b.ts': 'export const c = 3;\n',
    });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -1,2 +1,2 @@',
          ' export const a = 1;',
          '-export const b = 2;',
          '+export const b = 20;',
          '--- a/src/b.ts',
          '+++ b/src/b.ts',
          '@@ -1 +1 @@',
          '-export const missing = 9;',
          '+export const missing = 10;',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('does not apply to src/b.ts');
    expect(out.content).toContain('expected_hash');
    // Atomicity: the good file was not written either.
    expect(await read(root, 'src/a.ts')).toBe('export const a = 1;\nexport const b = 2;\n');
    expect(await read(root, 'src/b.ts')).toBe('export const c = 3;\n');
  });

  it('refuses equidistant ambiguous context', async () => {
    const root = await repo({ 'src/a.ts': 'x\ny\na\nb\nx\ny\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      { patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -3,2 +3,2 @@\n x\n-y\n+z\n' },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('equidistant');
    expect(await read(root, 'src/a.ts')).toBe('x\ny\na\nb\nx\ny\n');
  });

  it('creates and deletes files in one patch', async () => {
    const root = await repo({ 'src/old.ts': 'export const old = 1;\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          '--- /dev/null',
          '+++ b/src/new.ts',
          '@@ -0,0 +1 @@',
          '+export const fresh = 1;',
          '--- a/src/old.ts',
          '+++ /dev/null',
          '@@ -1 +0,0 @@',
          '-export const old = 1;',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('src/new.ts: created');
    expect(out.content).toContain('src/old.ts: deleted');
    expect(await read(root, 'src/new.ts')).toBe('export const fresh = 1;\n');
    await expect(read(root, 'src/old.ts')).rejects.toThrow();
    // Re-applying is a no-op success.
    const again = await applyPatchTool.run(
      {
        patch:
          '--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+export const fresh = 1;\n--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const old = 1;\n',
      },
      ctx,
    );
    expect(again.isError).toBeUndefined();
    expect(again.content).toContain('already applied');
  });

  it('renames with hunks and copies', async () => {
    const root = await repo({
      'src/a.ts': 'export const a = 1;\nexport const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
    });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          'diff --git a/src/a.ts b/src/renamed.ts',
          'similarity index 80%',
          'rename from src/a.ts',
          'rename to src/renamed.ts',
          '--- a/src/a.ts',
          '+++ b/src/renamed.ts',
          '@@ -1,2 +1,2 @@',
          ' export const a = 1;',
          '-export const b = 2;',
          '+export const b = 20;',
          'diff --git a/src/c.ts b/src/c-copy.ts',
          'copy from src/c.ts',
          'copy to src/c-copy.ts',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('src/renamed.ts: renamed from src/a.ts');
    expect(out.content).toContain('src/c-copy.ts: copied from src/c.ts');
    expect(await read(root, 'src/renamed.ts')).toBe('export const a = 1;\nexport const b = 20;\n');
    await expect(read(root, 'src/a.ts')).rejects.toThrow();
    expect(await read(root, 'src/c.ts')).toBe('export const c = 3;\n');
    expect(await read(root, 'src/c-copy.ts')).toBe('export const c = 3;\n');
  });

  it('honors no-newline markers', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -1 +1 @@',
          '-export const a = 1;',
          '\\ No newline at end of file',
          '+export const a = 2;',
          '\\ No newline at end of file',
          '--- /dev/null',
          '+++ b/src/b.ts',
          '@@ -0,0 +1 @@',
          '+export const b = 2;',
          '\\ No newline at end of file',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(await read(root, 'src/a.ts')).toBe('export const a = 2;');
    expect(await read(root, 'src/b.ts')).toBe('export const b = 2;');
  });

  it('rejects a patch that introduces a syntax error', async () => {
    const root = await repo({ 'src/a.ts': 'export const a = 1;\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = ;\n',
      },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('Syntax error');
    expect(await read(root, 'src/a.ts')).toBe('export const a = 1;\n');
  });

  it('respects the contract gate', async () => {
    const root = await repo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
    });
    const gate = {
      validateEdit: (p: string) =>
        p === 'src/b.ts' ? { ok: false, error: 'outside contract targets' } : { ok: true },
    } as unknown as ContractGate;
    const ctx = await toolContext(root, { contractGate: gate });
    const out = await applyPatchTool.run(
      {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 10;\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-export const b = 2;\n+export const b = 20;\n',
      },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('outside contract targets');
    expect(await read(root, 'src/a.ts')).toBe('export const a = 1;\n');
  });

  it('rolls back completed writes when a later write fails', async () => {
    const root = await repo({ 'src/a.ts': 'before a\n', 'src/b.ts': 'before b\n' });
    const written: string[] = [];
    const io: PatchIo = {
      writeFile: async (abs, text) => {
        if (abs.endsWith('b.ts') && text === 'after b\n') throw new Error('ENOSPC');
        written.push(abs);
        await writeFile(abs, text);
      },
      rm: async () => undefined,
      mkdirp: async () => undefined,
    };
    const plans = [
      {
        display: 'src/a.ts',
        oldRel: 'src/a.ts',
        newRel: 'src/a.ts',
        copy: false,
        oldAbs: join(root, 'src/a.ts'),
        newAbs: join(root, 'src/a.ts'),
        before: 'before a\n',
        after: 'after a\n',
        unchanged: false,
        hunksApplied: 1,
        hunksAlready: 0,
        added: 1,
        removed: 1,
        notes: [],
      },
      {
        display: 'src/b.ts',
        oldRel: 'src/b.ts',
        newRel: 'src/b.ts',
        copy: false,
        oldAbs: join(root, 'src/b.ts'),
        newAbs: join(root, 'src/b.ts'),
        before: 'before b\n',
        after: 'after b\n',
        unchanged: false,
        hunksApplied: 1,
        hunksAlready: 0,
        added: 1,
        removed: 1,
        notes: [],
      },
    ];
    const result = await commitPatchSet(plans, io);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('rolled back');
    expect(await read(root, 'src/a.ts')).toBe('before a\n');
    expect(await read(root, 'src/b.ts')).toBe('before b\n');
  });
});

describe('apply_patch type checking', () => {
  async function tsRepo(files: Record<string, string>): Promise<string> {
    const root = await repo(files);
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(resolve('node_modules/typescript'), join(root, 'node_modules/typescript'));
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, moduleResolution: 'node', target: 'ES2022' },
        include: ['src/**/*'],
      }),
    );
    // Warm the batch worker so the tool's 3s budget measures checking, not worker startup.
    await checkTsBatch(root, [{ file: join(root, 'src/warm.ts'), before: '', after: '' }], 60_000);
    return root;
  }

  it('rejects a type-error patch pre-disk', async () => {
    const root = await tsRepo({ 'src/a.ts': 'export const n: number = 1;\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const n: number = 1;\n+export const n: number = "x";\n',
      },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('type error');
    expect(out.content).toContain('TS2322');
    expect(await read(root, 'src/a.ts')).toBe('export const n: number = 1;\n');
  }, 90_000);

  it('accepts a consistent cross-file change a per-file check would flag', async () => {
    const root = await tsRepo({
      'src/lib.ts': 'export function oldName(): number {\n  return 1;\n}\n',
      'src/use.ts': 'import { oldName } from "./lib";\nexport const v = oldName();\n',
    });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          '--- a/src/lib.ts',
          '+++ b/src/lib.ts',
          '@@ -1,3 +1,3 @@',
          '-export function oldName(): number {',
          '+export function newName(): number {',
          '   return 1;',
          ' }',
          '--- a/src/use.ts',
          '+++ b/src/use.ts',
          '@@ -1,2 +1,2 @@',
          '-import { oldName } from "./lib";',
          '-export const v = oldName();',
          '+import { newName } from "./lib";',
          '+export const v = newName();',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(await read(root, 'src/use.ts')).toContain('newName()');
  }, 90_000);

  it('accepts create-plus-import in one patch', async () => {
    const root = await tsRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch: [
          '--- /dev/null',
          '+++ b/src/added.ts',
          '@@ -0,0 +1 @@',
          '+export const added = 42;',
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -1 +1,3 @@',
          '+import { added } from "./added";',
          ' export const a = 1;',
          '+export const total = a + added;',
          '',
        ].join('\n'),
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).not.toContain('TS2307');
    expect(await read(root, 'src/a.ts')).toContain('a + added');
  }, 90_000);

  it('treats module-resolution errors as warnings, not blocks', async () => {
    const root = await tsRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const ctx = await toolContext(root);
    const out = await applyPatchTool.run(
      {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,3 @@\n+import { missing } from "./missing";\n export const a = 1;\n+export const b = missing;\n',
      },
      ctx,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('TS2307');
    expect(out.content).toContain('non-blocking');
  }, 90_000);
});

describe('apply_patch input economy', () => {
  // Four files, each with three look-alike functions; two changes per file whose
  // replaced blocks repeat across functions, so str_replace needs the signature
  // lines for uniqueness (sent twice: once in old_str, once in new_str).
  function fixtureFile(tag: string): {
    before: string[];
    changes: { at: number; add: string[] }[];
  } {
    const before: string[] = [];
    const changes: { at: number; add: string[] }[] = [];
    for (const name of ['alpha', 'beta', 'gamma']) {
      const sig = before.length;
      before.push(
        `export function ${name}${tag}(xs: number[]): number {`,
        '  const out: number[] = [];',
        '  for (const x of xs) {',
        '    if (x > 10) out.push(x);',
        '    if (x > 100) out.push(x * 2);',
        '  }',
        '  return out.length;',
        '}',
        '',
      );
      if (name !== 'alpha')
        changes.push({
          at: sig + 3,
          add: ['    if (x > 20) out.push(x);', '    if (x > 200) out.push(x * 2);'],
        });
    }
    return { before, changes };
  }

  it('one patch call carries fewer input chars than the equivalent multi_edit calls', async () => {
    const tags = ['A', 'B', 'C', 'D'];
    const files: Record<string, string> = {};
    const patchParts: string[] = [];
    const multiInputs: { path: string; edits: { old_str: string; new_str: string }[] }[] = [];
    const expected: Record<string, string> = {};

    for (const tag of tags) {
      const rel = `src/mod${tag}.ts`;
      const { before, changes } = fixtureFile(tag);
      files[rel] = before.join('\n');
      const after = [...before];
      for (const ch of [...changes].reverse()) after.splice(ch.at, 2, ...ch.add);
      expected[rel] = after.join('\n');

      patchParts.push(`diff --git a/${rel} b/${rel}`, `--- a/${rel}`, `+++ b/${rel}`);
      let delta = 0;
      for (const ch of changes) {
        const ctxBefore = before.slice(ch.at - 3, ch.at);
        const ctxAfter = before.slice(ch.at + 2, ch.at + 5);
        patchParts.push(
          `@@ -${ch.at - 2},${ctxBefore.length + 2 + ctxAfter.length} +${ch.at - 2 + delta},${ctxBefore.length + ch.add.length + ctxAfter.length} @@`,
          ...ctxBefore.map((l) => ` ${l}`),
          ...before.slice(ch.at, ch.at + 2).map((l) => `-${l}`),
          ...ch.add.map((l) => `+${l}`),
          ...ctxAfter.map((l) => ` ${l}`),
        );
        delta += ch.add.length - 2;
      }
      multiInputs.push({
        path: rel,
        edits: changes.map((ch) => ({
          old_str: [...before.slice(ch.at - 3, ch.at), ...before.slice(ch.at, ch.at + 2)].join(
            '\n',
          ),
          new_str: [...before.slice(ch.at - 3, ch.at), ...ch.add].join('\n'),
        })),
      });
    }
    const patch = patchParts.join('\n') + '\n';
    const patchChars = JSON.stringify({ patch }).length;
    const multiChars = multiInputs.reduce((n, input) => n + JSON.stringify(input).length, 0);

    // Both paths must land on identical trees.
    const patchRoot = await repo(files);
    const patchCtx = await toolContext(patchRoot);
    const patchOut = await applyPatchTool.run({ patch }, patchCtx);
    expect(patchOut.isError).toBeUndefined();

    const multiRoot = await repo(files);
    const multiCtx = await toolContext(multiRoot);
    for (const input of multiInputs) {
      const out = await multiEditTool.run(input, multiCtx);
      expect(out.isError).toBeUndefined();
    }
    for (const rel of Object.keys(files)) {
      expect(await read(patchRoot, rel)).toBe(expected[rel]);
      expect(await read(multiRoot, rel)).toBe(expected[rel]);
    }

    // 1 call vs 4, and the diff carries each context line once where str_replace
    // sends its uniqueness context twice.
    expect(multiInputs).toHaveLength(4);
    expect(
      patchChars,
      `patch input ${patchChars} chars vs multi_edit inputs ${multiChars} chars`,
    ).toBeLessThan(multiChars * 0.92);
  });
});
