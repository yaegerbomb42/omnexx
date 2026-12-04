import { describe, expect, it } from 'vitest';
import {
  ambiguousText,
  MAX_RECOVERY_CHARS,
  MIN_SIMILARITY,
  missText,
  rankedCandidates,
} from '../../../src/tools/edit-recovery.js';

const NEAR_DUP = [
  'function alpha() {',
  '  const total = price + tax;',
  '  return total;',
  '}',
  '',
  'function beta() {',
  '  const sum = price + tax;',
  '  return sum;',
  '}',
].join('\n');

// The model misremembered beta's variable as `total`, so alpha's block scores higher.
const BETA_NEEDLE = [
  'function beta() {',
  '  const total = price + tax;',
  '  return total;',
  '}',
].join('\n');

describe('rankedCandidates', () => {
  it('ranks the textually closest window first and keeps the true region as a candidate', () => {
    const { candidates } = rankedCandidates(NEAR_DUP, BETA_NEEDLE);
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    expect(candidates[0]).toMatchObject({ start: 1, end: 4 });
    expect(candidates[1]).toMatchObject({ start: 6, end: 9 });
    expect(candidates[0]?.score).toBeGreaterThan(candidates[1]?.score ?? 0);
    for (const c of candidates) expect(c.score).toBeGreaterThanOrEqual(MIN_SIMILARITY);
  });

  it('puts the drifted symbol region first when boundaries drifted', () => {
    const file = [
      '// header comment',
      'export function calculateTax(amount: number): number {',
      '  // drifted comment added recently',
      '  const rate = 0.05;',
      '  return amount * rate;',
      '}',
      '',
      'export function calculateDiscount(amount: number): number {',
      '  return amount * 0.1;',
      '}',
    ].join('\n');
    const oldStr = [
      'export function calculateTax(amount: number): number {',
      '  const rate = 0.05;',
      '  return amount * rate;',
      '}',
    ].join('\n');
    const { candidates } = rankedCandidates(file, oldStr);
    expect(candidates[0]).toMatchObject({ start: 2, end: 6, symbolName: 'calculateTax' });
  });

  it('returns no candidates and an honest best score for unrelated text', () => {
    const text = Array.from({ length: 80 }, (_, i) => `row ${i} ${'abc'.repeat(10)}`).join('\n');
    const { candidates, bestScore } = rankedCandidates(
      text,
      ['zzzz unrelated one', 'zzzz unrelated two', 'zzzz unrelated three'].join('\n'),
    );
    expect(candidates).toEqual([]);
    expect(bestScore).toBeLessThan(MIN_SIMILARITY);
  });

  it('caps candidates at three, non-overlapping, best first', () => {
    const block = (name: string) =>
      [`function ${name}() {`, '  const total = price + tax;', '  return total;', '}'].join('\n');
    const text = [block('a1'), '', block('a2'), '', block('a3'), '', block('a4')].join('\n');
    const { candidates } = rankedCandidates(text, block('a3').replace('total', 'totall'));
    expect(candidates.length).toBe(3);
    const scores = candidates.map((c) => c.score);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        const a = candidates[i];
        const b = candidates[j];
        expect(a && b && (a.end < b.start || b.end < a.start)).toBe(true);
      }
    }
  });
});

describe('missText budget', () => {
  it('packs candidates under the char budget and counts what it omits', () => {
    const block = (n: number) =>
      Array.from({ length: 40 }, (_, i) => `const v${n}_${i} = "${'x'.repeat(1800)}";`).join('\n');
    const text = [block(1), block(2), block(3)].join('\n');
    const needle = block(2).replace('v2_0', 'v2_0x');
    const out = missText(1, 'src/big.txt', text, needle);
    expect(out.length).toBeLessThanOrEqual(MAX_RECOVERY_CHARS + 400);
    expect(out).toMatch(/not shown/);
    expect(out).toMatch(/Closest lines are \d+-\d+/);
  });

  it('keeps the pinned header contract for the top candidate', () => {
    const out = missText(1, 'src/f.txt', NEAR_DUP, BETA_NEEDLE);
    expect(out.startsWith('miss: true\n')).toBe(true);
    expect(out).toMatch(/did not match/);
    expect(out).toMatch(/Closest lines are 1-4 \(similarity 0\.\d+\)/);
    expect(out).toMatch(/replace_lines can use expected_hash [a-z2-9]{4}/);
    expect(out).toMatch(/Also close \(similarity 0\.\d+\) lines 6-9:/);
    expect(out).toContain('const sum = price + tax;');
  });
});

describe('ambiguousText', () => {
  const FILE = [
    'function a() {',
    '  setupA();',
    '  return compute(x);',
    '}',
    'function b() {',
    '  setupB();',
    '  return compute(x);',
    '}',
  ].join('\n');

  it('keeps the pinned header and adds distinguishing context per occurrence', () => {
    const out = ambiguousText(
      1,
      'src/f.txt',
      '2 times',
      [
        { start: 3, end: 3 },
        { start: 7, end: 7 },
      ],
      2,
      FILE,
    );
    expect(out).toMatch(
      /edit 1: old_str found 2 times in src\/f\.txt \(at lines 3, 7\); it must match exactly once/,
    );
    expect(out).toContain('setupA();');
    expect(out).toContain('setupB();');
    expect(out).not.toMatch(/expected_hash/);
  });

  it('expands context radius until identical blocks differ', () => {
    const text = ['topA', 'mid', 'same', 'bot', 'topB', 'mid', 'same', 'bot'].join('\n');
    const out = ambiguousText(
      1,
      'src/f.txt',
      '2 times',
      [
        { start: 3, end: 3 },
        { start: 7, end: 7 },
      ],
      2,
      text,
    );
    // Radius 1 blocks (mid/same/bot) are identical; radius 2 reaches topA/topB.
    expect(out).toContain('topA');
    expect(out).toContain('topB');
    expect(out).toMatch(/context lines 1-4/);
    expect(out).toMatch(/context lines 5-8/);
  });

  it('counts occurrences past the shown cap and stays in budget', () => {
    const text = Array.from({ length: 30 }, (_, i) => `hit ${i}\nsame`).join('\n');
    const occurrences = Array.from({ length: 30 }, (_, i) => ({
      start: i * 2 + 2,
      end: i * 2 + 2,
    }));
    const out = ambiguousText(1, 'src/f.txt', '30 times', occurrences, 30, text);
    expect(out).toMatch(/at lines 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, … and 20 more/);
    expect(out).toMatch(/and 25 more occurrences not shown/);
    expect(out.length).toBeLessThanOrEqual(MAX_RECOVERY_CHARS + 400);
  });
});
