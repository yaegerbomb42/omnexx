import { createHash } from 'node:crypto';
import type { GateConfig } from '../config/schema.js';
import { workingTreeHash } from '../git/repo.js';
import { compareCodeUnits } from '../providers/cache-pinning.js';
import type { Failure, TestCounts } from './parsers/types.js';

/**
 * Gate pass cache: verify cycles re-run the same gates on unchanged trees constantly
 * (no-op turns, reviews, retries, baseline→cycle), paying full gate wall-time and output
 * every time. A pass is a pure function of (gate definition, environment, tree contents),
 * so a recorded pass can be served again when all three are identical — zero execution,
 * one-line result.
 *
 * Soundness rules:
 * - Only clean passes are stored (exit 0, no timeout); failures are never cached here.
 * - A pass is stored only when the tree hash after execution equals the hash before it:
 *   a gate whose own run changed the tree (build artifacts, generated files) is marked
 *   uncacheable by construction and re-runs next time.
 * - The tree hash is the git tree id of the whole working tree (untracked files included,
 *   gitignored output excluded), so any file change invalidates.
 * - Browser gates are never cached: they start servers, and server state is not in the tree.
 * - `OMNEXX_GATE_CACHE=off` disables lookup and storage.
 *
 * The registry is keyed by worktree path and lives for the process; entries are keyed by
 * (gate definition + env digest, tree hash), so a hit can only serve a pass recorded for
 * exactly this gate, environment, and tree. FIFO-capped per worktree.
 */

/** Git's empty tree: a valid read-tree base in any repo, committed or not. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_ENTRIES = 128;

export interface GatePassEntry {
  /** Label of the run that produced the pass (e.g. `baseline`, `c12`). */
  label: string;
  /** Wall time of the original executed run. */
  durationMs: number;
  failures: Failure[];
  tests?: TestCounts;
  structured: boolean;
}

const caches = new Map<string, Map<string, GatePassEntry>>();

export function gateCacheEnabled(env: Record<string, string>): boolean {
  return (env.OMNEXX_GATE_CACHE ?? process.env.OMNEXX_GATE_CACHE) !== 'off';
}

/**
 * Content hash of the whole working tree, or undefined when it cannot be taken
 * (not a git repo, git unavailable): caching is then skipped, never guessed.
 * Gates check file contents, so the content-addressed tree id suffices here; the
 * bash lease (src/tools/bash-lease.ts) hashes refs+config too, because leaseable
 * git commands change output when those move.
 */
export async function gateTreeHash(cwd: string): Promise<string | undefined> {
  try {
    return await workingTreeHash(cwd, EMPTY_TREE);
  } catch {
    return undefined;
  }
}

function sha256(parts: readonly string[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
}

/** Hash of everything that defines what the gate checks, plus the environment it runs in. */
export function gateDefHash(gate: GateConfig, env: Record<string, string>): string {
  const envDigest = sha256(
    Object.keys(env)
      .sort(compareCodeUnits)
      .map((k) => `${k}=${env[k]}`),
  );
  return sha256([
    gate.name,
    gate.kind,
    gate.run,
    gate.path ?? '',
    gate.parser,
    gate.timeout,
    gate.level,
    String(gate.flaky_reruns),
    gate.url,
    gate.script ?? '',
    gate.requires_script ?? '',
    envDigest,
  ]);
}

function cacheFor(cwd: string): Map<string, GatePassEntry> {
  let cache = caches.get(cwd);
  if (!cache) {
    cache = new Map();
    caches.set(cwd, cache);
  }
  return cache;
}

export function lookupGatePass(
  cwd: string,
  gate: GateConfig,
  env: Record<string, string>,
  treeHash: string,
): GatePassEntry | undefined {
  return caches.get(cwd)?.get(`${gateDefHash(gate, env)}:${treeHash}`);
}

export function storeGatePass(
  cwd: string,
  gate: GateConfig,
  env: Record<string, string>,
  treeHash: string,
  entry: GatePassEntry,
): void {
  const cache = cacheFor(cwd);
  cache.set(`${gateDefHash(gate, env)}:${treeHash}`, entry);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test hook: drop every worktree's entries. */
export function clearGateCaches(): void {
  caches.clear();
}
