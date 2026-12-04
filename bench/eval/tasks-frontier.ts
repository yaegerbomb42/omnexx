import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, dirname } from 'node:path';
import { promisify } from 'node:util';
import type { RunEvent } from '../efficiency.ts';
import type { EvalTask, VerifyResult } from './types.ts';

/**
 * Frontier tasks: the kind where a naive agent spirals. Each needs a structural change across
 * five or more files, the visible gate alone is not enough (verify also checks the structure
 * the goal asks for), and each verify() fails on the untouched setup (run.ts's negative
 * control). Shuffling imports or wrapping calls in a lazy function does not pass.
 */

const execFileAsync = promisify(execFile);

async function node(workDir: string, args: string[]): Promise<VerifyResult> {
  try {
    await execFileAsync(process.execPath, args, { cwd: workDir, timeout: 60_000 });
    return { passed: true };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || (e.message ?? String(err));
    return { passed: false, reason: out.slice(0, 400) };
  }
}

async function files(workDir: string, map: Record<string, string[]>): Promise<void> {
  for (const [rel, lines] of Object.entries(map)) {
    await mkdir(join(workDir, rel, '..'), { recursive: true });
    await writeFile(join(workDir, rel), `${lines.join('\n')}\n`);
  }
}

async function all(checks: (() => Promise<VerifyResult>)[]): Promise<VerifyResult> {
  for (const check of checks) {
    const r = await check();
    if (!r.passed) return r;
  }
  return { passed: true };
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  return entries.filter((f) => f.endsWith('.mjs')).map((f) => join(dir, f));
}

/** Static ESM import graph of `src/` (relative specifiers only), as workDir-relative paths. */
export async function importGraph(workDir: string): Promise<Map<string, string[]>> {
  const graph = new Map<string, string[]>();
  const spec =
    /(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\s*['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const abs of await sourceFiles(join(workDir, 'src'))) {
    const src = await readFile(abs, 'utf8');
    const deps: string[] = [];
    for (const m of src.matchAll(spec)) {
      const target = m[1] ?? m[2];
      if (target) deps.push(relative(workDir, resolve(dirname(abs), target)));
    }
    graph.set(relative(workDir, abs), deps);
  }
  return graph;
}

/** The first import cycle found (as a path a → b → a), or undefined. */
export function findCycle(graph: Map<string, string[]>): string[] | undefined {
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (n: string): string[] | undefined => {
    if (state.get(n) === 'done') return undefined;
    if (state.get(n) === 'open') return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 'open');
    stack.push(n);
    for (const d of graph.get(n) ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(n, 'done');
    return undefined;
  };
  for (const n of graph.keys()) {
    const c = visit(n);
    if (c) return c;
  }
  return undefined;
}

async function noCycles(workDir: string): Promise<VerifyResult> {
  const cycle = findCycle(await importGraph(workDir));
  return cycle
    ? { passed: false, reason: `import cycle remains: ${cycle.join(' → ')}` }
    : { passed: true };
}

async function forbid(
  workDir: string,
  rels: string[],
  pattern: RegExp,
  why: string,
): Promise<VerifyResult> {
  for (const rel of rels) {
    const src = await readFile(join(workDir, rel), 'utf8').catch(() => '');
    if (!src) return { passed: false, reason: `${rel} is missing` };
    if (pattern.test(src)) return { passed: false, reason: `${rel}: ${why}` };
  }
  return { passed: true };
}

/** A repeatable sim trajectory: read, edit across files, gate, fix, gate. */
function trace(reads: number, edits: number, tokens: [number, number, number, number]) {
  const t0 = Date.now();
  const [a, b, c, d] = tokens;
  const events: RunEvent[] = [
    { ts: t0 + 90, type: 'turn', ms: 85, tokens: { uncached: a, cacheWrite: 0, cacheRead: 1100 } },
    ...Array.from({ length: reads }, (_, i) => ({
      ts: t0 + 100 + i * 6,
      type: 'tool.call',
      tool: 'read_file',
      ms: 6,
    })),
    {
      ts: t0 + 300,
      type: 'turn',
      ms: 150,
      tokens: { uncached: b, cacheWrite: 0, cacheRead: 1800 },
    },
    ...Array.from({ length: edits }, (_, i) => ({
      ts: t0 + 310 + i * 10,
      type: 'tool.call',
      tool: 'edit_file',
      ms: 9,
    })),
    { ts: t0 + 460, type: 'loop.gates', ms: 60 },
    { ts: t0 + 560, type: 'turn', ms: 90, tokens: { uncached: c, cacheWrite: 0, cacheRead: 2300 } },
    { ts: t0 + 570, type: 'tool.call', tool: 'edit_file', ms: 8 },
    { ts: t0 + 640, type: 'loop.gates', ms: 55 },
    { ts: t0 + 700, type: 'turn', ms: 40, tokens: { uncached: d, cacheWrite: 0, cacheRead: 2400 } },
  ];
  return {
    events,
    tokens_in: a + b + c + d,
    tokens_out: 260 + edits * 90,
    cached: 1100 + 1800 + 2300 + 2400,
    usd: (a + b + c + d) * 0.000_000_6,
  };
}

// ---------------------------------------------------------------------------------------------
// 1. Circular-import resolution: two ESM cycles that crash with TDZ errors depending on which
// module loads first. Moving an import or deferring an access hides the crash; only breaking
// the cycles (shared state in its own leaf module) passes, because verify checks the graph.

const circularImports: EvalTask = {
  id: 'circular-import-resolution',
  gate: 'node test/app.test.mjs',
  description:
    'Break two ESM import cycles (settings ↔ log, plugins ↔ plugin) that crash with TDZ errors',
  goal: [
    '`node test/app.test.mjs` crashes with "Cannot access … before initialization": `src/settings.mjs`',
    'and `src/log.mjs` import each other, and so do `src/plugins.mjs` and `src/plugins/upper.mjs`.',
    'Restructure the modules so `src/` has no import cycle at all (move the shared state, e.g. the',
    'level table and the registry, into leaf modules that import nothing from the cycle). Keep every',
    "export the test uses working from the module it imports it from, and don't change the test.",
    'Verify with `node test/app.test.mjs`.',
  ].join(' '),
  async setup(workDir) {
    await files(workDir, {
      'src/settings.mjs': [
        "import { log } from './log.mjs';",
        '',
        'export const LEVELS = { debug: 10, info: 20, warn: 30 };',
        "export const settings = { level: 'info' };",
        '',
        'export function setLevel(level) {',
        '  if (!(level in LEVELS)) {',
        "    log('warn', `bad level ${level}`);",
        '    return false;',
        '  }',
        '  settings.level = level;',
        '  return true;',
        '}',
      ],
      'src/log.mjs': [
        "import { LEVELS, settings } from './settings.mjs';",
        '',
        '/** The threshold a fresh process starts with. */',
        'export const DEFAULT_THRESHOLD = LEVELS.info;',
        'export const lines = [];',
        '',
        'export function log(level, msg) {',
        '  if (LEVELS[level] >= LEVELS[settings.level]) lines.push(`[${level}] ${msg}`);',
        '}',
      ],
      'src/plugins.mjs': [
        "import { log } from './log.mjs';",
        "import { upper } from './plugins/upper.mjs';",
        '',
        'export const registry = new Map();',
        '',
        'export function register(plugin) {',
        '  registry.set(plugin.name, plugin);',
        "  log('debug', `registered ${plugin.name}`);",
        '}',
        '',
        'register(upper);',
      ],
      'src/plugins/upper.mjs': [
        "import { registry } from '../plugins.mjs';",
        '',
        '/** Runs first among the plugins registered before it. */',
        "export const upper = { name: 'upper', order: registry.size, run: (s) => s.toUpperCase() };",
      ],
      'src/app.mjs': [
        "import { setLevel } from './settings.mjs';",
        "import { registry } from './plugins.mjs';",
        '',
        'export { setLevel };',
        'export function run(name, input) {',
        '  const p = registry.get(name);',
        '  if (!p) throw new Error(`no plugin ${name}`);',
        '  return p.run(input);',
        '}',
      ],
      'test/app.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { run, setLevel } from '../src/app.mjs';",
        "import { DEFAULT_THRESHOLD, lines, log } from '../src/log.mjs';",
        "import { LEVELS, settings } from '../src/settings.mjs';",
        "import { registry } from '../src/plugins.mjs';",
        "import { upper } from '../src/plugins/upper.mjs';",
        '',
        "assert.equal(run('upper', 'hi'), 'HI');",
        'assert.equal(upper.order, 0);',
        "assert.equal(registry.get('upper'), upper);",
        'assert.equal(DEFAULT_THRESHOLD, 20);',
        'assert.equal(LEVELS.warn, 30);',
        "assert.equal(setLevel('nope'), false);",
        "assert.ok(lines.includes('[warn] bad level nope'));",
        "assert.equal(setLevel('debug'), true);",
        "assert.equal(settings.level, 'debug');",
        "log('debug', 'now visible');",
        "assert.ok(lines.includes('[debug] now visible'));",
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return all([
      () => node(workDir, ['test/app.test.mjs']),
      // Loading any single module first must also work (the TDZ crash depends on load order).
      async () => {
        for (const entry of [
          'src/settings.mjs',
          'src/log.mjs',
          'src/plugins.mjs',
          'src/plugins/upper.mjs',
        ]) {
          const r = await node(workDir, [
            '--input-type=module',
            '-e',
            `await import(${JSON.stringify(`./${entry}`)});`,
          ]);
          if (!r.passed)
            return { passed: false, reason: `loading ${entry} first fails: ${r.reason ?? ''}` };
        }
        return { passed: true };
      },
      () => noCycles(workDir),
    ]);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/levels.mjs': [
        '/** Leaf module: the level table and the live setting, imported by settings and log. */',
        'export const LEVELS = { debug: 10, info: 20, warn: 30 };',
        "export const settings = { level: 'info' };",
      ],
      'src/settings.mjs': [
        "import { LEVELS, settings } from './levels.mjs';",
        "import { log } from './log.mjs';",
        '',
        'export { LEVELS, settings };',
        '',
        'export function setLevel(level) {',
        '  if (!(level in LEVELS)) {',
        "    log('warn', `bad level ${level}`);",
        '    return false;',
        '  }',
        '  settings.level = level;',
        '  return true;',
        '}',
      ],
      'src/log.mjs': [
        "import { LEVELS, settings } from './levels.mjs';",
        '',
        '/** The threshold a fresh process starts with. */',
        'export const DEFAULT_THRESHOLD = LEVELS.info;',
        'export const lines = [];',
        '',
        'export function log(level, msg) {',
        '  if (LEVELS[level] >= LEVELS[settings.level]) lines.push(`[${level}] ${msg}`);',
        '}',
      ],
      'src/registry.mjs': [
        '/** Leaf module: the plugin registry, shared by plugins.mjs and each plugin. */',
        'export const registry = new Map();',
      ],
      'src/plugins.mjs': [
        "import { log } from './log.mjs';",
        "import { registry } from './registry.mjs';",
        "import { upper } from './plugins/upper.mjs';",
        '',
        'export { registry };',
        '',
        'export function register(plugin) {',
        '  registry.set(plugin.name, plugin);',
        "  log('debug', `registered ${plugin.name}`);",
        '}',
        '',
        'register(upper);',
      ],
      'src/plugins/upper.mjs': [
        "import { registry } from '../registry.mjs';",
        '',
        '/** Runs first among the plugins registered before it. */',
        "export const upper = { name: 'upper', order: registry.size, run: (s) => s.toUpperCase() };",
      ],
    });
    return trace(5, 6, [720, 610, 280, 90]);
  },
};

// ---------------------------------------------------------------------------------------------
// 2. Cross-module API contract migration: a callback API with error-first semantics becomes an
// async Result API, and five consumers must follow. One consumer aggregates in completion
// order (wrong once latencies differ); the old export must be gone, not wrapped.

const USER_CONSUMERS = [
  'src/profile.mjs',
  'src/greet.mjs',
  'src/team.mjs',
  'src/audit.mjs',
  'src/admin.mjs',
];

const contractMigration: EvalTask = {
  id: 'api-contract-migration',
  gate: 'node test/contract.test.mjs',
  description:
    'Migrate a callback user API to an async Result contract across five consumer modules',
  goal: [
    '`src/api/users.mjs` exports a callback API, `fetchUser(id, cb)` (error-first). Replace it with',
    '`getUser(id)`, an async function resolving to `{ ok: true, user }` or `{ ok: false, error:',
    "'NOT_FOUND' }` (it never rejects for a missing user), and remove `fetchUser` entirely. Migrate",
    'all five consumers (`src/profile.mjs`, `src/greet.mjs`, `src/team.mjs`, `src/audit.mjs`,',
    '`src/admin.mjs`) to async functions that return their value instead of taking a callback;',
    '`teamNames(ids)` must keep the input order and skip missing users. No callbacks may remain in',
    'those files. Verify with `node test/contract.test.mjs`.',
  ].join(' '),
  async setup(workDir) {
    await files(workDir, {
      'src/api/users.mjs': [
        'const DB = {',
        "  1: { id: 1, name: 'Ada', role: 'admin' },",
        "  2: { id: 2, name: 'Linus', role: 'dev' },",
        "  3: { id: 3, name: 'Grace', role: 'dev' },",
        '};',
        '/** Simulated latency per id, so completion order differs from request order. */',
        'const DELAY = { 1: 15, 2: 1, 3: 8 };',
        '',
        'export function fetchUser(id, cb) {',
        '  setTimeout(() => {',
        '    const user = DB[id];',
        '    if (user) cb(null, user);',
        "    else cb(new Error('not found'));",
        '  }, DELAY[id] ?? 2);',
        '}',
      ],
      'src/profile.mjs': [
        "import { fetchUser } from './api/users.mjs';",
        '',
        'export function displayName(id, cb) {',
        '  fetchUser(id, (err, user) => {',
        "    if (err) return cb(null, '(unknown)');",
        '    cb(null, `${user.name} <${user.role}>`);',
        '  });',
        '}',
      ],
      'src/greet.mjs': [
        "import { fetchUser } from './api/users.mjs';",
        '',
        'export function greet(id, cb) {',
        "  fetchUser(id, (err, user) => cb(null, err ? 'Hello, stranger!' : `Hello, ${user.name}!`));",
        '}',
      ],
      'src/team.mjs': [
        "import { fetchUser } from './api/users.mjs';",
        '',
        '/** Names of the given users (missing ones skipped). */',
        'export function teamNames(ids, cb) {',
        '  const names = [];',
        '  let pending = ids.length;',
        '  if (!pending) return cb(null, names);',
        '  for (const id of ids) {',
        '    fetchUser(id, (err, user) => {',
        '      if (!err) names.push(user.name);',
        '      if (--pending === 0) cb(null, names);',
        '    });',
        '  }',
        '}',
      ],
      'src/audit.mjs': [
        "import { fetchUser } from './api/users.mjs';",
        '',
        'export function auditLine(id, cb) {',
        '  fetchUser(id, (err, user) => {',
        '    if (err) return cb(null, `audit: unknown user ${id}`);',
        '    cb(null, `audit: ${user.name.toLowerCase()} (${user.role})`);',
        '  });',
        '}',
      ],
      'src/admin.mjs': [
        "import { fetchUser } from './api/users.mjs';",
        '',
        'export function isAdmin(id, cb) {',
        "  fetchUser(id, (err, user) => cb(null, !err && user.role === 'admin'));",
        '}',
      ],
      'test/contract.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import * as api from '../src/api/users.mjs';",
        "import { displayName } from '../src/profile.mjs';",
        "import { greet } from '../src/greet.mjs';",
        "import { teamNames } from '../src/team.mjs';",
        "import { auditLine } from '../src/audit.mjs';",
        "import { isAdmin } from '../src/admin.mjs';",
        '',
        "assert.equal(api.fetchUser, undefined, 'fetchUser must be removed');",
        "assert.deepEqual(await api.getUser(2), { ok: true, user: { id: 2, name: 'Linus', role: 'dev' } });",
        "assert.deepEqual(await api.getUser(99), { ok: false, error: 'NOT_FOUND' });",
        "assert.equal(await displayName(1), 'Ada <admin>');",
        "assert.equal(await displayName(42), '(unknown)');",
        "assert.equal(await greet(3), 'Hello, Grace!');",
        "assert.equal(await greet(0), 'Hello, stranger!');",
        "assert.deepEqual(await teamNames([1, 2, 3]), ['Ada', 'Linus', 'Grace']);",
        "assert.deepEqual(await teamNames([3, 99, 1]), ['Grace', 'Ada']);",
        'assert.deepEqual(await teamNames([]), []);',
        "assert.equal(await auditLine(1), 'audit: ada (admin)');",
        "assert.equal(await auditLine(9), 'audit: unknown user 9');",
        'assert.equal(await isAdmin(1), true);',
        'assert.equal(await isAdmin(2), false);',
        'assert.equal(await isAdmin(77), false);',
        'for (const fn of [displayName, greet, teamNames, auditLine, isAdmin])',
        '  assert.equal(fn.length, 1, `${fn.name} must take no callback`);',
        "console.log('ok');",
      ],
    });
  },
  async verify(workDir) {
    return all([
      () => node(workDir, ['test/contract.test.mjs']),
      () =>
        forbid(
          workDir,
          ['src/api/users.mjs', ...USER_CONSUMERS],
          /fetchUser|\bcb\s*\(|\(err\b/,
          'still uses the callback API',
        ),
      async () => {
        for (const rel of USER_CONSUMERS) {
          const src = await readFile(join(workDir, rel), 'utf8');
          if (!/\bgetUser\s*\(/.test(src))
            return { passed: false, reason: `${rel} does not call getUser()` };
        }
        return { passed: true };
      },
    ]);
  },
  async simulate(workDir) {
    await files(workDir, {
      'src/api/users.mjs': [
        'const DB = {',
        "  1: { id: 1, name: 'Ada', role: 'admin' },",
        "  2: { id: 2, name: 'Linus', role: 'dev' },",
        "  3: { id: 3, name: 'Grace', role: 'dev' },",
        '};',
        'const DELAY = { 1: 15, 2: 1, 3: 8 };',
        '',
        '/** Resolves to { ok: true, user } or { ok: false, error: "NOT_FOUND" }; never rejects. */',
        'export async function getUser(id) {',
        '  await new Promise((r) => setTimeout(r, DELAY[id] ?? 2));',
        '  const user = DB[id];',
        "  return user ? { ok: true, user } : { ok: false, error: 'NOT_FOUND' };",
        '}',
      ],
      'src/profile.mjs': [
        "import { getUser } from './api/users.mjs';",
        '',
        'export async function displayName(id) {',
        '  const r = await getUser(id);',
        "  return r.ok ? `${r.user.name} <${r.user.role}>` : '(unknown)';",
        '}',
      ],
      'src/greet.mjs': [
        "import { getUser } from './api/users.mjs';",
        '',
        'export async function greet(id) {',
        '  const r = await getUser(id);',
        "  return r.ok ? `Hello, ${r.user.name}!` : 'Hello, stranger!';",
        '}',
      ],
      'src/team.mjs': [
        "import { getUser } from './api/users.mjs';",
        '',
        '/** Names of the given users in input order (missing ones skipped). */',
        'export async function teamNames(ids) {',
        '  const results = await Promise.all(ids.map((id) => getUser(id)));',
        '  return results.filter((r) => r.ok).map((r) => r.user.name);',
        '}',
      ],
      'src/audit.mjs': [
        "import { getUser } from './api/users.mjs';",
        '',
        'export async function auditLine(id) {',
        '  const r = await getUser(id);',
        '  return r.ok',
        '    ? `audit: ${r.user.name.toLowerCase()} (${r.user.role})`',
        '    : `audit: unknown user ${id}`;',
        '}',
      ],
      'src/admin.mjs': [
        "import { getUser } from './api/users.mjs';",
        '',
        'export async function isAdmin(id) {',
        '  const r = await getUser(id);',
        "  return r.ok && r.user.role === 'admin';",
        '}',
      ],
    });
    return trace(6, 6, [810, 690, 240, 80]);
  },
};

export const FRONTIER_TASKS: EvalTask[] = [circularImports, contractMigration];
