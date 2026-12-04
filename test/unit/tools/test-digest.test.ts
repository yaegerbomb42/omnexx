import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { trimOutput } from '../../../src/tools/bash.js';
import { testDigest } from '../../../src/tools/test-digest.js';
import { tempDir } from '../../support/tmp.js';

const VITEST_FAIL = `
 RUN  v3.2.4 /repo

 ❯ src/add.test.ts (1 test | 1 failed) 8ms
   × adds two numbers 4ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/add.test.ts > adds two numbers
AssertionError: expected 4 to be 5

- Expected
+ Received

- 5
+ 4

 ❯ node_modules/@vitest/expect/dist/index.js:99:5
 ❯ src/add.test.ts:7:28
      5| describe('add', () => {
      6|   it('adds two numbers', () => {
      7|     expect(add(2, 2)).toBe(5)
       |                            ^
      8|   })

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

 Test Files  1 failed (1)
      Tests  2 passed | 1 failed (3)
   Start at  12:00:00
   Duration  180ms
`;

const JEST_FAIL = `
 FAIL  src/add.test.js
  ● add › adds two numbers

    expect(received).toBe(expected)

    Expected: 5
    Received: 4

      10 |
    > 11 |     expect(add(2, 2)).toBe(5);
         |                        ^
      12 |

      at Object.<anonymous> (node_modules/jest-circus/build/utils.js:100:1)
      at Object.<anonymous> (src/add.test.js:11:24)

Test Suites: 1 failed, 1 total
Tests:       1 failed, 2 passed, 3 total
`;

const PYTEST_FAIL = `
============================= test session starts ==============================
collected 2 items

tests/test_math.py F.                                                   [100%]

=================================== FAILURES ===================================
__________________________________ test_add ___________________________________

    def test_add():
>       assert add(1, 1) == 3
E       AssertionError: assert 2 == 3
E        +  where 2 = add(1, 1)

tests/test_math.py:4: AssertionError
=========================== short test summary info ============================
FAILED tests/test_math.py::test_add - AssertionError: assert 2 == 3
========================= 1 failed, 1 passed in 0.02s ==========================
`;

const GO_FAIL = `
=== RUN   TestAdd
--- FAIL: TestAdd (0.00s)
    math_test.go:9: got 2 want 3
=== RUN   TestSub
--- PASS: TestSub (0.00s)
FAIL
FAIL	example.com/math	0.002s
FAIL
`;

const CARGO_FAIL = `
running 2 tests
test add::tests::adds ... FAILED
test add::tests::zero ... ok

failures:

---- add::tests::adds stdout ----

thread 'add::tests::adds' panicked at src/add.rs:7:5:
assertion \`left == right\` failed
  left: 2
 right: 3
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace


failures:
    add::tests::adds

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

const PASSING_VITEST = [
  ' RUN  v3.2.4 /repo',
  ' ✓ src/add.test.ts (2 tests) 3ms',
  ' ✓ src/sub.test.ts (2 tests) 2ms',
  ' ✓ src/mul.test.ts (2 tests) 2ms',
  ' ✓ src/div.test.ts (2 tests) 2ms',
  ' ✓ src/mod.test.ts (2 tests) 2ms',
  ' Test Files  5 passed (5)',
  '      Tests  12 passed (12)',
  '   Start at  12:00:00',
  '   Duration  180ms',
  '   Typecheck  off',
].join('\n');

function expectDigest(command: string, output: string, name: string, assertion: string): void {
  const out = testDigest(command, output, 'cmd-7');
  expect(out, command).toBeDefined();
  if (!out) return;
  expect(out.length).toBeLessThanOrEqual(1500);
  expect(out).toContain('read_log id="cmd-7"');
  expect(out).toContain(name);
  expect(out).toContain(assertion);
  expect(out).not.toContain('node_modules');
}

describe('testDigest', () => {
  it('vitest: test name, assertion, and the project frame', () => {
    expectDigest('npx vitest run', VITEST_FAIL, 'adds two numbers', 'expected 4 to be 5');
    expect(testDigest('npx vitest run', VITEST_FAIL, 'cmd-7')).toContain('src/add.test.ts:7:28');
  });

  it('jest: test name, assertion, and the project frame', () => {
    // Labelled values render structured (`expected:`/`actual:`) under the expect headline.
    expectDigest('npx jest --ci', JEST_FAIL, 'adds two numbers', 'expected: 5');
    expect(testDigest('npx jest --ci', JEST_FAIL, 'cmd-7')).toContain('actual: 4');
    expect(testDigest('npx jest --ci', JEST_FAIL, 'cmd-7')).toContain('src/add.test.js:11:24');
  });

  it('pytest: test name, assertion, and the project frame', () => {
    expectDigest(
      'python -m pytest tests/test_math.py -q',
      PYTEST_FAIL,
      'tests/test_math.py::test_add',
      'assert 2 == 3',
    );
    expect(testDigest('pytest', PYTEST_FAIL, 'cmd-7')).toContain('tests/test_math.py:4');
  });

  it('go test: test name, assertion, and the project frame', () => {
    expectDigest('go test ./...', GO_FAIL, 'TestAdd', 'got 2 want 3');
    expect(testDigest('go test ./...', GO_FAIL, 'cmd-7')).toContain('math_test.go:9');
  });

  it('cargo test: test name, assertion, and the project frame', () => {
    expectDigest('cargo test --lib', CARGO_FAIL, 'add::tests::adds', 'left == right');
    expect(testDigest('cargo test', CARGO_FAIL, 'cmd-7')).toContain('src/add.rs:7:5');
  });

  it('npm test digests a vitest failure; compound and non-test commands do not', () => {
    expect(testDigest('npm test', VITEST_FAIL, 'cmd-2')).toContain('adds two numbers');
    expect(testDigest('CI=1 npm test -- --run', VITEST_FAIL, 'cmd-2')).toContain(
      'read_log id="cmd-2"',
    );
    expect(testDigest('npm test -- -t "a && b"', VITEST_FAIL, 'cmd-2')).toContain(
      'adds two numbers',
    );
    expect(testDigest('npm test && npm run lint', VITEST_FAIL, 'cmd-2')).toBeUndefined();
    expect(testDigest('npm run lint', VITEST_FAIL, 'cmd-2')).toBeUndefined();
    expect(testDigest('echo hello', VITEST_FAIL, 'cmd-2')).toBeUndefined();
  });

  it('a passing vitest log stays on the trimOutput summary path', () => {
    expect(testDigest('npx vitest run', PASSING_VITEST, 'cmd-1')).toBeUndefined();
    expect(trimOutput(PASSING_VITEST, 'cmd-1').split('\n')[0]).toBe('tests: 12 passed');
  });

  it('keeps the first failures inside 1500 chars and counts the rest', () => {
    const n = 30;
    const blocks = Array.from({ length: n }, (_, i) =>
      [
        ` FAIL  src/big.test.ts > case ${i}`,
        `AssertionError: expected ${i} to be 0 ${'x'.repeat(80)}`,
        ` ❯ src/big.test.ts:${i + 1}:1`,
        '',
      ].join('\n'),
    );
    const output = `${blocks.join('\n')}\n Test Files  1 failed (1)\n      Tests  ${n} failed (${n})\n`;
    const out = testDigest('npm test', output, 'cmd-9');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out.length).toBeLessThanOrEqual(1500);
    expect(out).toContain('read_log id="cmd-9"');
    expect(out).toContain('case 0');
    expect(out).toMatch(/… \d+ more failures omitted/);
    expect(out).not.toContain('case 29');
  });

  it('deduplicates identical failures and annotates with repeats count', () => {
    const repeated = [
      ' FAIL  src/add.test.ts > adds two numbers',
      'AssertionError: expected 4 to be 5',
      ' ❯ src/add.test.ts:7:28',
      '',
      ' FAIL  src/add.test.ts > adds two numbers',
      'AssertionError: expected 4 to be 5',
      ' ❯ src/add.test.ts:7:28',
      '',
      ' Test Files  1 failed (1)',
      '      Tests  2 failed (2)',
    ].join('\n');
    const out = testDigest('npm test', repeated, 'cmd-3');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).toContain('adds two numbers (repeats 2x)');
    expect(out).toContain('src/add.test.ts:7:28');
  });
});

const DEEP_EQUAL_FAIL = `
 RUN  v3.2.4 /repo

 ❯ src/config.test.ts (3 tests | 1 failed) 12ms
   × loads defaults 9ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/config.test.ts > loads defaults
AssertionError: expected { retries: 3, verbose: false } to deeply equal { retries: 5, verbose: false }

- Expected
+ Received

  {
-   "retries": 5,
+   "retries": 3,
    "verbose": false,
  }

 ❯ node_modules/@vitest/expect/dist/index.js:99:5
 ❯ node_modules/@vitest/runner/dist/index.js:1204:11
 ❯ src/config.test.ts:14:22
 ❯ node_modules/@vitest/runner/dist/index.js:1550:3

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

 Test Files  1 failed (1)
      Tests  2 passed | 1 failed (3)
   Start at  12:00:00
   Duration  220ms
`;

describe('testDigest compression depth', () => {
  it('keeps expected/actual values from the diff block, not just the assertion prose', () => {
    const out = testDigest('npx vitest run', DEEP_EQUAL_FAIL, 'cmd-11');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).toContain('expected: "retries": 5,');
    expect(out).toContain('actual: "retries": 3,');
    expect(out).toContain('src/config.test.ts:14:22');
    expect(out).not.toContain('node_modules');
  });

  it('compresses a realistic failure log by at least half', () => {
    const noisy = [
      ...Array.from({ length: 40 }, (_, i) => ` ✓ src/pass${i}.test.ts (2 tests) 3ms`),
      DEEP_EQUAL_FAIL,
      ...Array.from({ length: 20 }, (_, i) => `stderr | worker ${i} booted in ${i * 7}ms`),
    ].join('\n');
    const out = testDigest('npx vitest run', noisy, 'cmd-12');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out.length).toBeLessThanOrEqual(noisy.length / 2);
    expect(out.length).toBeLessThanOrEqual(1200);
    expect(out).toContain('loads defaults');
  });

  it('adds the failing source line from disk when the output shows no code frame', async () => {
    const cwd = await tempDir('omnexx-digest-');
    await mkdir(join(cwd, 'src'), { recursive: true });
    await writeFile(
      join(cwd, 'src', 'calc.ts'),
      'export function add(a: number, b: number): number {\n  return a - b;\n}\n',
    );
    const output = [
      ' FAIL  src/calc.test.ts > adds',
      'AssertionError: expected -1 to be 3',
      ' ❯ src/calc.ts:2:10',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed (1)',
    ].join('\n');
    const out = testDigest('npx vitest run', output, 'cmd-13', { cwd });
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).toContain('src/calc.ts:2:10');
    expect(out).toContain('return a - b;');
  });

  it('unparseable failure output falls back to a trim that still shows the failure', () => {
    const garbage = `${'noise line\n'.repeat(200)}FAIL src/x.test.ts something broke\n${'more noise\n'.repeat(200)}`;
    const out = testDigest('npx vitest run', garbage, 'cmd-14') ?? trimOutput(garbage, 'cmd-14');
    expect(out).toContain('FAIL src/x.test.ts something broke');
  });

  it('keeps every differing line of a multi-key diff, not just the first', () => {
    const output = [
      ' FAIL  test/cart.test.ts > cart > totals',
      'AssertionError: expected { total: 41, items: [ …(2) ] } to deeply equal { total: 42, items: [ …(2) ] }',
      '',
      '- Expected',
      '+ Received',
      '',
      '  {',
      '    "items": [',
      '      {',
      '        "id": 1,',
      '-       "qty": 3,',
      '+       "qty": 2,',
      '      },',
      '    ],',
      '-   "total": 42,',
      '+   "total": 41,',
      '  }',
      '',
      ' ❯ test/cart.test.ts:16:24',
      '',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed (1)',
    ].join('\n');
    const out = testDigest('npx vitest run', output, 'cmd-15');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).toContain('"qty": 3');
    expect(out).toContain('"qty": 2');
    expect(out).toContain('"total": 42');
    expect(out).toContain('"total": 41');
    expect(out).toContain('test/cart.test.ts:16:24');
  });

  it('reads jest diff headers with counts (`- Expected  - 1`)', () => {
    const output = [
      ' FAIL  test/cart.test.ts',
      '  ● cart › totals',
      '',
      '    expect(received).toEqual(expected) // deep equality',
      '',
      '    - Expected  - 1',
      '    + Received  + 1',
      '',
      '      Object {',
      '    -   "total": 42,',
      '    +   "total": 41,',
      '      }',
      '',
      '      at Object.<anonymous> (test/cart.test.ts:16:24)',
      '',
      'Test Suites: 1 failed, 1 total',
      'Tests:       1 failed, 1 total',
    ].join('\n');
    const out = testDigest('npx jest', output, 'cmd-16');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).toContain('"total": 42');
    expect(out).toContain('"total": 41');
    expect(out).toContain('test/cart.test.ts:16:24');
  });

  it('keeps pytest where-provenance alongside the assertion', () => {
    const output = [
      '=================================== FAILURES ===================================',
      '_________________________________ test_total __________________________________',
      '',
      '    def test_total():',
      '>       assert total() == 42',
      'E       assert 41 == 42',
      'E        +  where 41 = total()',
      '',
      'tests/test_cart.py:8: AssertionError',
      '=========================== short test summary info ============================',
      'FAILED tests/test_cart.py::test_total - assert 41 == 42',
      '============================== 1 failed in 0.03s ==============================',
    ].join('\n');
    const out = testDigest('pytest', output, 'cmd-17');
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).toContain('assert 41 == 42');
    expect(out).toContain('where 41 = total()');
    expect(out).toContain('tests/test_cart.py:8');
  });

  it('digests without a log id for task-check output', () => {
    const out = testDigest('npx vitest run', DEEP_EQUAL_FAIL);
    expect(out).toBeDefined();
    if (!out) return;
    expect(out).not.toContain('read_log');
    expect(out).toContain('expected: "retries": 5,');
  });
});
