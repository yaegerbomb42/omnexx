import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bashTool, MAX_OUTPUT_CHARS, trimOutput } from '../../../src/tools/bash.js';
import {
  MAX_RESCUED_LINES,
  RESCUE_BUDGET_CHARS,
  scanSignalLines,
} from '../../../src/tools/middle-rescue.js';
import { cleanOutputLine, foldOutputNoise } from '../../../src/tools/output-compress.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

const noise = (n: number, tag = 'log'): string[] =>
  Array.from({ length: n }, (_, i) => `${tag} line ${i} processed ok`);

/** The live bash path: fold, then trim with the raw output for the rescue scan. */
const liveTrim = (raw: string): string => trimOutput(foldOutputNoise(raw), 'cmd-t', raw);

/** Characters of the rescued block: lines between the omission note and the '…' separator. */
function rescueBlockChars(out: string): number {
  const lines = out.split('\n');
  const note = lines.findIndex((l) => l.includes('lines omitted'));
  const sep = lines.indexOf('…', note);
  return lines.slice(note + 1, sep).join('\n').length;
}

describe('middle-rescue trimming', () => {
  it('rescues a buried error and its stack frames with exact read_log line numbers', () => {
    const lines = [
      ...noise(2499),
      'ERROR: constraint violation on table users (unique email)', // line 2500
      ...noise(599, 'mid'),
      'TypeError: cannot read properties of undefined', // line 3100
      '    at migrate (src/db/migrate.ts:142:11)',
      '    at run (src/db/run.ts:88:3)',
      ...noise(1897, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('L2500: ERROR: constraint violation on table users (unique email)');
    expect(out).toContain('L3100: TypeError: cannot read properties of undefined');
    expect(out).toContain('L3101: at migrate (src/db/migrate.ts:142:11)');
    expect(out).toContain('L3102: at run (src/db/run.ts:88:3)');
    expect(out).toContain('4 signal lines in omitted region (2 errors, 2 stack frames), showing 4');
    expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
    expect(rescueBlockChars(out)).toBeLessThanOrEqual(RESCUE_BUDGET_CHARS);
    // Old trim (first-20 keyword matches, no frames) produced 1047 chars and lost both frames.
    expect(out.length).toBeLessThanOrEqual(1047 + RESCUE_BUDGET_CHARS);
  });

  it('benign "error" prose cannot crowd out a real FATAL', () => {
    const lines = [
      ...noise(100),
      ...Array.from(
        { length: 25 },
        (_, i) => `metrics: error rate 0.00% window ${i}, 0 errors, undefined=0`,
      ),
      ...noise(2000, 'mid'),
      'FATAL: disk quota exceeded writing segment 441', // line 2126
      ...noise(500, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('L2126: FATAL: disk quota exceeded writing segment 441');
    expect(out).not.toContain('error rate');
    expect(out).toContain('1 signal lines in omitted region (1 error), showing 1');
  });

  it('deduplicates repeated errors with counts so distinct errors survive', () => {
    const lines = [
      ...noise(50),
      ...Array.from({ length: 30 }, () => 'error: connection refused to cache'),
      ...noise(1000, 'mid'),
      'Error: schema version mismatch (expected 12, got 9)', // line 1081
      ...noise(300, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('L51: error: connection refused to cache (×30)');
    expect(out).toContain('L1081: Error: schema version mismatch (expected 12, got 9)');
    expect(out).toContain('31 signal lines in omitted region (31 errors), showing 2');
    expect(out).not.toContain('more signal lines');
  });

  it('signal flood: exactly 8 shown, exact remainder, block within budget', () => {
    const lines = [
      ...noise(100),
      ...Array.from({ length: 200 }, (_, i) => `error: failure number ${i}`),
      ...noise(100, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('200 signal lines in omitted region (200 errors), showing 8');
    expect(out).toContain('+192 more signal lines in log');
    expect((out.match(/failure number/g) ?? []).length).toBe(MAX_RESCUED_LINES);
    expect(out).toContain('L101: error: failure number 0');
    expect(out).toContain('L108: error: failure number 7');
    expect(rescueBlockChars(out)).toBeLessThanOrEqual(RESCUE_BUDGET_CHARS);
  });

  it('tier ranking: a late strong error beats early keyword lines for the last slot', () => {
    const lines = [
      ...noise(20),
      ...Array.from({ length: 10 }, (_, i) => `job ${i} cannot proceed, retrying`),
      ...noise(500, 'mid'),
      'ERROR: final write failed permanently', // line 531
      ...noise(50, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('L531: ERROR: final write failed permanently');
    expect(out).toContain('11 signal lines in omitted region (11 errors), showing 8');
    expect(out).toContain('+3 more signal lines in log');
    // Rendered in original line order: the strong error appears after the keyword lines.
    expect(out.indexOf('cannot proceed')).toBeLessThan(out.indexOf('final write failed'));
  });

  it('warnings are rescued, ranked below errors', () => {
    const lines = [
      ...noise(1000),
      'WARN: TLS certificate expires in 2 days',
      'warning: deprecated config key "legacy_mode"',
      ...noise(1000, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('L1001: WARN: TLS certificate expires in 2 days');
    expect(out).toContain('L1002: warning: deprecated config key "legacy_mode"');
    expect(out).toContain('2 signal lines in omitted region (2 warnings), showing 2');
  });

  it('no-signal output is byte-identical to the pre-rescue trim', () => {
    const lines = noise(200);
    const out = liveTrim(lines.join('\n'));
    const expected = [
      ...lines.slice(0, 12),
      `… ${String(200 - 12 - 20)} lines omitted (read_log id="cmd-t" to page through them)`,
      '…',
      ...lines.slice(-20),
    ].join('\n');
    expect(out).toBe(expected);
  });

  it('long head lines cannot slice rescued signal away, and the cap is hard', () => {
    const lines = [
      ...Array.from({ length: 12 }, (_, i) => `head ${i} ${'h'.repeat(480)}`),
      ...noise(1000, 'mid'),
      'ERROR: buried failure that must survive',
      ...Array.from({ length: 20 }, (_, i) => `tail ${i} ${'t'.repeat(480)}`),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('ERROR: buried failure that must survive');
    expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  });

  it('under extreme cap pressure the strongest rescued line survives', () => {
    const lines = [
      ...Array.from({ length: 12 }, (_, i) => `head ${i} ${'h'.repeat(490)}`),
      'FATAL: the one line that matters',
      ...Array.from({ length: 7 }, (_, i) => `warning: minor thing ${i} ${'w'.repeat(180)}`),
      ...noise(300, 'mid'),
      ...Array.from({ length: 20 }, (_, i) => `tail ${i} ${'t'.repeat(490)}`),
    ];
    const out = liveTrim(lines.join('\n'));
    expect(out).toContain('FATAL: the one line that matters');
    expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  });

  it('raw scan recovers compiler errors that folding pre-collapsed', () => {
    const errors = Array.from(
      { length: 6 },
      (_, i) => `src/mod${i}.ts(${i + 1},1): error TS2304: Cannot find name 'x${i}'.`,
    );
    const lines = [...noise(50), ...errors, ...noise(50, 'tail')];
    const raw = lines.join('\n');
    // Folding alone keeps only the first 3 compiler errors; the raw scan counts all 6.
    const foldedOnly = trimOutput(foldOutputNoise(raw), 'cmd-t');
    expect(foldedOnly).not.toContain('mod5.ts');
    const out = liveTrim(raw);
    expect(out).toContain('6 signal lines in omitted region (6 errors), showing 6');
    expect(out).toContain("L56: src/mod5.ts(6,1): error TS2304: Cannot find name 'x5'.");
  });

  it('a signal line already visible in the head is not double-counted', () => {
    const lines = [
      'ERROR: boot failure in module loader',
      ...noise(200),
      'ERROR: boot failure in module loader',
      ...noise(50, 'tail'),
    ];
    const out = liveTrim(lines.join('\n'));
    expect((out.match(/boot failure/g) ?? []).length).toBe(1);
    expect(out).not.toContain('signal lines in omitted region');
  });
});

describe('scanSignalLines tiers', () => {
  const scan = (lines: string[]) => scanSignalLines(lines, 1, new Set(), cleanOutputLine);

  it('classifies strong formats, frames, keywords, and warnings', () => {
    const r = scan([
      'GET /api/users HTTP/1.1 503 Service Unavailable',
      'process exited with code 137',
      '  File "app/main.py", line 42, in <module>',
      '   --> src/lib.rs:10:5',
      'connection to db refused by peer',
      'deprecated: use newApi() instead',
      'all 42 checks passed, 0 errors',
      'plain progress output',
    ]);
    expect(r.total).toBe(6);
    expect(r.byCategory).toEqual({ errors: 3, frames: 2, warnings: 1 });
    expect(r.shown.map((g) => g.lineNo)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('clips rescued lines to 200 chars', () => {
    const r = scan([`ERROR: ${'x'.repeat(400)}`]);
    expect(r.shown[0]?.text.length).toBe(200);
    expect(r.shown[0]?.text.endsWith('…')).toBe(true);
  });
});

describe('bash timeout output', () => {
  it('marks partial output, keeps the tail, and rescues the buried error', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/a.ts'), 'export const a = 1;\n');
    const base = await toolContext(root);
    const output = [
      ...noise(500),
      'ERROR: migration 0042 failed: duplicate key',
      ...noise(500, 'mid'),
      'last line before the kill',
    ].join('\n');
    const ctx = {
      ...base,
      exec: () =>
        Promise.resolve({
          exitCode: 124,
          timedOut: true,
          aborted: false,
          output,
          durationMs: 120_000,
        }),
    } as typeof base;
    const r = await bashTool.run({ command: 'npm run migrate' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed out after \d+s/);
    expect(r.content).toMatch(/partial output \(timed out after \d+s\):/);
    expect(r.content).toContain('L501: ERROR: migration 0042 failed: duplicate key');
    expect(r.content).toContain('last line before the kill');
  });
});
