/**
 * Negative-constraint ledger: DoomLedger (src/core/doom-breaker.ts) extended with
 * structured dead-end entries. Identical failing calls are answered from the record
 * instead of re-executed. Pins normalization (same failure at a different line → same
 * signature), the 3-block escape hatch, transient exclusions, target extraction,
 * strategy escalation past the trip threshold, and pinned-header rendering.
 */
import { describe, expect, it } from 'vitest';
import {
  DEAD_END_CAP,
  DoomLedger,
  deadEndArgsHash,
  extractTargetPath,
  normalizeErrorSig,
} from '../../../src/core/doom-breaker.js';
import {
  formatPinnedTrajectoryState,
  type TrajectoryState,
} from '../../../src/core/trajectory-router.js';

const fail = (
  ledger: DoomLedger,
  tool: string,
  targetPath: string,
  rawError: string,
  argsHash: string,
  turn: number,
): void => {
  ledger.record(
    { tool, args: argsHash, result: normalizeErrorSig(rawError) },
    { targetPath, turn },
  );
};

describe('normalizeErrorSig', () => {
  it('folds line numbers, counts, and absolute paths into one signature', () => {
    const a = normalizeErrorSig(
      'Error: anchor not found in /home/user/repo/src/edit.ts:120:4 after 3 attempts',
    );
    const b = normalizeErrorSig(
      'Error: anchor not found in /work/other/src/edit.ts:987:12 after 17 attempts',
    );
    expect(a).toBe(b);
    expect(a).toContain('edit.ts');
    expect(a).not.toContain('120');
    expect(a.length).toBeLessThanOrEqual(120);
  });

  it('uses the first lines and collapses whitespace', () => {
    const sig = normalizeErrorSig('  TypeError:   x is not\na function\nstack line');
    expect(sig).toBe('typeerror: x is not a function');
  });
});

describe('deadEndArgsHash', () => {
  it('is stable across key order and differs across values', () => {
    expect(deadEndArgsHash({ path: 'a.ts', old: 'x' })).toBe(
      deadEndArgsHash({ old: 'x', path: 'a.ts' }),
    );
    expect(deadEndArgsHash({ path: 'a.ts', old: 'x' })).not.toBe(
      deadEndArgsHash({ path: 'a.ts', old: 'y' }),
    );
    expect(deadEndArgsHash({ files: [{ path: 'a.ts' }] })).toBe(
      deadEndArgsHash({ files: [{ path: 'a.ts' }] }),
    );
  });
});

describe('extractTargetPath', () => {
  it('reads path-like fields and batched files', () => {
    expect(extractTargetPath('str_replace', { path: './src/x.ts', old: 'a' })).toBe('src/x.ts');
    expect(extractTargetPath('read', { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] })).toBe(
      'src/a.ts',
    );
    expect(extractTargetPath('todo', { items: [] })).toBe('');
  });

  it('takes the first path-like token of a shell command, resolved against cwd', () => {
    expect(extractTargetPath('bash', { command: 'node test/x.test.mjs --watch' })).toBe(
      'test/x.test.mjs',
    );
    expect(extractTargetPath('bash', { command: 'cat /repo/src/x.ts' }, '/repo')).toBe('src/x.ts');
    expect(extractTargetPath('bash', { command: 'cat /elsewhere/x.ts' }, '/repo')).toBe('');
    expect(extractTargetPath('bash', { command: 'FOO=1 npm test' })).toBe('');
  });
});

describe('DoomLedger dead-end entries', () => {
  it('blocks identical repeats, lets different args through, and escapes after 3 blocks', () => {
    const ledger = new DoomLedger();
    const hash = deadEndArgsHash({ path: 'src/x.ts', old: 'nope' });
    fail(ledger, 'str_replace', 'src/x.ts', 'anchor not found at line 12', hash, 1);

    const block1 = ledger.check('str_replace', hash, 'src/x.ts');
    expect(block1).toContain('dead-end recorded: str_replace on src/x.ts already failed');
    expect(block1).toContain('anchor not found at line #');
    expect(block1).toContain('×2');
    expect(ledger.check('str_replace', hash, 'src/x.ts')).toContain('×3');
    // Past the trip threshold the block escalates to the wider-read strategy.
    const block3 = ledger.check('str_replace', hash, 'src/x.ts');
    expect(block3).toContain('×4');
    expect(block3).toContain('Read the target and its neighbors before retrying.');
    // Escape hatch: the 4th check allows one real execution and resets the counter.
    expect(ledger.check('str_replace', hash, 'src/x.ts')).toBeUndefined();
    // It fails again → re-armed; the next repeat blocks.
    fail(ledger, 'str_replace', 'src/x.ts', 'anchor not found at line 40', hash, 5);
    expect(ledger.check('str_replace', hash, 'src/x.ts')).toContain('dead-end recorded');

    // Different arguments are a different call.
    const other = deadEndArgsHash({ path: 'src/x.ts', old: 'different' });
    expect(ledger.check('str_replace', other, 'src/x.ts')).toBeUndefined();
    // A success clears the entry.
    ledger.resolve('str_replace', hash, 'src/x.ts');
    expect(ledger.check('str_replace', hash, 'src/x.ts')).toBeUndefined();
  });

  it('records transient failures but never blocks on them', () => {
    const ledger = new DoomLedger();
    const hash = deadEndArgsHash({ command: 'npm test' });
    fail(ledger, 'bash', '', 'command timed out after 30000ms', hash, 1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.check('bash', hash, '')).toBeUndefined();
    fail(
      ledger,
      'bash',
      '',
      'ECONNRESET while fetching',
      deadEndArgsHash({ command: 'curl x' }),
      2,
    );
    expect(ledger.check('bash', deadEndArgsHash({ command: 'curl x' }), '')).toBeUndefined();
  });

  it('caps at DEAD_END_CAP entries, evicting the oldest', () => {
    const ledger = new DoomLedger();
    for (let i = 0; i < DEAD_END_CAP + 5; i += 1) {
      fail(ledger, 'bash', `src/f${String(i)}.ts`, 'boom', deadEndArgsHash({ i }), i);
    }
    expect(ledger.entries).toHaveLength(DEAD_END_CAP);
    expect(ledger.find('bash', deadEndArgsHash({ i: 0 }), 'src/f0.ts')).toBeUndefined();
    expect(ledger.recent(3).map((e) => e.lastTurn)).toEqual([
      DEAD_END_CAP + 4,
      DEAD_END_CAP + 3,
      DEAD_END_CAP + 2,
    ]);
  });

  it('round-trips through JSON for run-state persistence', () => {
    const ledger = new DoomLedger();
    fail(ledger, 'str_replace', 'src/x.ts', 'anchor not found', 'abc123', 3);
    const restored = new DoomLedger(ledger.toJSON());
    expect(restored.check('str_replace', 'abc123', 'src/x.ts')).toContain('dead-end recorded');
  });

  it('keeps fingerprint counting alongside entries (strategy change at the trip)', () => {
    const ledger = new DoomLedger();
    const action = { tool: 'bash', args: 'h1', result: 'exit code 1' };
    expect(ledger.record(action, { targetPath: '', turn: 1 })).toBeUndefined();
    expect(ledger.record(action, { targetPath: '', turn: 2 })).toBeUndefined();
    const change = ledger.record(action, { targetPath: '', turn: 3 });
    expect(change?.strategy).toBe('different-approach');
    expect(ledger.repeats(action)).toBe(3);
    // resolve clears both the entry and its fingerprints.
    ledger.resolve('bash', 'h1', '');
    expect(ledger.repeats(action)).toBe(0);
    expect(ledger.entries).toHaveLength(0);
  });
});

describe('formatPinnedTrajectoryState with dead ends', () => {
  it('renders up to 8 recent dead-end lines', () => {
    const ledger = new DoomLedger();
    fail(ledger, 'str_replace', 'src/x.ts', 'anchor not found at line 12', 'h1', 1);
    fail(ledger, 'bash', 'test/x.test.mjs', 'exit code 1: 2 failing', 'h2', 2);
    const state: TrajectoryState = {
      goal: 'fix the thing',
      phase: 'execute',
      filesTouched: ['src/x.ts'],
      verifyStatus: 'failed',
      consecutiveMicroFailures: 0,
      deadEnds: ledger.recent(8),
    };
    const header = formatPinnedTrajectoryState(state);
    expect(header).toContain('dead-end: bash test/x.test.mjs — exit code #: # failing ×1');
    expect(header).toContain('dead-end: str_replace src/x.ts — anchor not found at line # ×1');
  });
});
