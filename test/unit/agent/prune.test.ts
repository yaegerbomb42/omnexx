import { describe, expect, it } from 'vitest';
import { pruneSuperseded } from '../../../src/agent/compaction.js';
import type { Message } from '../../../src/providers/types.js';

const big = (label: string) => `${label}\n${'x'.repeat(2_000)}`;
let n = 0;
/** One assistant tool call and its result. */
function step(name: string, input: unknown, content: string, isError = false): Message[] {
  const id = `t${String(++n)}`;
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseId: id, content, isError }] },
  ];
}
const results = (ms: Message[]) =>
  ms.flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : [])));

describe('pruneSuperseded: dead weight out, without a model', () => {
  it('stubs a read that a later read of the same lines (or the whole file) supersedes', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...step('read', { path: 'src/a.ts' }, big('a v1')),
      ...step('read', { path: 'src/a.ts', start: 10, end: 20 }, big('a 10-20')),
      ...step('read', { path: 'src/b.ts' }, big('b')),
      ...step('read', { path: 'src/a.ts' }, big('a v2')),
    ];
    const r = pruneSuperseded(msgs);
    const out = results(r.messages);
    expect(out[0]).toMatch(/^\[superseded by omnexx: src\/a\.ts was read again later/);
    expect(out[1]).toMatch(/^\[superseded by omnexx: src\/a\.ts/);
    expect(out[2]).toMatch(/^b\n/);
    expect(out[3]).toMatch(/^a v2\n/);
    expect(r.pruned).toBe(2);
    expect(r.chars).toBeGreaterThan(4_000);
    // Calls stay paired with their results, and the input is not mutated.
    expect(r.messages.filter((m) => m.content[0]?.type === 'tool_use')).toHaveLength(4);
    expect(results(msgs)[0]).toMatch(/^a v1/);
  });

  it('keeps a narrower later read from superseding a wider earlier one', () => {
    const msgs = [
      ...step('read', { path: 'src/c.ts' }, big('c whole')),
      ...step('read', { path: 'src/c.ts', start: 5, end: 9 }, big('c 5-9')),
    ];
    expect(pruneSuperseded(msgs).pruned).toBe(0);
  });

  it('collapses a failed command once the same command later succeeds', () => {
    const msgs = [
      ...step('bash', { command: 'npm test' }, big('[exit 1] FAIL a.test.ts'), true),
      ...step('bash', { command: 'npm run lint' }, big('[exit 1] lint error'), true),
      ...step('bash', { command: 'npm test' }, big('[exit 0] all green')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/^\[superseded by omnexx: `npm test` failed here and passed later/);
    expect(out[1]).toMatch(/lint error/);
    expect(out[2]).toMatch(/all green/);
  });

  it('keeps only the newest output of a rerun command, noting how the older run ended', () => {
    const msgs = [
      ...step('bash', { command: 'npm test' }, big('[exit 0] 3 passed')),
      ...step('bash', { command: 'npm test' }, big('[exit 1] 1 failed'), true),
      ...step('bash', { command: 'npm test' }, big('[exit 1] 2 failed'), true),
      ...step('bash', { command: 'git status' }, big('clean')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/^\[superseded by omnexx: `npm test` passed here and ran again later/);
    expect(out[1]).toMatch(/^\[superseded by omnexx: `npm test` failed here and ran again later/);
    expect(out[2]).toMatch(/2 failed/);
    expect(out[3]).toMatch(/clean/);
  });

  it('leaves small results and already-stubbed ones alone', () => {
    const msgs = [
      ...step('read', { path: 'tiny.ts' }, 'short'),
      ...step('read', { path: 'tiny.ts' }, 'short again'),
    ];
    expect(pruneSuperseded(msgs).pruned).toBe(0);
  });

  it('stubs an identical earlier search but keeps distinct patterns or options', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...step('search', { pattern: 'foo', path: 'src' }, big('g1')),
      ...step('search', { pattern: 'foo', path: 'src', ignoreCase: true }, big('g-i')),
      ...step('search', { pattern: 'bar', path: 'src' }, big('g-bar')),
      ...step('search', { pattern: 'foo', path: 'src' }, big('g2')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/^\[superseded by omnexx:/);
    expect(out.slice(1).map((o) => o.split('\n')[0])).toEqual(['g-i', 'g-bar', 'g2']);
  });

  it('treats whitespace-only command differences as a rerun', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...step('bash', { command: 'npx  eslint src' }, big('errs'), true),
      ...step('bash', { command: 'npx eslint src ' }, big('clean')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/failed here and passed later/);
    expect(out[1]).toMatch(/^clean/);
  });

  it('stubs a pre-edit read only once the file is read again after the edit', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...step('read', { path: 'src/d.ts' }, big('only copy')),
      ...step('str_replace', { path: 'src/d.ts' }, 'ok'),
      ...step('read', { path: 'src/e.ts' }, big('e before')),
      ...step('str_replace', { path: 'src/e.ts' }, 'ok'),
      ...step('read', { path: 'src/e.ts', start: 1, end: 5 }, big('e after')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/^only copy/);
    expect(out[2]).toMatch(/was edited and read again later/);
    expect(out[4]).toMatch(/^e after/);
  });

  it('stubs a batched read once every file it shows was read again later', () => {
    const batched = step(
      'read',
      { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] },
      big('a+b v1'),
    );
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...batched,
      ...step('read', { path: 'src/a.ts' }, big('a v2')),
      ...step('read', { path: 'src/b.ts', start: 1, end: 9 }, big('b head')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    // b was only re-read by range, so the batch still holds b's only full copy: kept.
    expect(out[0]).toMatch(/^a\+b v1/);
    const msgs2 = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...step('read', { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] }, big('a+b v1')),
      ...step('read', { path: 'src/a.ts' }, big('a v2')),
      ...step('read', { path: 'src/b.ts' }, big('b v2')),
    ];
    const out2 = results(pruneSuperseded(msgs2).messages);
    expect(out2[0]).toMatch(/^\[superseded by omnexx: src\/a\.ts, src\/b\.ts was read again later/);
    expect(out2[1]).toMatch(/^a v2/);
    expect(out2[2]).toMatch(/^b v2/);
  });

  it('stubs a batched read whose files were all edited and read again', () => {
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] } as Message,
      ...step('read', { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] }, big('a+b v1')),
      ...step('write_file', { path: 'src/a.ts' }, 'ok'),
      ...step('multi_edit', { path: 'src/b.ts' }, 'ok'),
      // Ranged re-reads: they don't cover the full earlier reads, so the edit path is what fires.
      ...step(
        'read',
        {
          files: [
            { path: 'src/a.ts', start: 1, end: 5 },
            { path: 'src/b.ts', start: 1, end: 5 },
          ],
        },
        big('a+b v2'),
      ),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/was edited and read again later/);
    expect(out[3]).toMatch(/^a\+b v2/);
  });
});

describe('pruneSuperseded: read_symbol coverage', () => {
  /** A read_symbol result: `file:start-end` header plus numbered rows, big enough to stub. */
  const symbol = (file: string, start: number, n = 40, extra = ''): string =>
    [
      `${file}:${String(start)}-${String(start + n - 1)}`,
      ...Array.from(
        { length: n },
        (_, i) =>
          `${String(start + i).padStart(5)} export const v${String(i)} = ${'x'.repeat(40)};`,
      ),
      ...(extra ? [extra] : []),
    ].join('\n');

  it('stubs a read_symbol a later whole-file read supersedes', () => {
    const msgs = [
      ...step('read_symbol', { symbol: 'orderTotal' }, symbol('src/a.ts', 7)),
      ...step('read', { path: 'src/a.ts' }, big('a v2')),
    ];
    const out = results(pruneSuperseded(msgs).messages);
    expect(out[0]).toMatch(/^\[superseded by omnexx: src\/a\.ts was read again later/);
    expect(out[1]).toMatch(/^a v2/);
  });

  it('a read_symbol never supersedes an earlier plain read of the same file', () => {
    const msgs = [
      ...step('read', { path: 'src/a.ts' }, big('a v1')),
      ...step('read_symbol', { symbol: 'orderTotal', path: 'src/a.ts' }, symbol('src/a.ts', 7)),
    ];
    expect(pruneSuperseded(msgs).pruned).toBe(0);
  });

  it('range coverage decides: a covering re-read supersedes, a narrower one does not', () => {
    const covered = [
      ...step('read_symbol', { symbol: 'orderTotal' }, symbol('src/a.ts', 10, 31)), // lines 10-40
      ...step('read', { path: 'src/a.ts', start: 1, end: 50 }, big('a 1-50')),
    ];
    expect(results(pruneSuperseded(covered).messages)[0]).toMatch(/was read again later/);
    const narrower = [
      ...step('read_symbol', { symbol: 'orderTotal' }, symbol('src/a.ts', 10, 31)),
      ...step('read', { path: 'src/a.ts', start: 15, end: 20 }, big('a 15-20')),
    ];
    expect(pruneSuperseded(narrower).pruned).toBe(0);
  });

  it('stubs a read_symbol edited and read again, even by a narrower re-read', () => {
    const msgs = [
      ...step('read_symbol', { symbol: 'orderTotal' }, symbol('src/a.ts', 10, 31)),
      ...step('str_replace', { path: 'src/a.ts' }, 'ok'),
      ...step('read', { path: 'src/a.ts', start: 15, end: 20 }, big('a 15-20')),
    ];
    expect(results(pruneSuperseded(msgs).messages)[0]).toMatch(/was edited and read again later/);
  });

  it('keeps a read_symbol carrying callers even when its file is read again whole', () => {
    const msgs = [
      ...step(
        'read_symbol',
        { symbol: 'orderTotal', depth: 1 },
        symbol('src/a.ts', 7, 40, 'Callers (1):\n  src/b.ts:4  const t = orderTotal(order);'),
      ),
      ...step('read', { path: 'src/a.ts' }, big('a v2')),
      ...step('read', { path: 'src/b.ts' }, big('b v2')),
    ];
    expect(pruneSuperseded(msgs).pruned).toBe(0);
  });
});
