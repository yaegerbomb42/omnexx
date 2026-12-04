import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  multiEditTool,
  runCandidateTournament,
  strReplaceTool,
  writeFileTool,
} from '../../../src/tools/edit.js';
import { renderAnchoredSnippet, renderEditDigest } from '../../../src/tools/post-edit.js';
import { disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

function bigFile(lines: number): string {
  const out: string[] = [];
  for (let i = 1; i <= lines; i++) {
    if (i % 25 === 1) out.push(`export function fn${i}(input: number): number {`);
    else if (i % 25 === 0) out.push('}');
    else out.push(`  const v${i} = input + ${i}; // compute step ${i} of the pipeline`);
  }
  return out.join('\n') + '\n';
}

async function repo(files: Record<string, string>) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return { root, ctx: await toolContext(root) };
}

const snippetRows = (content: string): number =>
  content.split('\n').filter((l) => /^ *[> ]\s*\d+ \| /.test(l)).length;
const anchoredRows = (content: string): string[] =>
  content.split('\n').filter((l) => /^\s*\d+ [a-z2-9]{2} /.test(l));

describe('edit-result digest', () => {
  it('small edit: span+verdict only, at least 60% smaller than the old snippet echo', async () => {
    const text = bigFile(200);
    const { root, ctx } = await repo({ 'src/big.ts': text });
    const r = await strReplaceTool.run(
      {
        path: 'src/big.ts',
        old_str: '  const v52 = input + 52; // compute step 52 of the pipeline',
        new_str: '  const v52 = input * 2 + 52; // compute step 52 of the pipeline',
      },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain(
      'edited src/big.ts (1 replacement): lines 52-52 (was 52-52), +1/-1',
    );
    expect(r.content.length).toBeLessThanOrEqual(300);
    expect(snippetRows(r.content)).toBe(0);
    // Legacy rendering: header + 10-line anchored echo of the post-edit file.
    const finalText = await readFile(join(root, 'src/big.ts'), 'utf8');
    const legacy = `edited src/big.ts (1 replacement)\n\n${renderAnchoredSnippet(finalText, 52, 10)}`;
    expect(r.content.length).toBeLessThanOrEqual(legacy.length * 0.4);
  });

  it('medium edit: 23-line replacement reports its exact span', async () => {
    const text = bigFile(200);
    const { ctx } = await repo({ 'src/big.ts': text });
    const lines = text.split('\n');
    const oldStr = lines.slice(101, 124).join('\n');
    const newStr = Array.from(
      { length: 23 },
      (_, i) => `  const w${i} = transform(input, ${i});`,
    ).join('\n');
    const r = await strReplaceTool.run(
      { path: 'src/big.ts', old_str: oldStr, new_str: newStr },
      ctx,
    );
    expect(r.content).toContain('lines 102-124 (was 102-124), +23/-23');
    expect(r.content.length).toBeLessThanOrEqual(300);
  });

  it('multi_edit: spans are in final coordinates after earlier edits shift lines', async () => {
    const text = bigFile(200);
    const { root, ctx } = await repo({ 'src/big.ts': text });
    const r = await multiEditTool.run(
      {
        path: 'src/big.ts',
        edits: [
          // +2 net lines at line 10
          {
            old_str: '  const v10 = input + 10; // compute step 10 of the pipeline',
            new_str:
              '  const v10a = input + 10;\n  const v10b = input + 11;\n  const v10 = v10a + v10b;',
          },
          // originally line 40 -> final line 42
          {
            old_str: '  const v40 = input + 40; // compute step 40 of the pipeline',
            new_str: '  const v40 = input - 40; // compute step 40 of the pipeline',
          },
          // originally lines 80-82 -> final 82-84, replaced by 1 line (-2 net)
          {
            old_str: [
              '  const v80 = input + 80; // compute step 80 of the pipeline',
              '  const v81 = input + 81; // compute step 81 of the pipeline',
              '  const v82 = input + 82; // compute step 82 of the pipeline',
            ].join('\n'),
            new_str: '  const v80 = input * 80;',
          },
          // originally line 120 -> final 120 (+2 -2)
          {
            old_str: '  const v120 = input + 120; // compute step 120 of the pipeline',
            new_str: '  const v120 = input - 120; // compute step 120 of the pipeline',
          },
          {
            old_str: '  const v160 = input + 160; // compute step 160 of the pipeline',
            new_str: '  const v160 = input - 160; // compute step 160 of the pipeline',
          },
        ],
      },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain('1. lines 10-12 (was 10-10), +3/-1');
    expect(r.content).toContain('2. lines 42-42 (was 40-40), +1/-1');
    expect(r.content).toContain('3. lines 82-82 (was 80-82), +1/-3');
    expect(r.content).toContain('4. lines 120-120 (was 120-120), +1/-1');
    expect(r.content).toContain('5. lines 160-160 (was 160-160), +1/-1');
    expect(r.content.length).toBeLessThanOrEqual(600);
    const finalLines = (await readFile(join(root, 'src/big.ts'), 'utf8')).split('\n');
    expect(finalLines[41]).toContain('v40 = input - 40');
    expect(finalLines[81]).toContain('v80 = input * 80');
  });

  it('fuzzy re-indent landing shows a short snippet (landed text differs from sent text)', async () => {
    const text = [
      'function f() {',
      '    const total = price + tax;',
      '    return total;',
      '}',
      '',
    ].join('\n');
    const { ctx } = await repo({ 'src/f.ts': text });
    const r = await strReplaceTool.run(
      {
        path: 'src/f.ts',
        old_str: '  const total = price + tax;\n  return total;',
        new_str: '  const total = price + tax * 2;\n  return total;',
      },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/ignoring whitespace/);
    expect(r.content).toContain('lines 2-3 (was 2-3), +2/-2');
    expect(snippetRows(r.content)).toBeGreaterThan(0);
    expect(snippetRows(r.content)).toBeLessThanOrEqual(5);
    expect(r.content).toContain('const total = price + tax * 2;');
  });

  it('formatter shifting lines re-anchors the span and shows the landing snippet', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true });
    const bin = join(root, 'node_modules/.bin/prettier');
    await writeFile(bin, '#!/bin/sh\necho "// header"; cat -\n');
    await chmod(bin, 0o755);
    await writeFile(join(root, '.prettierrc'), '{}');
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the document`);
    await writeFile(join(root, 'doc.md'), lines.join('\n') + '\n');
    const ctx = await toolContext(root);
    const r = await strReplaceTool.run(
      {
        path: 'doc.md',
        old_str: 'line 30 of the document',
        new_str: 'line thirty of the document',
      },
      ctx,
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toMatch(/Formatted with prettier/);
    // Formatter prepended one line: the edit now lives at line 31.
    expect(r.content).toContain('lines 31-31 (was 30-30), +1/-1');
    expect(snippetRows(r.content)).toBeGreaterThan(0);
    expect(snippetRows(r.content)).toBeLessThanOrEqual(5);
    expect(r.content).toContain('line thirty of the document');
  });

  it('write_file reports lines and bytes without echoing content', async () => {
    const { ctx } = await repo({});
    const content = bigFile(200);
    const r = await writeFileTool.run({ path: 'src/new.ts', content }, ctx);
    expect(r.content).toBe(
      `wrote src/new.ts (${content.split('\n').length} lines, ${Buffer.byteLength(content, 'utf8')} bytes)`,
    );
    expect(r.content.length).toBeLessThanOrEqual(80);
  });

  it('miss with a large needle caps shown rows but keeps hash and boundary anchors', async () => {
    const text = bigFile(200);
    const { ctx } = await repo({ 'src/big.ts': text });
    const lines = text.split('\n');
    const oldStr = lines
      .slice(100, 130)
      .map((l) => l.replace('input', 'value'))
      .join('\n');
    const r = await strReplaceTool.run({ path: 'src/big.ts', old_str: oldStr, new_str: 'x' }, ctx);
    expect(r.miss).toBe(true);
    expect(r.content).toMatch(/expected_hash [a-z2-9]{4}/);
    expect(anchoredRows(r.content).length).toBeLessThanOrEqual(15);
    expect(r.content).toMatch(/11 lines elided \(lines 111-121\)/);
    expect(r.content).toContain('101 wp export function fn101');
    expect(r.content).toContain('125 tm }');
    // Was 1,912 chars with the full 25-row region.
    expect(r.content.length).toBeLessThan(1912 * 0.7);
  });

  it('syntax-error failure keeps the caret snippet but at 11 lines', async () => {
    const { ctx } = await repo({ 'src/big.ts': bigFile(200) });
    const r = await strReplaceTool.run(
      {
        path: 'src/big.ts',
        old_str: '  const v52 = input + 52; // compute step 52 of the pipeline',
        new_str: '  const v52 = (input + 52;',
      },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/Syntax error in proposed edit at line 52/);
    expect(r.content).toContain('^──');
    expect(snippetRows(r.content)).toBeLessThanOrEqual(11);
    // Was 1,467 chars with a 20-line window.
    expect(r.content.length).toBeLessThan(1467 * 0.65);
  });

  it('tournament winner gets a digest; all-fail output is capped', async () => {
    const { ctx } = await repo({ 'src/big.ts': bigFile(200) });
    const win = await runCandidateTournament(
      'src/big.ts',
      [
        { id: 'bad', edits: [{ old_str: 'no such text zzz', new_str: 'x' }] },
        {
          id: 'good',
          edits: [
            {
              old_str: '  const v52 = input + 52; // compute step 52 of the pipeline',
              new_str: '  const v52 = input * 2 + 52; // compute step 52 of the pipeline',
            },
          ],
        },
      ],
      ctx,
    );
    expect(win.winnerId).toBe('good');
    expect(win.output.content).toContain('via candidate "good" (1/2 passed AST gate)');
    expect(win.output.content).toContain('lines 52-52 (was 52-52), +1/-1');
    expect(win.output.content.length).toBeLessThanOrEqual(300);

    const failAll = await runCandidateTournament(
      'src/big.ts',
      [1, 2, 3, 4].map((n) => ({
        id: `c${n}`,
        edits: [{ old_str: `missing text ${n} zzz`, new_str: 'x' }],
      })),
      ctx,
    );
    expect(failAll.winnerId).toBe('none');
    expect(failAll.output.content).toContain('All 4 edit candidates failed validation');
    expect(failAll.output.content).toContain('… +2 more:');
  });

  it('renderEditDigest caps span lists and preserves the diagnostics tail verbatim', () => {
    const spans = Array.from({ length: 10 }, (_, i) => ({
      start: i * 10 + 1,
      end: i * 10 + 1,
      wasStart: i * 10 + 1,
      wasEnd: i * 10 + 1,
      added: 1,
      removed: 1,
    }));
    const tail = '\n⚠ line 2: TS2322 Type string is not assignable';
    const out = renderEditDigest('edited src/a.ts (10 replacements)', spans, tail);
    expect(out).toContain('… +2 more edits');
    expect(out).toContain(tail);
    expect(out.split('\n').filter((l) => /^ {2}\d+\. /.test(l)).length).toBe(8);
  });
});
