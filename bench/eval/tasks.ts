import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { FRONTIER_TASKS } from './tasks-frontier.ts';
import { HARD_TASKS } from './tasks-hard.ts';
import type { EvalTask, VerifyResult } from './types.ts';

const execFileAsync = promisify(execFile);

async function runNodeScript(workDir: string, scriptPath: string): Promise<VerifyResult> {
  try {
    await execFileAsync(process.execPath, [scriptPath], { cwd: workDir, timeout: 10_000 });
    return { passed: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { passed: false, reason: msg.slice(0, 300) };
  }
}

export const EVAL_TASKS: EvalTask[] = [
  {
    id: 'multi-step-bugfix',
    gate: 'node test/paginate.test.mjs',
    description: 'Fix off-by-one pagination slice and empty-page handling across two files',
    goal: [
      'In `src/paginate.mjs`, `paginate(items, page, pageSize)` has an off-by-one bug on `start`',
      'and does not clamp `page < 1` to `1`. Fix `src/paginate.mjs` and update `test/paginate.test.mjs`',
      'so all assertions pass when running `node test/paginate.test.mjs`.',
    ].join(' '),
    async setup(workDir: string) {
      await mkdir(join(workDir, 'src'), { recursive: true });
      await mkdir(join(workDir, 'test'), { recursive: true });
      await writeFile(
        join(workDir, 'src/paginate.mjs'),
        [
          'export function paginate(items, page = 1, pageSize = 10) {',
          '  const start = page * pageSize;',
          '  return items.slice(start, start + pageSize);',
          '}',
          '',
        ].join('\n'),
      );
      await writeFile(
        join(workDir, 'test/paginate.test.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { paginate } from '../src/paginate.mjs';",
          '',
          'const data = [1, 2, 3, 4, 5];',
          'assert.deepEqual(paginate(data, 1, 2), [1, 2]);',
          'assert.deepEqual(paginate(data, 2, 2), [3, 4]);',
          'assert.deepEqual(paginate(data, 0, 2), [1, 2]);',
          "console.log('ok');",
          '',
        ].join('\n'),
      );
    },
    async verify(workDir: string) {
      return runNodeScript(workDir, join(workDir, 'test/paginate.test.mjs'));
    },
    async simulate(workDir: string) {
      await writeFile(
        join(workDir, 'src/paginate.mjs'),
        [
          'export function paginate(items, page = 1, pageSize = 10) {',
          '  const safePage = Math.max(1, page);',
          '  const start = (safePage - 1) * pageSize;',
          '  return items.slice(start, start + pageSize);',
          '}',
          '',
        ].join('\n'),
      );
      const t0 = Date.now();
      return {
        events: [
          {
            ts: t0 + 100,
            type: 'turn',
            ms: 90,
            tokens: { uncached: 420, cacheWrite: 0, cacheRead: 800 },
          },
          { ts: t0 + 110, type: 'tool.call', tool: 'read_file', ms: 8 },
          { ts: t0 + 120, type: 'tool.call', tool: 'read_file', ms: 7 },
          {
            ts: t0 + 250,
            type: 'turn',
            ms: 120,
            tokens: { uncached: 310, cacheWrite: 0, cacheRead: 1200 },
          },
          { ts: t0 + 270, type: 'tool.call', tool: 'edit_file', ms: 15 },
          { ts: t0 + 350, type: 'loop.gates', ms: 60 },
        ],
        tokens_in: 730,
        tokens_out: 185,
        cached: 2000,
        usd: 0.0024,
      };
    },
  },
  {
    id: 'multi-step-refactor',
    gate: 'node test/normalize.test.mjs',
    description: 'Extract duplicated email normalization into a shared helper used by two modules',
    goal: [
      'Create `src/normalize.mjs` exporting `normalizeEmail(email)` (trim + lowercase),',
      'and update `src/auth.mjs` and `src/invite.mjs` to import and use it.',
      'Verify with `node test/normalize.test.mjs`.',
    ].join(' '),
    async setup(workDir: string) {
      await mkdir(join(workDir, 'src'), { recursive: true });
      await mkdir(join(workDir, 'test'), { recursive: true });
      await writeFile(
        join(workDir, 'src/auth.mjs'),
        ['export function loginKey(email) {', '  return email.trim().toLowerCase();', '}', ''].join(
          '\n',
        ),
      );
      await writeFile(
        join(workDir, 'src/invite.mjs'),
        [
          'export function inviteKey(email) {',
          '  return email.trim().toLowerCase();',
          '}',
          '',
        ].join('\n'),
      );
      await writeFile(
        join(workDir, 'test/normalize.test.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { loginKey } from '../src/auth.mjs';",
          "import { inviteKey } from '../src/invite.mjs';",
          '',
          "assert.equal(loginKey('  Alice@Example.COM '), 'alice@example.com');",
          "assert.equal(inviteKey('  Bob@Example.COM '), 'bob@example.com');",
          "console.log('ok');",
          '',
        ].join('\n'),
      );
    },
    async verify(workDir: string) {
      const normCheck = await runNodeScript(workDir, join(workDir, 'test/normalize.test.mjs'));
      if (!normCheck.passed) return normCheck;
      try {
        const authSrc = await readFile(join(workDir, 'src/auth.mjs'), 'utf8');
        const inviteSrc = await readFile(join(workDir, 'src/invite.mjs'), 'utf8');
        if (!authSrc.includes('normalize.mjs') || !inviteSrc.includes('normalize.mjs')) {
          return { passed: false, reason: 'auth.mjs or invite.mjs does not import normalize.mjs' };
        }
        return { passed: true };
      } catch (err: unknown) {
        return { passed: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    async simulate(workDir: string) {
      await writeFile(
        join(workDir, 'src/normalize.mjs'),
        [
          'export function normalizeEmail(email) {',
          '  return email.trim().toLowerCase();',
          '}',
          '',
        ].join('\n'),
      );
      await writeFile(
        join(workDir, 'src/auth.mjs'),
        [
          "import { normalizeEmail } from './normalize.mjs';",
          'export function loginKey(email) {',
          '  return normalizeEmail(email);',
          '}',
          '',
        ].join('\n'),
      );
      await writeFile(
        join(workDir, 'src/invite.mjs'),
        [
          "import { normalizeEmail } from './normalize.mjs';",
          'export function inviteKey(email) {',
          '  return normalizeEmail(email);',
          '}',
          '',
        ].join('\n'),
      );
      const t0 = Date.now();
      return {
        events: [
          {
            ts: t0 + 100,
            type: 'turn',
            ms: 95,
            tokens: { uncached: 510, cacheWrite: 0, cacheRead: 900 },
          },
          { ts: t0 + 115, type: 'tool.call', tool: 'read_file', ms: 6 },
          { ts: t0 + 125, type: 'tool.call', tool: 'read_file', ms: 6 },
          {
            ts: t0 + 260,
            type: 'turn',
            ms: 130,
            tokens: { uncached: 380, cacheWrite: 0, cacheRead: 1400 },
          },
          { ts: t0 + 275, type: 'tool.call', tool: 'write_file', ms: 10 },
          { ts: t0 + 290, type: 'tool.call', tool: 'edit_file', ms: 10 },
          { ts: t0 + 305, type: 'tool.call', tool: 'edit_file', ms: 10 },
          { ts: t0 + 380, type: 'loop.gates', ms: 55 },
        ],
        tokens_in: 890,
        tokens_out: 240,
        cached: 2300,
        usd: 0.0031,
      };
    },
  },
  {
    id: 'multi-step-feature',
    gate: 'node test/config.test.mjs',
    description: 'Add maxRetries validation option to config parser with unit tests',
    goal: [
      'Update `src/config.mjs` so `parseConfig(raw)` accepts `maxRetries` (default `3`,',
      'must be an integer >= 0, throwing an Error otherwise). Add/update `test/config.test.mjs`',
      'and verify with `node test/config.test.mjs`.',
    ].join(' '),
    async setup(workDir: string) {
      await mkdir(join(workDir, 'src'), { recursive: true });
      await mkdir(join(workDir, 'test'), { recursive: true });
      await writeFile(
        join(workDir, 'src/config.mjs'),
        [
          'export function parseConfig(raw = {}) {',
          '  return {',
          '    timeoutMs: raw.timeoutMs ?? 5000,',
          '  };',
          '}',
          '',
        ].join('\n'),
      );
      await writeFile(
        join(workDir, 'test/config.test.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { parseConfig } from '../src/config.mjs';",
          '',
          'assert.equal(parseConfig().timeoutMs, 5000);',
          'assert.equal(parseConfig().maxRetries, 3);',
          'assert.equal(parseConfig({ maxRetries: 0 }).maxRetries, 0);',
          'assert.throws(() => parseConfig({ maxRetries: -1 }));',
          'assert.throws(() => parseConfig({ maxRetries: 1.5 }));',
          "console.log('ok');",
          '',
        ].join('\n'),
      );
    },
    async verify(workDir: string) {
      return runNodeScript(workDir, join(workDir, 'test/config.test.mjs'));
    },
    async simulate(workDir: string) {
      await writeFile(
        join(workDir, 'src/config.mjs'),
        [
          'export function parseConfig(raw = {}) {',
          '  const maxRetries = raw.maxRetries ?? 3;',
          '  if (!Number.isInteger(maxRetries) || maxRetries < 0) {',
          "    throw new Error('maxRetries must be a non-negative integer');",
          '  }',
          '  return {',
          '    timeoutMs: raw.timeoutMs ?? 5000,',
          '    maxRetries,',
          '  };',
          '}',
          '',
        ].join('\n'),
      );
      const t0 = Date.now();
      return {
        events: [
          {
            ts: t0 + 90,
            type: 'turn',
            ms: 85,
            tokens: { uncached: 400, cacheWrite: 0, cacheRead: 700 },
          },
          { ts: t0 + 100, type: 'tool.call', tool: 'read_file', ms: 7 },
          {
            ts: t0 + 220,
            type: 'turn',
            ms: 110,
            tokens: { uncached: 290, cacheWrite: 0, cacheRead: 1100 },
          },
          { ts: t0 + 235, type: 'tool.call', tool: 'edit_file', ms: 12 },
          { ts: t0 + 300, type: 'loop.gates', ms: 50 },
        ],
        tokens_in: 690,
        tokens_out: 160,
        cached: 1800,
        usd: 0.0021,
      };
    },
  },
  {
    id: 'whitespace-edit-recovery',
    gate: 'node test.mjs',
    description: 'Edit a tab/mixed-indent function without breaking surrounding formatting',
    goal: 'In src/indent.mjs, fix formatRow(cols) so it trims each cell before joining with " | ", preserving the existing tab indentation.',
    async setup(workDir) {
      await mkdir(join(workDir, 'src'), { recursive: true });
      await writeFile(
        join(workDir, 'src/indent.mjs'),
        ['export function formatRow(cols) {', '\treturn cols.join("|");', '}', ''].join('\n'),
      );
      await writeFile(
        join(workDir, 'test.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { formatRow } from './src/indent.mjs';",
          "assert.equal(formatRow([' a ', 'b ']), 'a | b');",
        ].join('\n'),
      );
    },
    async verify(workDir) {
      return runNodeScript(workDir, 'test.mjs');
    },
    async simulate(workDir) {
      await writeFile(
        join(workDir, 'src/indent.mjs'),
        [
          'export function formatRow(cols) {',
          '\treturn cols.map((c) => c.trim()).join(" | ");',
          '}',
          '',
        ].join('\n'),
      );
      const t0 = Date.now();
      return {
        events: [
          {
            ts: t0 + 70,
            type: 'turn',
            ms: 65,
            tokens: { uncached: 300, cacheWrite: 0, cacheRead: 600 },
          },
          { ts: t0 + 80, type: 'tool.call', tool: 'edit_file', ms: 10 },
          { ts: t0 + 140, type: 'loop.gates', ms: 40 },
        ],
        tokens_in: 300,
        tokens_out: 90,
        cached: 600,
        usd: 0.0009,
      };
    },
  },
  {
    id: 'noisy-test-triage',
    gate: 'node test.mjs',
    description: 'Diagnose a single failing assertion buried in noisy test output',
    goal: 'Run node test.mjs, find the failing assertion amidst the noisy output, and fix src/clamp.mjs.',
    async setup(workDir) {
      await mkdir(join(workDir, 'src'), { recursive: true });
      await writeFile(
        join(workDir, 'src/clamp.mjs'),
        'export function clamp(v, min, max) {\n  if (v < min) return min;\n  if (v > max) return min;\n  return v;\n}\n',
      );
      await writeFile(
        join(workDir, 'test.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { clamp } from './src/clamp.mjs';",
          'for (let i = 0; i < 50; i++) console.log(`noise line ${i}`);',
          'assert.equal(clamp(5, 0, 10), 5);',
          'assert.equal(clamp(-3, 0, 10), 0);',
          'assert.equal(clamp(15, 0, 10), 10);',
        ].join('\n'),
      );
    },
    async verify(workDir) {
      return runNodeScript(workDir, 'test.mjs');
    },
    async simulate(workDir) {
      await writeFile(
        join(workDir, 'src/clamp.mjs'),
        'export function clamp(v, min, max) {\n  if (v < min) return min;\n  if (v > max) return max;\n  return v;\n}\n',
      );
      const t0 = Date.now();
      return {
        events: [
          {
            ts: t0 + 80,
            type: 'turn',
            ms: 75,
            tokens: { uncached: 350, cacheWrite: 0, cacheRead: 700 },
          },
          { ts: t0 + 95, type: 'tool.call', tool: 'bash', ms: 15 },
          {
            ts: t0 + 180,
            type: 'turn',
            ms: 85,
            tokens: { uncached: 260, cacheWrite: 0, cacheRead: 950 },
          },
          { ts: t0 + 195, type: 'tool.call', tool: 'edit_file', ms: 10 },
          { ts: t0 + 250, type: 'loop.gates', ms: 40 },
        ],
        tokens_in: 610,
        tokens_out: 120,
        cached: 1650,
        usd: 0.0016,
      };
    },
  },
  ...HARD_TASKS,
  ...FRONTIER_TASKS,
];
