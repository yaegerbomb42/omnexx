import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_LOG_MATCH_CHARS, MAX_LOG_MATCHES, readLogTool } from '../../../src/tools/bash.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

async function logContext(lines: string[], id = 'cmd-test') {
  const ctx = await toolContext(await tempDir());
  await mkdir(ctx.store.logsDir, { recursive: true });
  await writeFile(join(ctx.store.logsDir, `${id}.log`), lines.join('\n'));
  return ctx;
}

function bigLog(): string[] {
  return Array.from({ length: 5_000 }, (_, i) =>
    i === 4_799
      ? 'FAIL src/payments.test.ts > charges the card: expected 41 to be 42'
      : `info: step ${i} completed ok in ${i % 97}ms`,
  );
}

describe('read_log match filter', () => {
  it('finds a needle at line 4800 in one small call instead of 12 blind pages', async () => {
    const ctx = await logContext(bigLog());
    const out = await readLogTool.run({ id: 'cmd-test', match: 'FAIL' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('1 match for /FAIL/ in log cmd-test');
    expect(out.content).toContain('  4800> FAIL src/payments.test.ts');
    expect(out.content).toContain('expected 41 to be 42');
    // Default context: two lines either side, unmarked.
    expect(out.content).toContain('  4798  info: step 4797');
    expect(out.content).toContain('  4802  info: step 4801');
    // Baseline measured on main: blind paging to this line costs 12 calls / 214,622 chars.
    expect(out.content.length).toBeLessThan(1_000);
    expect(out.content.length).toBeLessThan(214_622 * 0.01);
  });

  it('caps matches shown and counts the rest', async () => {
    const lines = Array.from({ length: 400 }, (_, i) =>
      i % 5 === 0 ? `error: failure ${i}` : `ok ${i}`,
    );
    const ctx = await logContext(lines);
    const out = await readLogTool.run({ id: 'cmd-test', match: 'error:', context: 0 }, ctx);
    expect(out.content).toContain('80 matches for /error:/ in log cmd-test (showing first 50)');
    expect(out.content).toContain('(30 more matches; narrow the pattern or page with start/end)');
    expect(out.content.length).toBeLessThanOrEqual(MAX_LOG_MATCH_CHARS);
    expect(out.content.split('\n').filter((l) => l.includes('> error:'))).toHaveLength(
      MAX_LOG_MATCHES,
    );
  });

  it('merges overlapping context groups and separates distant ones', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    lines[9] = 'hit one';
    lines[12] = 'hit two';
    lines[89] = 'hit three';
    const ctx = await logContext(lines);
    const out = await readLogTool.run({ id: 'cmd-test', match: 'hit', context: 2 }, ctx);
    expect(out.content).toContain('3 matches for /hit/ in log cmd-test');
    // Lines 10 and 13 with ±2 context overlap into one group (8..15): no separator inside it.
    const group = out.content.split('…');
    expect(group).toHaveLength(2);
    expect(group[0]).toContain('    10> hit one');
    expect(group[0]).toContain('    13> hit two');
    expect(group[1]).toContain('    90> hit three');
  });

  it('reports no matches, rejects bad regexes, and honors start/end windows', async () => {
    const ctx = await logContext(bigLog());
    const none = await readLogTool.run({ id: 'cmd-test', match: 'ZZZ' }, ctx);
    expect(none.isError).toBeUndefined();
    expect(none.content).toBe('no matches for /ZZZ/ in log cmd-test (5000 lines)');
    const bad = await readLogTool.run({ id: 'cmd-test', match: '([' }, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.content).toMatch(/invalid match regex/);
    const windowed = await readLogTool.run(
      { id: 'cmd-test', match: 'FAIL', start: 1, end: 100 },
      ctx,
    );
    expect(windowed.content).toContain('no matches for /FAIL/');
    const inWindow = await readLogTool.run(
      { id: 'cmd-test', match: 'FAIL', start: 4_700, end: 4_900 },
      ctx,
    );
    expect(inWindow.content).toContain('  4800> FAIL');
  });

  it('leaves plain paging byte-identical when match is absent', async () => {
    const ctx = await logContext(bigLog());
    const page = await readLogTool.run({ id: 'cmd-test' }, ctx);
    expect(page.content.startsWith('     1  info: step 0 completed ok in 0ms')).toBe(true);
    expect(page.content).toContain('(4600 more lines)');
    expect(page.content.split('\n')).toHaveLength(401);
  });
});
