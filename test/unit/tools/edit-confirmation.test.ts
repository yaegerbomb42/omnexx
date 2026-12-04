import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { locateRange, rangeHash } from '../../../src/tools/anchors.js';
import { multiEditTool, strReplaceTool } from '../../../src/tools/edit.js';
import {
  MAX_CONFIRM_CHARS,
  renderAnchoredSnippet,
  renderEditConfirmation,
} from '../../../src/tools/post-edit.js';
import { disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

/** A 300-line file with realistic line lengths, unique per line. */
const bigFile = (n = 300): string[] =>
  Array.from({ length: n }, (_, i) => `const value${i} = computeResult(input${i}, options);`);

async function repo(text: string) {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src/big.ts'), text);
  return { root, ctx: await toolContext(root) };
}

describe('edit confirmation (result diet)', () => {
  it('single-line edit: span + hash + changed line at a fraction of the old 10-line echo', async () => {
    const lines = bigFile();
    const { ctx } = await repo(lines.join('\n'));
    const r = await strReplaceTool.run(
      {
        path: 'src/big.ts',
        old_str: 'computeResult(input150, options)',
        new_str: 'computeResultV2(input150, options)',
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const body = r.content.split('\n\n')[1] ?? '';
    const afterLines = lines.map((l, i) =>
      i === 150 ? 'const value150 = computeResultV2(input150, options);' : l,
    );
    // Same header contract as before.
    expect(r.content).toMatch(/^edited src\/big\.ts \(1 replacement\)/);
    expect(body).toContain('lines 151-151 (+1/-1)');
    expect(body).toContain('computeResultV2(input150, options)');
    expect(body).toContain(`hash ${rangeHash(afterLines, 151, 151)}`);
    // The old echo re-sent 9 unchanged lines the model already had.
    const oldEcho = renderAnchoredSnippet(afterLines.join('\n'), 151, 10);
    expect(body.length).toBeLessThan(oldEcho.length * 0.4);
    // Recoverability: the hash drives replace_lines without a re-read.
    expect(locateRange(afterLines, 151, 151, rangeHash(afterLines, 151, 151))).toEqual({
      ok: true,
      start: 151,
      end: 151,
      moved: false,
    });
  });

  it('multi_edit confirms every site, not just the first', async () => {
    const lines = bigFile();
    const { ctx } = await repo(lines.join('\n'));
    const r = await multiEditTool.run(
      {
        path: 'src/big.ts',
        edits: [10, 150, 290].map((i) => ({
          old_str: `computeResult(input${i}, options)`,
          new_str: `computeResultV2(input${i}, options)`,
        })),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    for (const line of [11, 151, 291]) expect(r.content).toContain(`lines ${line}-${line} (+1/-1)`);
    // Three sites confirmed for fewer chars than the old single-site echo.
    const afterLines = lines.map((l, i) =>
      [10, 150, 290].includes(i) ? l.replace('computeResult', 'computeResultV2') : l,
    );
    const oldEcho = renderAnchoredSnippet(afterLines.join('\n'), 11, 10);
    const body = r.content.split('\n\n')[1] ?? '';
    expect(body.length).toBeLessThan(oldEcho.length);
  });

  it('large insertion: body capped with overflow counted, span exact', () => {
    const before = bigFile(50);
    const inserted = Array.from({ length: 40 }, (_, i) => `const added${i} = buildThing(${i});`);
    const after = [...before.slice(0, 25), ...inserted, ...before.slice(25)];
    const out = renderEditConfirmation(before.join('\n'), after.join('\n'));
    expect(out).toContain('lines 26-65 (+40/-0)');
    expect(out).toContain('… +36 more added lines');
    expect(out).toContain('added39');
    expect(out.length).toBeLessThanOrEqual(MAX_CONFIRM_CHARS);
  });

  it('pure deletion renders a count, no hash, no body', () => {
    const before = bigFile(50);
    const after = [...before.slice(0, 20), ...before.slice(25)];
    const out = renderEditConfirmation(before.join('\n'), after.join('\n'));
    expect(out).toBe('deleted 5 lines before line 21');
  });

  it('formatter adjustments appear as their own regions', () => {
    const before = bigFile(60);
    const after = [...before];
    after[10] = 'const value10 = computeResultV2(input10, options);';
    after[50] = 'const value50=computeResult(input50,options);'; // formatter touched a far line
    const out = renderEditConfirmation(before.join('\n'), after.join('\n'));
    expect(out).toContain('lines 11-11 (+1/-1)');
    expect(out).toContain('lines 51-51 (+1/-1)');
  });

  it('many regions: capped at 8 with the rest counted, budget held', () => {
    const before = bigFile(400);
    const after = before.map((l, i) =>
      i % 20 === 0 ? l.replace('computeResult', 'computeResultV2') : l,
    );
    const out = renderEditConfirmation(before.join('\n'), after.join('\n'));
    expect(out).toContain('… +12 more changed regions (read the file to see them)');
    expect(out.length).toBeLessThanOrEqual(MAX_CONFIRM_CHARS + 120);
  });

  it('no textual change is reported honestly', () => {
    const text = bigFile(10).join('\n');
    expect(renderEditConfirmation(text, text)).toBe(
      'no textual change on disk (formatter normalized it back)',
    );
  });

  it('long lines are clipped with their true length noted', () => {
    const before = ['const a = 1;', 'const b = 2;'];
    const after = ['const a = 1;', `const b = "${'x'.repeat(400)}";`];
    const out = renderEditConfirmation(before.join('\n'), after.join('\n'));
    expect(out).toContain('[413 chars]');
    expect(out.length).toBeLessThan(300);
  });
});
