import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { multiEditTool, runCandidateTournament, strReplaceTool } from '../../../src/tools/edit.js';
import {
  extractSymbols,
  MAX_OUTLINE_DELTA_CHARS,
  outlineDelta,
  renderOutline,
} from '../../../src/tools/outline.js';
import { renderEditConfirmation } from '../../../src/tools/post-edit.js';
import { replaceLinesTool } from '../../../src/tools/replace-lines.js';
import { disposeCheckers } from '../../../src/tools/ts-check.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

afterAll(disposeCheckers);

const TS_FILE = [
  "import { readFile } from 'node:fs/promises';",
  '',
  'export interface Config {',
  '  name: string;',
  '  retries: number;',
  '}',
  '',
  'export const DEFAULT_RETRIES = 3;',
  '',
  'export function loadConfig(path: string): Config {',
  '  return { name: path, retries: DEFAULT_RETRIES };',
  '}',
  '',
  'export class Runner {',
  '  private count = 0;',
  '',
  '  start(): void {',
  '    this.count++;',
  '  }',
  '',
  '  stop(): void {',
  '    this.count = 0;',
  '  }',
  '}',
  '',
  'export function summarize(cfg: Config): string {',
  "  return cfg.name + ':' + String(cfg.retries);",
  '}',
  '',
  'export async function runAll(paths: string[]): Promise<string[]> {',
  '  const out: string[] = [];',
  '  for (const p of paths) out.push(summarize(loadConfig(p)));',
  '  return out;',
  '}',
  '',
].join('\n');

const PY_FILE = [
  'import os',
  '',
  '',
  'def load_config(path):',
  '    return {"name": path, "retries": 3}',
  '',
  '',
  'class Runner:',
  '    def __init__(self):',
  '        self.count = 0',
  '',
  '    def start(self):',
  '        self.count += 1',
  '',
  '',
  'def summarize(cfg):',
  "    return f\"{cfg['name']}:{cfg['retries']}\"",
  '',
].join('\n');

async function repo(files: Record<string, string>) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return { root, ctx: await toolContext(root) };
}

describe('outlineDelta', () => {
  it('is empty when the symbol map is unchanged', () => {
    const tweak = TS_FILE.replace(
      'return { name: path, retries: DEFAULT_RETRIES };',
      'return { name: path.trim(), retries: DEFAULT_RETRIES };',
    );
    expect(outlineDelta(TS_FILE, tweak, 'src/f.ts')).toBe('');
    expect(outlineDelta(TS_FILE, TS_FILE, 'src/f.ts')).toBe('');
    expect(outlineDelta('plain text\nno symbols\n', 'plain text\nstill none\n')).toBe('');
  });

  it('reports an added symbol with its range and the new line count', () => {
    const after =
      TS_FILE +
      '\nexport function reset(cfg: Config): Config {\n  return { ...cfg, retries: 0 };\n}\n';
    const d = outlineDelta(TS_FILE, after, 'src/f.ts');
    expect(d).toContain('outline delta (file now 39 lines):');
    expect(d).toContain('+ function reset (lines 36-38)');
    // The delta replaces a full re-outline: strictly fewer chars than the map it updates.
    const reOutline = renderOutline(extractSymbols(after), after.split('\n').length);
    expect(d.length).toBeLessThan(reOutline.length);
    expect(d.length).toBeLessThanOrEqual(MAX_OUTLINE_DELTA_CHARS);
  });

  it('reports a grown span and groups the uniform shift below it', () => {
    const after = TS_FILE.replace(
      'export function loadConfig(path: string): Config {\n  return { name: path, retries: DEFAULT_RETRIES };\n}',
      'export function loadConfig(path: string): Config {\n  const name = path.trim();\n  const retries = DEFAULT_RETRIES;\n  return { name, retries };\n}',
    );
    const d = outlineDelta(TS_FILE, after, 'src/f.ts');
    expect(d).toContain('~ function loadConfig (lines 10-12 → lines 10-14)');
    expect(d).toContain(
      'shifted +2: class Runner, method start, method stop, function summarize, function runAll',
    );
    expect(d.split('\n').filter((l) => l.startsWith('shifted'))).toHaveLength(1);
  });

  it('reads an in-place rename as a rename, not a remove plus add', () => {
    const d = outlineDelta(TS_FILE, TS_FILE.replace('loadConfig', 'readConfig'), 'src/f.ts');
    expect(d).toContain('~ function loadConfig → readConfig (lines 10-12)');
    expect(d).not.toContain('- function loadConfig');
    expect(d).not.toContain('+ function readConfig');
  });

  it('falls back to remove plus add when a rename also shifted', () => {
    const after =
      "import { join } from 'node:path';\n" + TS_FILE.replace('loadConfig', 'readConfig');
    const d = outlineDelta(TS_FILE, after, 'src/f.ts');
    expect(d).toContain('- function loadConfig (was lines 10-12)');
    expect(d).toContain('+ function readConfig (lines 11-13)');
    expect(d).not.toContain('→ readConfig');
  });

  it('reports a removed symbol with its old range', () => {
    const after = TS_FILE.replace(
      "export function summarize(cfg: Config): string {\n  return cfg.name + ':' + String(cfg.retries);\n}\n\n",
      '',
    );
    const d = outlineDelta(TS_FILE, after, 'src/f.ts');
    expect(d).toContain('- function summarize (was lines 26-28)');
    expect(d).toContain('~ function runAll (lines 30-34 → lines 26-30)');
  });

  it('compresses an insert-at-top into one shifted line', () => {
    const after =
      "import { join } from 'node:path';\nimport { existsSync } from 'node:fs';\n" + TS_FILE;
    const d = outlineDelta(TS_FILE, after, 'src/f.ts');
    expect(d.split('\n').filter((l) => l.startsWith('shifted'))).toHaveLength(1);
    expect(d).toContain('shifted +2: interface Config');
    expect(d).not.toContain('~ interface Config');
  });

  it('pairs duplicate names by occurrence order', () => {
    const before = [
      'export class A {',
      '  run(): void {',
      '  }',
      '}',
      '',
      'export class B {',
      '  run(): void {',
      '  }',
      '}',
      '',
    ].join('\n');
    const after = before.replace(
      'export class B {',
      'export function mid(): void {}\n\nexport class B {',
    );
    const d = outlineDelta(before, after, 'src/f.ts');
    expect(d).toContain('+ function mid (line 6)');
    // Only B and its run moved; A's run (lines 2-3) must not be reported as shifted.
    expect(d).toContain('~ class B (lines 6-9 → lines 8-11)');
    expect(d).toContain('~ method run (lines 7-8 → lines 9-10)');
    expect(d).not.toContain('lines 2-3 →');
  });

  it('caps the delta at the budget and counts the overflow', () => {
    let after = TS_FILE;
    for (let i = 0; i < 30; i++)
      after += `\nexport function helper${i}(x: number): number {\n  return x + ${i};\n}\n`;
    const d = outlineDelta(TS_FILE, after, 'src/f.ts');
    expect(d.length).toBeLessThanOrEqual(MAX_OUTLINE_DELTA_CHARS);
    const shown = d.split('\n').filter((l) => l.startsWith('+ function helper')).length;
    const m = /… and (\d+) more outline changes \(outline src\/f\.ts for the full map\)/.exec(d);
    expect(m).not.toBeNull();
    expect(shown + Number(m?.[1])).toBe(30);
  });

  it('handles Python defs and classes', () => {
    const after = PY_FILE.replace(
      'class Runner:',
      'def normalize(cfg):\n    return {**cfg, "name": cfg["name"].strip()}\n\n\nclass Runner:',
    );
    const d = outlineDelta(PY_FILE, after, 'a.py');
    expect(d).toContain('+ def normalize (lines 8-9)');
    expect(outlineDelta(PY_FILE, PY_FILE.replace('self.count += 1', 'self.count += 2'))).toBe('');
  });
});

describe('outline delta in edit results', () => {
  it('leaves a non-structural edit result byte-identical to the pre-delta format', async () => {
    const { ctx } = await repo({ 'src/f.ts': TS_FILE });
    const r = await strReplaceTool.run(
      {
        path: 'src/f.ts',
        old_str: 'return { name: path, retries: DEFAULT_RETRIES };',
        new_str: 'return { name: path.trim(), retries: DEFAULT_RETRIES };',
      },
      ctx,
    );
    const after = TS_FILE.replace(
      'return { name: path, retries: DEFAULT_RETRIES };',
      'return { name: path.trim(), retries: DEFAULT_RETRIES };',
    );
    const confirmation = renderEditConfirmation(TS_FILE, after);
    expect(r.content).toBe(`edited src/f.ts (1 replacement)\n\n${confirmation}`);
    expect(r.content).not.toContain('outline delta');
  });

  it('appends the delta after the echo on a structural edit', async () => {
    const { ctx } = await repo({ 'src/f.ts': TS_FILE });
    const r = await strReplaceTool.run(
      {
        path: 'src/f.ts',
        old_str: 'export class Runner {',
        new_str:
          'export function normalize(cfg: Config): Config {\n  return { ...cfg, name: cfg.name.trim() };\n}\n\nexport class Runner {',
      },
      ctx,
    );
    expect(r.content).toMatch(/^edited src\/f\.ts \(1 replacement\)/);
    expect(r.content).toContain('outline delta (file now 39 lines):');
    expect(r.content).toContain('+ function normalize (lines 14-16)');
    expect(r.content).toContain('shifted +4: class Runner');
    // The delta comes after the confirmation, so existing header-anchored parsing still works.
    expect(r.content.indexOf('outline delta')).toBeGreaterThan(r.content.indexOf('hash '));
  });

  it('keeps the map current in one result on a large file, far under re-outline cost', async () => {
    const fns = Array.from({ length: 60 }, (_, i) =>
      [
        `export function fn${i}(x: number): number {`,
        `  const y = x + ${i};`,
        '  return y * 2;',
        '}',
        '',
      ].join('\n'),
    );
    const big = fns.join('\n');
    const { ctx } = await repo({ 'src/big.ts': big });
    const r = await strReplaceTool.run(
      {
        path: 'src/big.ts',
        old_str: 'export function fn30(x: number): number {',
        new_str:
          'export function inserted(x: number): number {\n  return x;\n}\n\nexport function fn30(x: number): number {',
      },
      ctx,
    );
    const deltaAt = r.content.indexOf('outline delta');
    expect(deltaAt).toBeGreaterThan(0);
    const delta = r.content.slice(deltaAt);
    expect(delta).toContain('+ function inserted');
    expect(delta).toContain('shifted +4:');
    expect(delta.length).toBeLessThanOrEqual(MAX_OUTLINE_DELTA_CHARS);
    const after = big.replace(
      'export function fn30(x: number): number {',
      'export function inserted(x: number): number {\n  return x;\n}\n\nexport function fn30(x: number): number {',
    );
    const reOutline = renderOutline(extractSymbols(after), after.split('\n').length);
    expect(delta.length).toBeLessThan(reOutline.length * 0.25);
  });

  it('covers multi_edit and the candidate tournament', async () => {
    const { ctx } = await repo({ 'src/f.ts': TS_FILE });
    const multi = await multiEditTool.run(
      {
        path: 'src/f.ts',
        edits: [
          {
            old_str: 'export const DEFAULT_RETRIES = 3;',
            new_str: 'export const DEFAULT_RETRIES = 5;',
          },
          {
            old_str: 'export function summarize',
            new_str: 'export function describe',
          },
        ],
      },
      ctx,
    );
    expect(multi.content).toContain('~ function summarize → describe (lines 26-28)');

    const tourney = await runCandidateTournament(
      'src/f.ts',
      [
        {
          id: 'add-reset',
          edits: [
            {
              old_str: 'export async function runAll',
              new_str:
                'export function reset(cfg: Config): Config {\n  return { ...cfg, retries: 0 };\n}\n\nexport async function runAll',
            },
          ],
        },
      ],
      ctx,
    );
    expect(tourney.winnerId).toBe('add-reset');
    expect(tourney.output.content).toContain('+ function reset (lines 30-32)');
  });

  it('covers replace_lines, and stays silent when structure is unchanged', async () => {
    const { ctx } = await repo({ 'src/f.ts': TS_FILE });
    const structural = await replaceLinesTool.run(
      {
        path: 'src/f.ts',
        start: 10,
        end: 12,
        new_text:
          'export function loadConfig(path: string): Config {\n  const name = path.trim();\n  return { name, retries: DEFAULT_RETRIES };\n}',
      },
      ctx,
    );
    expect(structural.content).toContain('~ function loadConfig (lines 10-12 → lines 10-13)');
    const plain = await replaceLinesTool.run(
      {
        path: 'src/f.ts',
        start: 11,
        end: 11,
        new_text: '  const name = path.trim().toLowerCase();',
      },
      ctx,
    );
    expect(plain.content).not.toContain('outline delta');
  });
});
