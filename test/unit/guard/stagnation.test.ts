import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  callSignature,
  errorSignature,
  patternTokens,
  StagnationTracker,
} from '../../../src/guard/stagnation.js';
import { bashTool } from '../../../src/tools/bash.js';
import { writeFileTool } from '../../../src/tools/edit.js';
import { searchTool } from '../../../src/tools/search.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

const search = (pattern: string, path?: string) => ({
  name: 'search',
  input: path ? { pattern, path } : { pattern },
  result: 'no matches',
  outcome: 'empty' as const,
});
const bashFail = (command: string, output: string) => ({
  name: 'bash',
  input: { command },
  result: output,
  outcome: 'error' as const,
});

describe('callSignature', () => {
  it('collapses trivially varied search patterns into one token family', () => {
    const sigs = ['fooBar', 'foo_bar', 'FooBar()', 'foo bar', 'FOO_BAR'].map((p) =>
      callSignature('search', { pattern: p }),
    );
    expect(new Set(sigs).size).toBe(1);
    expect(patternTokens('getUserByID')).toEqual(['by', 'get', 'id', 'user']);
  });

  it('keeps genuinely different searches and scopes apart', () => {
    expect(callSignature('search', { pattern: 'fooBar' })).not.toBe(
      callSignature('search', { pattern: 'bazQux' }),
    );
    expect(callSignature('search', { pattern: 'fooBar', path: 'src' })).not.toBe(
      callSignature('search', { pattern: 'fooBar' }),
    );
  });

  it('normalizes cosmetic command variance only', () => {
    expect(callSignature('bash', { command: 'npm  test;' })).toBe(
      callSignature('bash', { command: 'npm test' }),
    );
    expect(callSignature('bash', { command: 'npm test' })).not.toBe(
      callSignature('bash', { command: 'npm run build' }),
    );
  });

  it('is key-order stable for generic tools', () => {
    expect(callSignature('read', { path: 'a', start: 1 })).toBe(
      callSignature('read', { start: 1, path: 'a' }),
    );
  });
});

describe('errorSignature', () => {
  it('survives line shifts and duration changes, differs on a different failure', () => {
    const a = 'FAIL src/a.test.ts\nAssertionError: expected 1 to be 2 at src/a.test.ts:10:5 (12ms)';
    const b =
      'FAIL src/a.test.ts\nAssertionError: expected 1 to be 2 at src/a.test.ts:42:9 (980ms)';
    const c = 'FAIL src/a.test.ts\nAssertionError: expected 3 to be 4 at src/a.test.ts:10:5 (12ms)';
    expect(errorSignature(a)).toBe(errorSignature(b));
    expect(errorSignature(a)).not.toBe(errorSignature(c));
  });
});

describe('StagnationTracker trajectories', () => {
  it('(a) varied zero-result searches hint at the 2nd repeat', () => {
    const t = new StagnationTracker();
    expect(t.observe(search('fooBar'))).toBeUndefined();
    const hint = t.observe(search('foo_bar'));
    expect(hint).toMatchObject({ kind: 'empty', count: 2 });
    expect(hint?.text).toContain('0 results 2×');
    expect(hint?.text).toContain('Broaden');
    expect(hint?.text.length).toBeLessThanOrEqual(200);
    // Fires once per streak, not on every later repeat.
    expect(t.observe(search('FooBar()'))).toBeUndefined();
  });

  it('(b) edit → same failure → edit → same failure hints as error_after_edits', () => {
    const t = new StagnationTracker();
    const fail = () => bashFail('npm test', 'FAIL a.test\nAssertionError: expected 1 to be 2');
    expect(t.observe(fail())).toBeUndefined();
    t.noteEdit();
    const hint = t.observe(fail());
    expect(hint).toMatchObject({ kind: 'error_after_edits', count: 2 });
    expect(hint?.text).toContain('same failure after 1 edit');
    expect(hint?.text).toContain('read the failing assertion');
    expect(hint?.text.length).toBeLessThanOrEqual(200);
  });

  it('(b2) a changed failure after an edit is progress, not stagnation', () => {
    const t = new StagnationTracker();
    expect(
      t.observe(bashFail('npm test', 'FAIL\nAssertionError: expected 1 to be 2')),
    ).toBeUndefined();
    t.noteEdit();
    expect(
      t.observe(bashFail('npm test', 'FAIL\nAssertionError: expected 3 to be 4')),
    ).toBeUndefined();
    t.noteEdit();
    // Now the new failure repeats unchanged across another edit: hint.
    expect(
      t.observe(bashFail('npm test', 'FAIL\nAssertionError: expected 3 to be 4')),
    ).toMatchObject({
      kind: 'error_after_edits',
    });
  });

  it('(c) identical repeat reads hint at the 2nd repeat; an edit resets', () => {
    const t = new StagnationTracker();
    const read = () => ({
      name: 'read',
      input: { path: 'src/a.ts' },
      result: 'v1',
      outcome: 'ok' as const,
    });
    expect(t.observe(read())).toBeUndefined();
    expect(t.observe(read())).toMatchObject({ kind: 'repeat', count: 2 });
    const t2 = new StagnationTracker();
    expect(t2.observe(read())).toBeUndefined();
    t2.noteEdit();
    expect(t2.observe(read())).toBeUndefined();
  });

  it('(d) identical bash failures hint at the 2nd repeat, whitespace variance included', () => {
    const t = new StagnationTracker();
    expect(t.observe(bashFail('npm test', 'boom'))).toBeUndefined();
    const hint = t.observe(bashFail('npm  test;', 'boom'));
    expect(hint).toMatchObject({ kind: 'error', count: 2 });
    expect(hint?.text).toContain('failed identically 2×');
    expect(hint?.text).toContain('fix the cause');
    expect(hint?.text.length).toBeLessThanOrEqual(200);
  });

  it('(e) A-B-A-B alternation with varying results hints at the 4th call', () => {
    const t = new StagnationTracker();
    const a = (r: string) => ({
      name: 'read',
      input: { path: 'a.ts' },
      result: r,
      outcome: 'ok' as const,
    });
    const b = (r: string) => ({
      name: 'read',
      input: { path: 'b.ts' },
      result: r,
      outcome: 'ok' as const,
    });
    expect(t.observe(a('a1'))).toBeUndefined();
    expect(t.observe(b('b1'))).toBeUndefined();
    expect(t.observe(a('a2'))).toBeUndefined();
    expect(t.observe(b('b2'))).toMatchObject({ kind: 'alternation' });
  });

  it('healthy trajectory: 20 varied calls produce zero hints', () => {
    const t = new StagnationTracker();
    const hints: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      hints.push(
        t.observe({
          name: 'search',
          input: { pattern: `symbol${i}` },
          result: `src/f${i}.ts:1: x`,
          outcome: 'ok',
        }),
        t.observe({
          name: 'read',
          input: { path: `src/f${i}.ts` },
          result: `content ${i}`,
          outcome: 'ok',
        }),
        t.observe({
          name: 'bash',
          input: { command: `npm run check${i}` },
          result: 'ok',
          outcome: 'ok',
        }),
      );
      t.noteEdit();
      hints.push(
        t.observe({
          name: 'bash',
          input: { command: 'npm test' },
          result: `pass ${i}`,
          outcome: 'ok',
        }),
      );
    }
    expect(hints.filter(Boolean)).toEqual([]);
  });

  it('edit → test → edit-different → test progression never hints', () => {
    const t = new StagnationTracker();
    const seq = [
      () => t.observe(bashFail('npm test', 'FAIL\nAssertionError: expected 1 to be 2')),
      () => t.noteEdit(),
      () => t.observe(bashFail('npm test', 'FAIL\nAssertionError: expected 5 to be 6')),
      () => t.noteEdit(),
      () =>
        t.observe({
          name: 'bash',
          input: { command: 'npm test' },
          result: 'all pass',
          outcome: 'ok' as const,
        }),
    ];
    for (const step of seq) expect(step()).toBeUndefined();
  });
});

describe('tool wiring', () => {
  async function repo(): Promise<string> {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src/a.ts'),
      'export const add = (a: number, b: number) => a + b;\n',
    );
    return root;
  }

  it('search appends the stagnation hint on the 2nd varied zero-result query', async () => {
    const ctx = await toolContext(await repo());
    const first = await searchTool.run({ pattern: 'missingWidget' }, ctx);
    expect(first.content).toBe('no matches');
    const second = await searchTool.run({ pattern: 'missing_widget' }, ctx);
    expect(second.content).toContain('no matches');
    expect(second.content).toContain('[stagnation]');
    expect(second.content).toContain('0 results 2×');
    // A different scope is a different search: no hint.
    const scoped = await searchTool.run({ pattern: 'missingWidget', path: 'src' }, ctx);
    expect(scoped.content).not.toContain('[stagnation]');
  });

  it('bash appends the hint on the 2nd identical failure, and names edits between failures', async () => {
    const ctx = await toolContext(await repo());
    const cmd = `node -e "console.error('boom: widget missing');process.exit(1)"`;
    const first = await bashTool.run({ command: cmd }, ctx);
    expect(first.isError).toBe(true);
    expect(first.content).not.toContain('[stagnation]');
    await writeFileTool.run({ path: 'src/fix.ts', content: 'export const x = 1;\n' }, ctx);
    const second = await bashTool.run({ command: cmd }, ctx);
    expect(second.content).toContain('[stagnation]');
    expect(second.content).toContain('same failure after 1 edit');
  });
});
