/**
 * Checks the `--mode omnexx` path end to end against a stub CLI (no model, no network):
 * metrics come from the run folder, verify runs in the run's worktree, a run that changes nothing
 * fails, a missing provider stops before any task, and a stale dist is caught.
 * Run: node bench/eval/live-selftest.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, distState, ensureDist } from './live.ts';
import { EVAL_TASKS } from './tasks.ts';
import type { EvalSummary } from './types.ts';

const STUB = join(REPO_ROOT, 'bench/eval/fixtures/stub-cli.ts');
const scratch = mkdtempSync(join(tmpdir(), 'omnexx-live-selftest-'));
const argvLog = join(scratch, 'argv.jsonl');

function evalRun(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bench/eval/run.ts'), '--mode', 'omnexx', '--cli', STUB, ...args],
    // An empty config home: the stub, not the user's config, decides what is "configured".
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        OMNEXX_CONFIG_HOME: join(scratch, 'cfg'),
        STUB_ARGV_LOG: argvLog,
        // Task worktrees and run logs land in the scratch dir, removed at the end.
        TMPDIR: scratch,
        OMNEXX_EVAL_RESULTS: join(scratch, 'results'),
        ...env,
      },
    },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// 1. Solved runs: real numbers from state.json/events, verify in the worktree, gate passed through.
const ids = ['cross-file-rename', 'json-persistence-fix'];
const ok = evalRun([
  '--tasks',
  ids.join(','),
  '--run-args',
  '--mode auto --micro-model stubnim:m',
  '--json',
]);
assert.equal(ok.code, 0, ok.err);
const summary = JSON.parse(ok.out) as EvalSummary;
assert.equal(summary.mode, 'omnexx');
assert.match(ok.err, /provider\(s\): stubnim, stubpool/);
assert.equal(summary.passed, 2, JSON.stringify(summary.results));
for (const r of summary.results) {
  const simulate = EVAL_TASKS.find((t) => t.id === r.taskId)?.simulate?.bind(null);
  assert.ok(simulate);
  const sim = await simulate(mkdtempSync(join(scratch, 'sim-')));
  assert.equal(r.tokens_in, sim.tokens_in, 'tokens_in = uncached + cache writes');
  assert.equal(r.tokens_out, sim.tokens_out);
  assert.equal(r.cached, sim.cached);
  assert.equal(r.turns, 3, 'turns counted from events.jsonl');
  assert.ok(r.tool_calls > 0);
  assert.ok(
    r.cache_hit_rate !== undefined &&
      Math.abs(r.cache_hit_rate - sim.cached / (sim.tokens_in + sim.cached)) < 1e-9,
  );
  assert.ok(r.run_dir && readFileSync(join(r.run_dir, 'state.json'), 'utf8').includes('"stub"'));
}
const argv = readFileSync(argvLog, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as string[]);
assert.deepEqual(
  argv.map((a) => a[a.indexOf('--gate') + 1]),
  ['node test/rename.test.mjs', 'node test/store.test.mjs'],
);
assert.ok(argv.every((a) => a.join(' ').includes('--mode auto --micro-model stubnim:m')));
assert.ok(argv.every((a) => a.includes('--goal-file') && a.includes('--budget')));

// 2. A run that changes nothing fails (and the eval exits 1), with the real numbers still reported.
const unsolved = evalRun(['--tasks', 'async-race-fix', '--json'], { STUB_SOLVE: '0' });
assert.equal(unsolved.code, 1);
const us = JSON.parse(unsolved.out) as EvalSummary;
assert.equal(us.passed, 0);
assert.equal(us.results[0]?.tokens_in, 100);

// 3. No provider: stop before any task with a clear message, no results.
const none = evalRun(['--tasks', 'async-race-fix'], { STUB_PROVIDERS: 'none' });
assert.equal(none.code, 1);
assert.match(none.err, /no model provider is configured/);
assert.doesNotMatch(none.out, /PASS/);
const pinned = evalRun(['--tasks', 'async-race-fix', '--model', 'nvidia:x']);
assert.equal(pinned.code, 1);
assert.match(pinned.err, /provider "nvidia", which is not configured/);

// 4. Table output (no --json) has a row per task and a totals row.
const table = evalRun(['--tasks', 'cli-args-bugfix']);
assert.equal(table.code, 0, table.err);
assert.match(table.out, /cli-args-bugfix\s+PASS/);
assert.match(table.out, /TOTAL\s+1\/1/);
assert.match(table.out, /results: .*\/results\/eval-omnexx-.*\.json/);

// 5. Dist freshness: missing, stale and fresh; a stale dist with --no-build is refused.
const root = join(scratch, 'fake-repo');
mkdirSync(join(root, 'src'), { recursive: true });
writeFileSync(join(root, 'package.json'), '{}');
writeFileSync(join(root, 'src/a.ts'), '');
assert.equal(distState(root), 'missing');
mkdirSync(join(root, 'dist'));
writeFileSync(join(root, 'dist/cli.js'), '');
const past = new Date(Date.now() - 60_000);
utimesSync(join(root, 'dist/cli.js'), past, past);
assert.equal(distState(root), 'stale');
assert.throws(() => ensureDist(false, root), /older than src.*npm run build/);
const old = new Date(Date.now() - 120_000);
utimesSync(join(root, 'src/a.ts'), old, old);
utimesSync(join(root, 'package.json'), old, old);
assert.equal(distState(root), 'fresh');

rmSync(scratch, { recursive: true, force: true });
console.log(
  'live-selftest: ok (stub CLI: metrics, worktree verify, gates, unsolved fails, no-provider stops, dist check)',
);
