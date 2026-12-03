/**
 * `--mode omnexx` plumbing for the eval: the pre-flight checks that keep a real run honest (a
 * fresh dist/cli.js, a configured provider) and the per-task table of real, measured numbers.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalSummary } from './types.ts';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_CLI = join(REPO_ROOT, 'dist/cli.js');

/** Newest mtime under `dir` (ms), skipping nothing: src/ has no build output in it. */
function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs);
  }
  return newest;
}

export type DistState = 'missing' | 'stale' | 'fresh';

/** Whether dist/cli.js exists and is newer than every file in src/ and package.json. */
export function distState(root = REPO_ROOT): DistState {
  const cli = join(root, 'dist/cli.js');
  if (!existsSync(cli)) return 'missing';
  const src = Math.max(
    newestMtime(join(root, 'src')),
    statSync(join(root, 'package.json')).mtimeMs,
  );
  return statSync(cli).mtimeMs >= src ? 'fresh' : 'stale';
}

/**
 * Make sure the CLI under test is the code in src/: build when dist is missing or stale (unless
 * `build` is false, then refuse with the reason). Returns a one-line note of what happened.
 */
export function ensureDist(build: boolean, root = REPO_ROOT): string {
  const state = distState(root);
  if (state === 'fresh') return 'dist/cli.js is up to date with src/';
  const why =
    state === 'missing' ? 'dist/cli.js is missing' : 'dist/cli.js is older than src/ (stale build)';
  if (!build) throw new Error(`${why}; run \`npm run build\` (or drop --no-build)`);
  console.error(`${why}: running npm run build ...`);
  const r = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: ['ignore', 2, 2] });
  if (r.status !== 0) throw new Error(`npm run build failed (exit ${String(r.status)})`);
  return `${why}; rebuilt with npm run build`;
}

export interface ProviderCheck {
  /** Configured providers that can make a call (a key, a key pool, or no key needed). */
  usable: string[];
  /** What `omnexx providers` printed, for the error message. */
  listing: string;
}

/**
 * The providers the CLI under test would call, read from its own `providers` listing with the
 * config the run will use. A line is usable when it reports a key, a key pool, or no key needed.
 */
export function checkProviders(cli: string, env: NodeJS.ProcessEnv): ProviderCheck {
  const r = spawnSync(process.execPath, [cli, 'providers'], { env, encoding: 'utf8' });
  const listing = `${r.stdout}${r.stderr}`.trim();
  const lines = listing.split('\n');
  const from = lines.indexOf('providers');
  const to = lines.indexOf('roles');
  const usable = lines
    .slice(from + 1, to === -1 ? undefined : to)
    .filter((l) => /(key set|key pool: [1-9]\d*\/\d+ set|no key needed)\s*$/.test(l))
    .map((l) => l.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean);
  return { usable, listing };
}

/** Fail fast (never a fake pass) when no provider can serve the run, or the pinned one is not set up. */
export function requireProvider(check: ProviderCheck, model?: string): string {
  const wanted = model?.includes(':') ? model.split(':')[0] : undefined;
  if (check.usable.length === 0)
    throw new Error(
      [
        'no model provider is configured, so --mode omnexx cannot make a real run.',
        'Set one up first, e.g. `omnexx providers add --url https://integrate.api.nvidia.com/v1 --key-env NVIDIA_API_KEY`,',
        'or point the eval at a config with --config-home <dir>. `omnexx providers` printed:',
        check.listing || '(nothing)',
      ].join('\n'),
    );
  if (wanted && !check.usable.includes(wanted))
    throw new Error(
      `--model ${model ?? ''} names provider "${wanted}", which is not configured with a key (usable: ${check.usable.join(', ')})`,
    );
  return wanted ?? check.usable.join(', ');
}

/** Cache hits as a share of all input tokens (uncached + cache writes + cache reads). */
export function cacheHitRate(tokens_in: number, cached: number): number {
  return tokens_in + cached > 0 ? cached / (tokens_in + cached) : 0;
}

const pad = (v: string | number, n: number) => String(v).padStart(n);

/** The per-task table and totals for a real run. */
export function printLiveTable(summary: EvalSummary): void {
  console.log(`\n=== Live omnexx eval: ${summary.passed}/${summary.total} passed ===`);
  const head = `${'task'.padEnd(24)} ${'ok'.padEnd(4)} ${pad('in', 8)} ${pad('out', 7)} ${pad('cache', 8)} ${pad('hit%', 5)} ${pad('turns', 5)} ${pad('calls', 5)} ${pad('wall s', 7)} ${pad('usd', 7)}`;
  console.log(head);
  console.log('-'.repeat(head.length));
  for (const r of summary.results) {
    console.log(
      `${r.taskId.padEnd(24)} ${(r.passed ? 'PASS' : 'FAIL').padEnd(4)} ${pad(r.tokens_in, 8)} ${pad(r.tokens_out, 7)} ${pad(r.cached, 8)} ${pad((cacheHitRate(r.tokens_in, r.cached) * 100).toFixed(1), 5)} ${pad(r.turns, 5)} ${pad(r.tool_calls, 5)} ${pad((r.wall_ms / 1000).toFixed(1), 7)} ${pad(r.usd.toFixed(4), 7)}`,
    );
    const why = r.error ?? (r.passed ? undefined : r.reason);
    if (why) console.log(`    ${why.slice(0, 300)}`);
  }
  console.log('-'.repeat(head.length));
  console.log(
    `${'TOTAL'.padEnd(24)} ${`${summary.passed}/${summary.total}`.padEnd(4)} ${pad(summary.total_tokens_in, 8)} ${pad(summary.total_tokens_out, 7)} ${pad(summary.total_cached, 8)} ${pad((cacheHitRate(summary.total_tokens_in, summary.total_cached) * 100).toFixed(1), 5)} ${pad(summary.total_turns, 5)} ${pad(
      summary.results.reduce((s, r) => s + r.tool_calls, 0),
      5,
    )} ${pad((summary.total_wall_ms / 1000).toFixed(1), 7)} ${pad(summary.total_usd.toFixed(4), 7)}`,
  );
}
