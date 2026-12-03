import { describe, expect, it } from 'vitest';
import { withoutQuarantined } from '../../../src/core/think-loop-check.js';
import { fixNote, recallFix } from '../../../src/core/fix-memory.js';
import type { GateResult } from '../../../src/verify/gates.js';
import { judgeGate } from '../../../src/verify/ratchet.js';
import {
  assertionOf,
  classify,
  envHint,
  filesOf,
  hunksFor,
  PACKET_CHARS,
  relevantLines,
  renderTriage,
} from '../../../src/verify/triage.js';

const gate = (failures: GateResult['failures'], over: Partial<GateResult> = {}): GateResult => ({
  name: 'test',
  level: 'ratchet',
  exitCode: failures.length ? 1 : 0,
  timedOut: false,
  durationMs: 1,
  failures,
  structured: true,
  logFile: '/logs/gate-c1-loop1-test.log',
  ...over,
});

const patch = `diff --git a/src/sum.ts b/src/sum.ts
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,3 @@
-export const sum = (a, b) => a + b;
+export const sum = (a, b) => a - b;
diff --git a/src/other.ts b/src/other.ts
--- a/src/other.ts
+++ b/src/other.ts
@@ -1 +1 @@
-x
+y
`;

describe('typed failure triage', () => {
  it('classifies baseline failures as pre-existing, not counted against the agent', () => {
    const r = gate([
      { id: 'old.test > broken', message: 'was broken' },
      { id: 'sum.test > adds', message: 'expected 3, got -1' },
    ]);
    const baseline = { test: { exitCode: 1, timedOut: false, failureIds: ['old.test > broken'] } };
    const input = {
      results: [r],
      verdicts: [judgeGate(r, baseline)],
      baseline,
      flaky: new Set<string>(),
      patch,
    };
    const kinds = classify(input).map((t) => [t.failure.id, t.kind]);
    expect(kinds).toEqual([
      ['old.test > broken', 'pre-existing'],
      ['sum.test > adds', 'real'],
    ]);
    const text = renderTriage(classify(input), input);
    expect(text).toContain('already failing before this run');
    expect(text).toContain('not your job unless the goal says so');
  });

  it('marks quarantined ids flaky, and a gate failing only on them passes', () => {
    const r = gate([{ id: 'net.test > retries', message: 'timeout' }], { level: 'must-pass' });
    const flaky = new Set(['net.test > retries']);
    const kinds = classify({
      results: [r],
      verdicts: [judgeGate(r, undefined)],
      baseline: undefined,
      flaky,
      patch: '',
    });
    expect(kinds[0]?.kind).toBe('flaky');
    const cleaned = withoutQuarantined(r, flaky);
    expect(cleaned.failures).toEqual([]);
    expect(judgeGate(cleaned, undefined).pass).toBe(true);
    expect(withoutQuarantined(r, new Set())).toBe(r);
  });

  it.each([
    ['sh: 1: pytest: not found', 'pytest'],
    ['zsh: command not found: rg', 'rg'],
    ["Error: Cannot find module 'left-pad'", 'left-pad'],
    ["ModuleNotFoundError: No module named 'requests'", 'requests'],
    ['Error: listen EADDRINUSE: address already in use :::3000', 'port'],
    ['environment variable DATABASE_URL is not set', 'DATABASE_URL'],
  ])('gives a typed environment hint for %s', (msg, expected) => {
    expect(envHint(msg)).toContain(expected);
  });

  it('treats an unresolved relative import as a real failure, not a missing dependency', () => {
    expect(envHint("Cannot find module './util'")).toBeUndefined();
  });

  it('builds a compact failure packet: name, assertion, project frames only, the diff hunk', () => {
    const message = [
      'AssertionError: expected -1 to be 3',
      '    at Object.<anonymous> (src/sum.test.ts:4:10)',
      '    at run (node_modules/vitest/dist/runner.js:1:1)',
      '    at src/sum.ts:1:30',
    ].join('\n');
    const r = gate([{ id: 'sum.test > adds', location: 'src/sum.test.ts:4', message }]);
    const input = {
      results: [r],
      verdicts: [judgeGate(r, undefined)],
      baseline: undefined,
      flaky: new Set<string>(),
      patch,
    };
    const text = renderTriage(classify(input), input);
    expect(text).toContain('sum.test > adds');
    expect(text).toContain('expected -1 to be 3');
    expect(text).not.toContain('node_modules');
    expect(text).toContain('Your diff in src/sum.ts');
    expect(text).toContain('+export const sum = (a, b) => a - b;');
    expect(text).not.toContain('src/other.ts');
    expect(text).toContain('read_log /logs/gate-c1-loop1-test.log');
  });

  it('keeps the packet under its size cap however much fails', () => {
    const failures = Array.from({ length: 200 }, (_, i) => ({
      id: `t${i}`,
      message: `AssertionError ${'z'.repeat(500)}\n${'line\n'.repeat(40)}`,
    }));
    const r = gate(failures);
    const input = {
      results: [r],
      verdicts: [judgeGate(r, undefined)],
      baseline: undefined,
      flaky: new Set<string>(),
      patch,
    };
    const text = renderTriage(classify(input), input);
    expect(text.length).toBeLessThanOrEqual(PACKET_CHARS);
    expect(text).toContain('more');
  });

  it('helpers: relevant lines, files, hunks', () => {
    expect(relevantLines('a\nb\nc\nd\n  at x (node_modules/y.js:1:1)')).toEqual(['a', 'b', 'c']);
    expect(filesOf({ id: 'x', message: 'at src/a.ts:1\nat node_modules/b.js:2' })).toEqual([
      'src/a.ts',
    ]);
    expect(hunksFor(patch, 'src/missing.ts')).toBe('');
  });

  it('extracts diff values a head-of-message slice would drop', () => {
    const message = [
      'AssertionError: expected { total: 41 } to deeply equal { total: 42 }',
      '',
      '- Expected',
      '+ Received',
      '',
      '  {',
      '-   "total": 42,',
      '+   "total": 41,',
      '  }',
      '    at Proxy.assert (node_modules/@vitest/expect/dist/index.js:99:5)',
      '    at src/cart.test.ts:18:24',
    ].join('\n');
    const a = assertionOf(message);
    expect(a.expected).toContain('"total": 42');
    expect(a.received).toContain('"total": 41');
    expect(a.frames).toEqual(['src/cart.test.ts:18:24']);
    const lines = relevantLines(message).join('\n');
    expect(lines).toContain('"total": 42');
    expect(lines).toContain('"total": 41');
    expect(lines).not.toContain('node_modules');
  });

  it('extracts every differing line of a multi-key diff, jest headers included', () => {
    const message = [
      'expect(received).toEqual(expected) // deep equality',
      '',
      '    - Expected  - 2',
      '    + Received  + 2',
      '',
      '      Object {',
      '        "items": [',
      '    -     "qty": 3,',
      '    +     "qty": 2,',
      '        ],',
      '    -   "total": 42,',
      '    +   "total": 41,',
      '      }',
      '      at Object.<anonymous> (src/cart.test.ts:16:24)',
    ].join('\n');
    const a = assertionOf(message);
    expect(a.expected).toContain('"qty": 3');
    expect(a.expected).toContain('"total": 42');
    expect(a.received).toContain('"qty": 2');
    expect(a.received).toContain('"total": 41');
    expect(a.headline).toContain('expect(received).toEqual(expected)');
  });

  it('extracts the pytest actual value and its provenance from E lines', () => {
    const message = [
      '    def test_total():',
      '        cart = build_cart([("a", 2)])',
      '>       assert cart.total == 42',
      'E       AssertionError: assert 41 == 42',
      "E        +  where 41 = Cart(items=[Item(sku='a', qty=2)], total=41).total",
      'tests/test_cart.py:9: AssertionError',
    ].join('\n');
    const a = assertionOf(message);
    expect(a.headline).toBe('AssertionError: assert 41 == 42');
    expect(a.received).toBe('41');
    expect(a.expected).toBe('42');
    expect(a.detail.join('\n')).toContain('where 41');
    expect(a.frames).toEqual(['tests/test_cart.py:9']);
  });

  it('extracts labelled values across runners', () => {
    const jest = assertionOf('expect(received).toBe(expected)\n\nExpected: 5\nReceived: 4\n');
    expect(jest.expected).toBe('5');
    expect(jest.received).toBe('4');
    const go = assertionOf('math_test.go:9: got 2 want 3');
    expect(go.received).toBe('2');
    expect(go.expected).toBe('3');
    const cargo = assertionOf('assertion `left == right` failed\n  left: 2\n right: 3');
    expect(cargo.headline).toContain('left == right');
    expect(cargo.received).toBe('2');
    expect(cargo.expected).toBe('3');
  });

  it('compresses a long traceback to assertion + span, retaining the values', () => {
    const frames = Array.from(
      { length: 40 },
      (_, i) => `    at frame${i} (node_modules/lib${i}/index.js:${i + 1}:1)`,
    );
    const message = [
      'AssertionError: expected { total: 41 } to deeply equal { total: 42 }',
      '',
      '- Expected',
      '+ Received',
      '',
      '  {',
      '-   "total": 42,',
      '+   "total": 41,',
      '  }',
      ...frames,
      '    at src/cart.test.ts:18:24',
    ].join('\n');
    const lines = relevantLines(message);
    const text = lines.join('\n');
    expect(text.length).toBeLessThan(message.length * 0.25);
    expect(text).toContain('"total": 42');
    expect(text).toContain('"total": 41');
    expect(text).toContain('src/cart.test.ts:18:24');
    expect(text).not.toContain('node_modules');
  });
});

describe('fix memory', () => {
  it('recalls the fix recorded for a signature, and nothing for another', () => {
    const note = fixNote(
      'gate test: 1 new failure(s) | sum.test > adds',
      'swapped - back to +',
      '2026-10-15',
    );
    expect(note.text.length).toBeLessThanOrEqual(400);
    const notes = [{ ...note, id: 'N1' }];
    expect(recallFix(notes, 'gate test: 1 new failure(s) | sum.test > adds')).toContain(
      'swapped - back to +',
    );
    expect(recallFix(notes, 'something else')).toBeUndefined();
  });
});
