import { describe, expect, it } from 'vitest';
import { bashTool, trimOutput } from '../../../src/tools/bash.js';
import {
  diagnosticDigest,
  parseDiagnostics,
  renderDiagnosticDigest,
  type Diagnostic,
} from '../../../src/tools/diagnostic-digest.js';
import { parseTsc } from '../../../src/verify/parsers/index.js';
import type { GateResult } from '../../../src/verify/gates.js';
import { judgeGate } from '../../../src/verify/ratchet.js';
import { classify, renderTriage } from '../../../src/verify/triage.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

/**
 * A real tsc cascade shape: `User.id` was renamed in src/m-types.ts (the root error,
 * TS2353, sorts mid-alphabet), and six importers repeat the same two symptoms. The old
 * shaping kept the first three errors in output order and lost the root entirely.
 */
function plainCascade(): string {
  const lines: string[] = [];
  for (const f of ['a1', 'a2', 'a3', 'a4'] as const) lines.push(...plainFile(f));
  lines.push(
    "src/m-types.ts(4,12): error TS2353: Object literal may only specify known properties, and 'id' does not exist in type 'User'.",
  );
  for (const f of ['z1', 'z2'] as const) lines.push(...plainFile(f));
  return lines.join('\n');
}

function plainFile(f: string): string[] {
  return [
    `src/${f}.ts(4,39): error TS2339: Property 'id' does not exist on type 'User'.`,
    `src/${f}.ts(5,23): error TS2339: Property 'id' does not exist on type 'User'.`,
    `src/${f}.ts(6,27): error TS2339: Property 'id' does not exist on type 'User'.`,
    `src/${f}.ts(7,36): error TS2339: Property 'id' does not exist on type 'User'.`,
    `src/${f}.ts(8,36): error TS2345: Argument of type 'User' is not assignable to parameter of type 'Order'.`,
    `  Type 'User' is missing the following properties from type 'Order': id, total`,
    `src/${f}.ts(9,25): error TS2339: Property 'id' does not exist on type 'User'.`,
  ];
}

const ESC = String.fromCharCode(27);

function prettyCascade(): string {
  const block = (file: string, line: number, col: number, code: string, msg: string): string =>
    [
      `${ESC}[96m${file}${ESC}[0m:${ESC}[93m${String(line)}${ESC}[0m:${ESC}[93m${String(col)}${ESC}[0m - ${ESC}[91merror${ESC}[0m${ESC}[90m ${code}: ${ESC}[0m${msg}`,
      '',
      `${String(line)}   const o: Order = { id: 7, userId: u.id, total: 70 };`,
      '                                        ~~',
      '',
    ].join('\n');
  const fileBlocks = (f: string): string[] => [
    ...([4, 5, 6, 7, 9] as const).map((line) =>
      block(`src/${f}.ts`, line, 25, 'TS2339', "Property 'id' does not exist on type 'User'."),
    ),
    block(
      `src/${f}.ts`,
      8,
      36,
      'TS2345',
      "Argument of type 'User' is not assignable to parameter of type 'Order'.",
    ),
  ];
  const blocks: string[] = [];
  for (const f of ['a1', 'a2', 'a3', 'a4'] as const) blocks.push(...fileBlocks(f));
  blocks.push(
    block(
      'src/m-types.ts',
      4,
      12,
      'TS2353',
      "Object literal may only specify known properties, and 'id' does not exist in type 'User'.",
    ),
  );
  for (const f of ['z1', 'z2'] as const) blocks.push(...fileBlocks(f));
  blocks.push(
    [
      'Found 37 errors in 7 files.',
      '',
      'Errors  Files',
      '     6  src/a1.ts:4',
      '     1  src/m-types.ts:4',
    ].join('\n'),
  );
  return blocks.join('\n');
}

const ROOT = 'src/m-types.ts:4:12';

describe('diagnostic digest: tsc cascade', () => {
  it('parses every plain diagnostic with exact counts', () => {
    const diags = parseDiagnostics(plainCascade());
    expect(diags).toHaveLength(37);
    expect(diags[0]).toMatchObject({ file: 'src/a1.ts', line: 4, col: 39, code: 'TS2339' });
    expect(diags.some((d) => d.file === 'src/m-types.ts' && d.code === 'TS2353')).toBe(true);
  });

  it('digests to ≤20% of raw chars with the root cause retained', () => {
    const raw = plainCascade();
    const digest = diagnosticDigest(raw, 'cmd-1');
    expect(digest).toBeDefined();
    expect(digest!.length).toBeLessThanOrEqual(Math.floor(raw.length * 0.2));
    expect(digest).toContain('tsc: 37 errors in 7 files (0 warnings)');
    // Root cause: file:line:col + code, so the model can edit the cause next turn.
    expect(digest).toContain(ROOT);
    expect(digest).toContain('TS2353');
    // First raw diagnostic is always shown.
    expect(digest).toContain('src/a1.ts:4:39');
    // Cascade copies collapse to one pattern line.
    expect(digest).toContain('same pattern in src/a2.ts');
    expect(digest).toContain('(×5)');
  });

  it('keeps counts exact: shown + elided = parsed total', () => {
    const r = renderDiagnosticDigest(parseDiagnostics(plainCascade()), { logId: 'cmd-1' });
    expect(r.errors).toBe(37);
    expect(r.warnings).toBe(0);
    expect(r.files).toBe(7);
    expect(r.shown + r.elided).toBe(37);
    expect(r.text.length).toBeLessThanOrEqual(1500);
  });

  it('parses pretty output (ANSI + code frames) to the same digest', () => {
    const raw = prettyCascade();
    const diags = parseDiagnostics(raw);
    expect(diags).toHaveLength(37);
    const digest = diagnosticDigest(raw, 'cmd-1');
    expect(digest).toBeDefined();
    expect(digest!.length).toBeLessThanOrEqual(Math.floor(raw.length * 0.2));
    expect(digest).toContain(ROOT);
    expect(digest).toContain('TS2353');
    // Code frames are stripped, not carried into the digest.
    expect(digest).not.toContain('const o: Order');
  });

  it('retains the first diagnostic and exact counts under heavy elision', () => {
    const diags: Diagnostic[] = [];
    for (let f = 0; f < 20; f++)
      for (let i = 0; i < 10; i++)
        diags.push({
          file: `src/f${String(f)}.ts`,
          line: i + 1,
          col: 1,
          code: `TS${String(2000 + f * 10 + i)}`,
          severity: 'error',
          message: `distinct problem ${String(f)}-${String(i)} in module`,
          order: diags.length,
        });
    const r = renderDiagnosticDigest(diags, { logId: 'cmd-9' });
    expect(r.text.length).toBeLessThanOrEqual(1500);
    expect(r.shown + r.elided).toBe(200);
    expect(r.text).toContain('200 errors in 20 files');
    expect(r.text).toContain('src/f0.ts:1:1');
    expect(r.text).toContain('more files');
  });

  it('dedupes identical signatures within a file to a count', () => {
    const raw = [
      "src/x.ts(1,1): error TS2339: Property 'id' does not exist on type 'User'.",
      "src/x.ts(2,1): error TS2339: Property 'id' does not exist on type 'User'.",
      "src/x.ts(3,1): error TS2339: Property 'id' does not exist on type 'User'.",
      "src/x.ts(4,1): error TS2339: Property 'id' does not exist on type 'User'.",
      "src/x.ts(5,1): error TS2339: Property 'id' does not exist on type 'User'.",
      "src/x.ts(6,1): error TS2304: Cannot find name 'foo'.",
    ].join('\n');
    const digest = diagnosticDigest(raw, 'cmd-1');
    expect(digest).toContain('(×5)');
    expect(digest).toContain('TS2304');
    const r = renderDiagnosticDigest(parseDiagnostics(raw));
    expect(r.shown + r.elided).toBe(6);
  });
});

describe('diagnostic digest: fallbacks and other compilers', () => {
  it('leaves small output to generic shaping, which passes both errors through whole', () => {
    const raw = [
      "src/x.ts(1,1): error TS2304: Cannot find name 'foo'.",
      "src/x.ts(2,1): error TS2304: Cannot find name 'bar'.",
    ].join('\n');
    expect(diagnosticDigest(raw, 'cmd-1')).toBeUndefined();
    const shaped = trimOutput(raw, 'cmd-1');
    expect(shaped).toContain("Cannot find name 'foo'");
    expect(shaped).toContain("Cannot find name 'bar'");
    const r = renderDiagnosticDigest(parseDiagnostics(raw));
    expect(r.elided).toBe(0);
    expect(r.shown).toBe(2);
  });

  it('returns undefined for non-diagnostic output (timestamps are not files)', () => {
    expect(diagnosticDigest('hello\nworld\n', 'cmd-1')).toBeUndefined();
    expect(parseDiagnostics('12:30:45: error: something happened')).toHaveLength(0);
    expect(
      diagnosticDigest('12:30:45: error: x\n12:30:46: error: y\n12:30:47: error: z', 'c'),
    ).toBeUndefined();
  });

  it('parses eslint stylish output grouped by file with rule codes', () => {
    const raw = [
      '/repo/src/a.ts',
      '  4:39  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
      '  9:1   error  Missing return type on function  @typescript-eslint/explicit-module-boundary-types',
      '',
      '/repo/src/b.ts',
      '  2:10  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
      '  5:3   warning  Unexpected console statement  no-console',
      '',
      '✖ 4 problems (3 errors, 1 warning)',
    ].join('\n');
    const diags = parseDiagnostics(raw);
    expect(diags).toHaveLength(4);
    const digest = diagnosticDigest(raw, 'cmd-1');
    expect(digest).toContain('eslint: 3 errors in 2 files (1 warnings)');
    expect(digest).toContain('@typescript-eslint/no-explicit-any');
    const r = renderDiagnosticDigest(diags);
    expect(r.shown + r.elided).toBe(4);
  });

  it('parses gcc-style diagnostics', () => {
    const raw = [
      "src/main.c:10:5: error: 'x' undeclared (first use in this function)",
      "src/main.c:12:5: error: 'y' undeclared (first use in this function)",
      "src/util.c:3:1: error: unknown type name 'size_t'",
    ].join('\n');
    const digest = diagnosticDigest(raw, 'cmd-1');
    expect(digest).toContain('diagnostics: 3 errors in 2 files');
    expect(digest).toContain('src/main.c:10:5');
  });
});

describe('diagnostic digest: wiring', () => {
  it('bash tool routes tsc cascades to the digest and keeps failure signaling', async () => {
    const root = await tempDir();
    const base = await toolContext(root);
    const ctx = {
      ...base,
      exec: () =>
        Promise.resolve({
          exitCode: 2,
          timedOut: false,
          aborted: false,
          output: plainCascade(),
          durationMs: 5,
        }),
    } as typeof base;
    const r = await bashTool.run({ command: 'npx tsc --noEmit' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('tsc: 37 errors in 7 files');
    expect(r.content).toContain(ROOT);
    expect(r.content).toContain('TS2353');
    expect(r.content).not.toContain('more compiler errors collapsed');
  });

  it('bash tool leaves non-diagnostic output on the generic path', async () => {
    const root = await tempDir();
    const base = await toolContext(root);
    const ctx = {
      ...base,
      exec: () =>
        Promise.resolve({
          exitCode: 0,
          timedOut: false,
          aborted: false,
          output: 'hello\nworld\n',
          durationMs: 1,
        }),
    } as typeof base;
    const r = await bashTool.run({ command: 'echo hi' }, ctx);
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain('hello\nworld');
  });

  it('parseTsc extracts pretty-format diagnostics for gates', () => {
    const parsed = parseTsc(prettyCascade(), { gate: 'typecheck', exitCode: 2, cwd: '' });
    expect(parsed.structured).toBe(true);
    expect(parsed.failures).toHaveLength(37);
    expect(parsed.failures.some((f) => f.location === ROOT)).toBe(true);
  });

  it('triage renders tsc gate failures root-cause first, test gates unchanged', () => {
    const parsed = parseTsc(plainCascade(), { gate: 'typecheck', exitCode: 2, cwd: '' });
    const r: GateResult = {
      name: 'typecheck',
      level: 'must-pass',
      exitCode: 2,
      timedOut: false,
      durationMs: 1,
      failures: parsed.failures,
      structured: true,
      logFile: '/logs/gate-c1-typecheck.log',
    };
    const input = {
      results: [r],
      verdicts: [judgeGate(r, undefined)],
      baseline: undefined,
      flaky: new Set<string>(),
      patch: '',
    };
    const text = renderTriage(classify(input), input);
    expect(text).toContain('37 errors in 7 files, root-cause first:');
    expect(text).toContain(ROOT);
    expect(text).toContain('same pattern in src/a2.ts');

    const testGate: GateResult = {
      ...r,
      name: 'test',
      failures: [
        { id: 'sum.test > adds', message: 'expected 3, got -1' },
        { id: 'sum.test > subs', message: 'expected 1, got 3' },
        { id: 'sum.test > muls', message: 'expected 6, got 5' },
        { id: 'sum.test > divs', message: 'expected 2, got 9' },
      ],
    };
    const testInput = { ...input, results: [testGate], verdicts: [judgeGate(testGate, undefined)] };
    const testText = renderTriage(classify(testInput), testInput);
    expect(testText).not.toContain('root-cause first');
    expect(testText).toContain('- sum.test > adds');
  });
});
