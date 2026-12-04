import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../../src/git/git.js';
import { SEARCH_REPLAY_MARKER } from '../../../src/guard/search-replay.js';
import { _internal, searchTool } from '../../../src/tools/search.js';
import { tempRepo } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

/** 200 files with a searchable token, so a real rg run costs measurably more than a replay. */
async function fixture(): Promise<string> {
  const root = await tempRepo();
  for (let d = 0; d < 20; d++) {
    const dir = join(root, 'packages', `module-${String(d).padStart(2, '0')}`, 'src');
    await mkdir(dir, { recursive: true });
    for (let f = 0; f < 10; f++) {
      const lines: string[] = [];
      for (let s = 0; s < 10; s++) {
        lines.push(`export function handler${d}_${f}_${s}(input: string) {`);
        for (let l = 0; l < 10; l++)
          lines.push(`  const step${l} = process(input, ${l}); // needleToken`);
        lines.push('  return step9;', '}');
      }
      await writeFile(join(dir, `handler-file-${f}.ts`), lines.join('\n'));
    }
  }
  return root;
}

describe('search replay', () => {
  it('replays an identical search on an unchanged tree: one rg execution, marker, same body', async () => {
    const root = await fixture();
    const ctx = await toolContext(root);
    _internal.resetExecutions();

    const t0 = performance.now();
    const first = await searchTool.run({ pattern: 'needleToken' }, ctx);
    const t1 = performance.now();
    const second = await searchTool.run({ pattern: 'needleToken' }, ctx);
    const t2 = performance.now();
    const third = await searchTool.run({ pattern: 'needleToken' }, ctx);

    expect(first.content).not.toContain(SEARCH_REPLAY_MARKER);
    expect(second.content.startsWith(`${SEARCH_REPLAY_MARKER}\n`)).toBe(true);
    expect(second.content.slice(SEARCH_REPLAY_MARKER.length + 1)).toBe(first.content);
    expect(third.content).toBe(second.content);
    // Three identical searches, one execution: 2 of 3 rg runs avoided.
    expect(_internal.executions()).toBe(1);
    // The replay pays a stat walk, not a content scan. Wall-clock ratios flake under
    // parallel load, so allow slack; the execution count above is the hard invariant.
    expect(t2 - t1).toBeLessThan((t1 - t0) * 1.5 + 10);
  });

  it('an edit busts the replay and the fresh result reflects it, staged or not', async () => {
    const root = await fixture();
    const ctx = await toolContext(root);
    _internal.resetExecutions();
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-q', '-m', 'fixture']);

    const before = await searchTool.run({ pattern: 'freshMarker' }, ctx);
    expect(before.content).toBe('no matches');
    const replayed = await searchTool.run({ pattern: 'freshMarker' }, ctx);
    expect(replayed.content).toContain(SEARCH_REPLAY_MARKER);
    expect(_internal.executions()).toBe(1);

    // Unstaged edit: the next search must run for real and see the new line.
    await writeFile(
      join(root, 'packages/module-00/src/handler-file-0.ts'),
      'export const freshMarker = 1;\n',
    );
    const afterEdit = await searchTool.run({ pattern: 'freshMarker' }, ctx);
    expect(afterEdit.content).not.toContain(SEARCH_REPLAY_MARKER);
    expect(afterEdit.content).toContain('freshMarker');
    expect(_internal.executions()).toBe(2);

    // Staging alone changes no bytes rg reads, so the replay still applies.
    await git(root, ['add', '-A']);
    const afterStage = await searchTool.run({ pattern: 'freshMarker' }, ctx);
    expect(afterStage.content).toContain(SEARCH_REPLAY_MARKER);
    expect(_internal.executions()).toBe(2);
  });

  it('a same-size edit still busts the replay', async () => {
    const root = await tempRepo();
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/a.ts'), 'export const tokenAAAA = 1;\n');
    const ctx = await toolContext(root);
    _internal.resetExecutions();

    expect((await searchTool.run({ pattern: 'tokenAAAA' }, ctx)).content).toContain('tokenAAAA');
    // Same length, different bytes: size alone would miss this; mtime/ctime do not.
    await writeFile(join(root, 'src/a.ts'), 'export const tokenBBBB = 1;\n');
    const after = await searchTool.run({ pattern: 'tokenAAAA' }, ctx);
    expect(after.content).toBe('no matches');
    expect(_internal.executions()).toBe(2);
  });

  it('the fingerprint is scoped: edits outside the searched path keep the replay', async () => {
    const root = await fixture();
    const ctx = await toolContext(root);
    _internal.resetExecutions();

    const first = await searchTool.run({ pattern: 'needleToken', path: 'packages/module-03' }, ctx);
    await writeFile(
      join(root, 'packages/module-07/src/handler-file-0.ts'),
      'export const x = 1;\n',
    );
    const scoped = await searchTool.run(
      { pattern: 'needleToken', path: 'packages/module-03' },
      ctx,
    );
    expect(scoped.content.startsWith(`${SEARCH_REPLAY_MARKER}\n`)).toBe(true);
    expect(scoped.content.slice(SEARCH_REPLAY_MARKER.length + 1)).toBe(first.content);
    expect(_internal.executions()).toBe(1);

    await writeFile(
      join(root, 'packages/module-03/src/handler-file-0.ts'),
      'export const needleToken = 1;\n',
    );
    const busted = await searchTool.run(
      { pattern: 'needleToken', path: 'packages/module-03' },
      ctx,
    );
    expect(busted.content).not.toContain(SEARCH_REPLAY_MARKER);
    expect(_internal.executions()).toBe(2);
  });

  it('pattern, glob, and file targets key separately', async () => {
    const root = await fixture();
    const ctx = await toolContext(root);
    _internal.resetExecutions();

    await searchTool.run({ pattern: 'needleToken' }, ctx);
    await searchTool.run({ pattern: 'needleToken', glob: 'packages/module-01/**' }, ctx);
    await searchTool.run({ pattern: 'step9' }, ctx);
    const fileFirst = await searchTool.run(
      { pattern: 'needleToken', path: 'packages/module-02/src/handler-file-1.ts' },
      ctx,
    );
    const fileSecond = await searchTool.run(
      { pattern: 'needleToken', path: 'packages/module-02/src/handler-file-1.ts' },
      ctx,
    );
    expect(fileSecond.content.startsWith(`${SEARCH_REPLAY_MARKER}\n`)).toBe(true);
    expect(fileSecond.content.slice(SEARCH_REPLAY_MARKER.length + 1)).toBe(fileFirst.content);
    // Four distinct searches executed; the fifth (repeat of the file search) replayed.
    expect(_internal.executions()).toBe(4);
  });
});
