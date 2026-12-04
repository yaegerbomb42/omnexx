import { describe, expect, it } from 'vitest';
import { PRUNED_PREFIX, pruneRules } from '../../../src/agent/prune-rules.js';
import type { Message } from '../../../src/providers/types.js';

const big = (tag: string, n = 2_000) => `${tag}\n${'x'.repeat(n)}`;
/** A read result as the read tool renders it: numbered rows, optionally under a batch heading. */
const rows = (tag: string, n = 30): string =>
  Array.from(
    { length: n },
    (_, i) => `${String(i + 1).padStart(5)}  ${tag} line ${String(i + 1)} ${'x'.repeat(20)}`,
  ).join('\n');
const section = (path: string, tag: string): string => `== ${path} ==\n${rows(tag)}`;
let ids = 0;

/** One turn: an assistant tool call (with optional narration) and its result. */
function turn(
  name: string,
  input: Record<string, unknown>,
  result: string,
  opts: { isError?: boolean; say?: string } = {},
): Message[] {
  const id = `t${String(ids++)}`;
  return [
    {
      role: 'assistant',
      content: [
        ...(opts.say ? [{ type: 'text' as const, text: opts.say }] : []),
        { type: 'tool_use', id, name, input },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: id,
          content: result,
          ...(opts.isError ? { isError: true } : {}),
        },
      ],
    },
  ];
}

const goal: Message = { role: 'user', content: [{ type: 'text', text: 'fix add()' }] };
const resultAt = (m: Message[], i: number): string => {
  const b = m[i]?.content.find((x) => x.type === 'tool_result');
  return b?.type === 'tool_result' ? b.content : '';
};
const textAt = (m: Message[], i: number): string => {
  const b = m[i]?.content.find((x) => x.type === 'text');
  return b?.type === 'text' ? b.text : '';
};

describe('pruneRules', () => {
  it('stubs a read made stale by a later edit of the same file', () => {
    const msgs = [
      goal,
      ...turn('read', { path: 'src/a.ts' }, big('a.ts v1')),
      ...turn('str_replace', { path: 'src/a.ts' }, 'edited src/a.ts'),
    ];
    const r = pruneRules(msgs, 10);
    expect(r.byRule.stale_read).toBe(1);
    expect(resultAt(r.messages, 2)).toMatch(/^\[pruned by omnexx: src\/a\.ts was edited/);
    // The call stays paired with its (stubbed) result.
    expect(r.messages[1]?.content[0]).toMatchObject({ type: 'tool_use' });
  });

  it('keeps a read of a file edited before it, or of a different file', () => {
    const msgs = [
      goal,
      ...turn('str_replace', { path: 'src/a.ts' }, 'edited'),
      ...turn('read', { path: 'src/a.ts' }, big('a.ts v2')),
      ...turn('read', { path: 'src/b.ts' }, big('b.ts')),
      ...turn('write_file', { path: 'src/c.ts' }, 'wrote'),
    ];
    expect(pruneRules(msgs, 10).pruned).toBe(0);
  });

  it('stubs a failed edit once a later edit of the file succeeded', () => {
    const msgs = [
      goal,
      ...turn('str_replace', { path: 'src/a.ts' }, big('old_str not found'), { isError: true }),
      ...turn('str_replace', { path: 'src/a.ts' }, 'edited'),
    ];
    const r = pruneRules(msgs, 10);
    expect(r.byRule.failed_edit).toBe(1);
    expect(resultAt(r.messages, 2)).toContain('a later edit succeeded');
  });

  it('stubs a search whose every file was read afterwards, not one with unread hits', () => {
    const hits = Array.from(
      { length: 30 },
      (_, i) => `src/a.ts:${String(i)}: add(${'y'.repeat(30)})`,
    );
    const covered = [
      goal,
      ...turn('search', { pattern: 'add' }, hits.join('\n')),
      ...turn('read', { path: 'src/a.ts' }, rows('a.ts')),
    ];
    expect(pruneRules(covered, 10).byRule.covered_search).toBe(1);
    const mixed = [...hits, ...hits.map((h) => h.replace('src/a.ts', 'src/other.ts'))];
    const partly = [
      goal,
      ...turn('search', { pattern: 'add' }, mixed.join('\n')),
      ...turn('read', { path: 'src/a.ts' }, rows('a.ts')),
    ];
    expect(pruneRules(partly, 10).byRule.covered_search).toBe(0);
    // A batched read covers the files its sections actually show.
    const batched = [
      goal,
      ...turn('search', { pattern: 'add' }, mixed.join('\n')),
      ...turn(
        'read',
        { files: [{ path: 'src/a.ts' }, { path: 'src/other.ts' }] },
        `${section('src/a.ts', 'a')}\n\n${section('src/other.ts', 'o')}`,
      ),
    ];
    expect(pruneRules(batched, 10).byRule.covered_search).toBe(1);
  });

  it('stubs a batched read only once every file it shows was edited', () => {
    const batch = turn(
      'read',
      { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] },
      `${section('src/a.ts', 'a')}\n\n${section('src/b.ts', 'b')}`,
    );
    const oneEdited = [goal, ...batch, ...turn('str_replace', { path: 'src/a.ts' }, 'edited')];
    expect(pruneRules(oneEdited, 10).byRule.stale_read).toBe(0);
    const bothEdited = [
      goal,
      ...batch,
      ...turn('str_replace', { path: 'src/a.ts' }, 'edited'),
      ...turn('write_file', { path: 'src/b.ts' }, 'wrote'),
    ];
    const r = pruneRules(bothEdited, 10);
    expect(r.byRule.stale_read).toBe(1);
    expect(resultAt(r.messages, 2)).toMatch(/every file in this read was edited/);
  });

  it('evicts a read a newer live read supersedes, batched reads included', () => {
    const single = [
      goal,
      ...turn('read', { path: 'src/a.ts' }, rows('a v1')),
      ...turn('read', { path: 'src/a.ts' }, rows('a v2')),
    ];
    const r1 = pruneRules(single, 10);
    expect(r1.byRule.stale_read_evict).toBe(1);
    expect(resultAt(r1.messages, 2)).toContain('stale_read_evict');
    expect(resultAt(r1.messages, 2)).toContain('src/a.ts has a newer version');

    const batch = turn(
      'read',
      { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] },
      `${section('src/a.ts', 'a v1')}\n\n${section('src/b.ts', 'b v1')}`,
    );
    const partly = [goal, ...batch, ...turn('read', { path: 'src/a.ts' }, rows('a v2'))];
    expect(pruneRules(partly, 10).byRule.stale_read_evict).toBe(0);
    const fully = [
      goal,
      ...batch,
      ...turn('read', { path: 'src/a.ts' }, rows('a v2')),
      ...turn('read', { path: 'src/b.ts' }, rows('b v2')),
    ];
    const r2 = pruneRules(fully, 10);
    expect(r2.byRule.stale_read_evict).toBe(1);
    expect(resultAt(r2.messages, 2)).toContain('every file in this read has a newer version');
  });

  /** A read_symbol result as the tool renders it: `file:start-end` header plus numbered rows. */
  const symbolResult = (file: string, start: number, n = 40, extra = ''): string =>
    [
      `${file}:${String(start)}-${String(start + n - 1)}`,
      ...Array.from(
        { length: n },
        (_, i) =>
          `${String(start + i).padStart(5)} export const v${String(i)} = ${'x'.repeat(24)};`,
      ),
      ...(extra ? [extra] : []),
    ].join('\n');
  const callers = (file: string): string =>
    `Callers (1):\n  ${file}:4  const t = orderTotal(order);`;

  describe('pruneRules: read_symbol coverage', () => {
    it('stubs a read_symbol result made stale by a later edit of its file', () => {
      const msgs = [
        goal,
        ...turn('read_symbol', { symbol: 'orderTotal' }, symbolResult('src/a.ts', 7)),
        ...turn('str_replace', { path: 'src/a.ts' }, 'edited src/a.ts'),
      ];
      const r = pruneRules(msgs, 10);
      expect(r.byRule.stale_read).toBe(1);
      expect(resultAt(r.messages, 2)).toMatch(/^\[pruned by omnexx: src\/a\.ts was edited/);
    });

    it('keeps a read_symbol result when a different file was edited', () => {
      const msgs = [
        goal,
        ...turn('read_symbol', { symbol: 'orderTotal' }, symbolResult('src/a.ts', 7)),
        ...turn('str_replace', { path: 'src/b.ts' }, 'edited src/b.ts'),
      ];
      expect(pruneRules(msgs, 10).pruned).toBe(0);
    });

    it('with callers, staleness waits for every shown and named file to be edited', () => {
      const withCallers = symbolResult('src/a.ts', 7, 40, callers('src/b.ts'));
      const defOnly = [
        goal,
        ...turn('read_symbol', { symbol: 'orderTotal', depth: 1 }, withCallers),
        ...turn('str_replace', { path: 'src/a.ts' }, 'edited'),
      ];
      expect(pruneRules(defOnly, 10).byRule.stale_read).toBe(0);
      const both = [...defOnly, ...turn('write_file', { path: 'src/b.ts' }, 'wrote')];
      expect(pruneRules(both, 10).byRule.stale_read).toBe(1);
    });

    it('evicts a read_symbol a newer plain read covers, but not one carrying callers', () => {
      const plain = [
        goal,
        ...turn('read_symbol', { symbol: 'orderTotal' }, symbolResult('src/a.ts', 7)),
        ...turn('read', { path: 'src/a.ts' }, rows('a v2')),
      ];
      const r1 = pruneRules(plain, 10);
      expect(r1.byRule.stale_read_evict).toBe(1);
      expect(resultAt(r1.messages, 2)).toContain('src/a.ts has a newer version');

      const withCallers = [
        goal,
        ...turn(
          'read_symbol',
          { symbol: 'orderTotal', depth: 1 },
          symbolResult('src/a.ts', 7, 40, callers('src/b.ts')),
        ),
        ...turn('read', { path: 'src/a.ts' }, rows('a v2')),
        ...turn('read', { path: 'src/b.ts' }, rows('b v2')),
      ];
      expect(pruneRules(withCallers, 10).byRule.stale_read_evict).toBe(0);
    });

    it('a read_symbol never evicts an earlier plain read of the same file', () => {
      const msgs = [
        goal,
        ...turn('read', { path: 'src/a.ts' }, rows('a v1')),
        ...turn(
          'read_symbol',
          { symbol: 'orderTotal', path: 'src/a.ts' },
          symbolResult('src/a.ts', 7),
        ),
      ];
      expect(pruneRules(msgs, 10).byRule.stale_read_evict).toBe(0);
    });

    it('a read_symbol showing the file covers an earlier search', () => {
      const hits = Array.from(
        { length: 30 },
        (_, i) => `src/a.ts:${String(i)}: orderTotal(${'y'.repeat(30)})`,
      );
      const msgs = [
        goal,
        ...turn('search', { pattern: 'orderTotal' }, hits.join('\n')),
        ...turn('read_symbol', { symbol: 'orderTotal' }, symbolResult('src/a.ts', 7)),
      ];
      expect(pruneRules(msgs, 10).byRule.covered_search).toBe(1);
    });
  });

  describe('pruneRules narration', () => {
    it('shortens narration of old turns but keeps the last K turns and signed turns whole', () => {
      const say = `Let me look at the add function and see what it does with ${'its inputs '.repeat(20)}`;
      const msgs = [
        goal,
        ...turn('bash', { command: 'ls' }, 'a', { say }),
        ...turn('bash', { command: 'pwd' }, 'b', { say }),
        ...turn('bash', { command: 'id' }, 'c', { say }),
      ];
      const r = pruneRules(msgs, 2);
      expect(r.byRule.narration).toBe(1);
      expect(textAt(r.messages, 1).startsWith(PRUNED_PREFIX)).toBe(true);
      expect(textAt(r.messages, 3)).toBe(say);
      expect(textAt(r.messages, 5)).toBe(say);

      const signed = msgs.map((m, i) =>
        i === 1
          ? { ...m, content: [{ type: 'opaque' as const, provider: 'x', block: {} }, ...m.content] }
          : m,
      );
      expect(pruneRules(signed, 2).byRule.narration).toBe(0);
    });

    it('leaves small results, earlier stubs and the input alone', () => {
      const msgs = [
        goal,
        ...turn('read', { path: 'src/a.ts' }, 'short'),
        ...turn('read', { path: 'src/b.ts' }, `[cleared by omnexx: ${'z'.repeat(500)}]`),
        ...turn('str_replace', { path: 'src/a.ts' }, 'edited'),
        ...turn('str_replace', { path: 'src/b.ts' }, 'edited'),
      ];
      const before = JSON.stringify(msgs);
      const r = pruneRules(msgs, 10);
      expect(r.pruned).toBe(0);
      expect(JSON.stringify(msgs)).toBe(before);
    });

    it('prunes oversized applied/superseded edit inputs outside keepTurns while keeping recent/signed/standalone failures intact', () => {
      const bigBody = 'export const item = 1;\n'.repeat(40);
      const msgs: Message[] = [
        goal,
        ...turn('write_file', { path: 'src/old.ts', content: bigBody }, 'wrote 40 lines'),
        ...turn(
          'str_replace',
          { path: 'src/fail.ts', old_str: bigBody, new_str: 'x' },
          'not found',
          {
            isError: true,
          },
        ),
        ...turn(
          'str_replace',
          { path: 'src/re.ts', old_str: bigBody, new_str: 'bad' },
          'not found',
          {
            isError: true,
          },
        ),
        ...turn('str_replace', { path: 'src/re.ts', old_str: 'ok', new_str: 'good' }, 'edited'),
        ...turn('write_file', { path: 'src/recent.ts', content: bigBody }, 'wrote 40 lines'),
      ];
      const r = pruneRules(msgs, 2);
      // old.ts (applied) + re.ts failed (superseded by later edit) compacted; recent.ts kept inside keepTurns=2;
      // fail.ts standalone failure kept so model still sees what failed.
      expect(r.byRule.applied_edit_input).toBe(2);
      const oldCall = r.messages[1]?.content.find((b) => b.type === 'tool_use');
      expect(oldCall?.type === 'tool_use' ? oldCall.input : undefined).toMatchObject({
        path: 'src/old.ts',
      });
      expect(JSON.stringify(oldCall)).toContain('[pruned by omnexx: applied write_file');
      expect(JSON.stringify(oldCall)).not.toContain('export const item = 1');

      const failedStandalone = r.messages[3]?.content.find((b) => b.type === 'tool_use');
      expect(JSON.stringify(failedStandalone)).toContain('export const item = 1');

      const recentCall = r.messages[9]?.content.find((b) => b.type === 'tool_use');
      expect(JSON.stringify(recentCall)).toContain('export const item = 1');

      // Signed/opaque assistant turn never has tool_use inputs mutated.
      const withOpaque = msgs.map((m, i) =>
        i === 1
          ? {
              ...m,
              content: [
                { type: 'opaque' as const, provider: 'anthropic', block: {} },
                ...m.content,
              ],
            }
          : m,
      );
      const opaqueRes = pruneRules(withOpaque, 2);
      expect(opaqueRes.byRule.applied_edit_input).toBe(1);
      expect(JSON.stringify(opaqueRes.messages[1])).toContain('export const item = 1');
    });
  });
});
