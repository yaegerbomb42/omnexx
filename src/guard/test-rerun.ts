import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GateResult } from '../verify/gates.js';

const execFileAsync = promisify(execFile);

/**
 * Verify-scoped stagnation guard: an identical test command re-run against an unchanged
 * tree can only reproduce the failure it already produced, so the re-run is answered from
 * the recorded result instead of executing. Any edit changes the tree hash and resets the
 * guard for that command. General tool dead-ends belong to the core DoomLedger; this
 * guard covers test-gate re-runs only, and flaky re-runs bypass it (their whole point is
 * re-executing to see whether the failure moves).
 */

export interface RerunEntry {
  treeHash: string;
  /** Normalized signature of the recorded failure (ratchet.failureSignature). */
  signature: string;
  /** The recorded failing result, returned verbatim (marked stagnant) on a short-circuit. */
  result: GateResult;
  shortCircuits: number;
}

const MAX_ENTRIES = 64;

export class TestRerunGuard {
  private readonly entries = new Map<string, RerunEntry>();

  /** Stable key for one test command within one run scope. */
  key(scope: string, command: string): string {
    return `${scope}\n${command.trim().replace(/\s+/g, ' ')}`;
  }

  /** The recorded failure for `key`, when the tree still hashes to `treeHash`. */
  lookup(key: string, treeHash: string): RerunEntry | undefined {
    const entry = this.entries.get(key);
    if (entry?.treeHash !== treeHash) return undefined;
    entry.shortCircuits++;
    return entry;
  }

  record(key: string, treeHash: string, signature: string, result: GateResult): void {
    if (!this.entries.has(key) && this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { treeHash, signature, result, shortCircuits: 0 });
  }

  /** The command passed (or its context moved on): forget its recorded failure. */
  clear(key: string): void {
    this.entries.delete(key);
  }

  reset(): void {
    this.entries.clear();
  }
}

/** Process-wide guard; runs are distinguished by the scope half of each key. */
export const sharedTestRerunGuard = new TestRerunGuard();

const UNTRACKED_CAP = 100;

/**
 * Content hash of the working tree at `cwd`: tracked diff against HEAD plus untracked
 * files (name, size, mtime). Undefined when git cannot answer — the guard then stays
 * inert rather than guessing. Runs host-side `git` (the worktree is the same mounted
 * tree the sandbox sees, as with exists gates) so hashing never enters the gate
 * executor's command stream.
 */
export async function workingTreeHash(
  cwd: string,
  timeoutMs = 10_000,
): Promise<string | undefined> {
  // No git metadata (a plain directory, a unit test's fake executor): stay inert
  // without spending a subprocess.
  if (!existsSync(join(cwd, '.git'))) return undefined;
  const git = async (args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, timeout: timeoutMs });
      return stdout;
    } catch {
      return undefined;
    }
  };
  const status = await git(['status', '--porcelain=v1']);
  if (status === undefined) return undefined;
  const diff = await git(['diff', '--no-color', 'HEAD']);
  const hash = createHash('sha256');
  // Porcelain lines only: wrappers and hooks may print one-time notices around git
  // output, and a notice must not read as a tree change.
  const porcelain = status.split('\n').filter((l) => /^[ MADRCU?!][ MADRCU?!] /.test(l));
  hash.update(porcelain.join('\n'));
  hash.update('\n');
  hash.update(diff ?? '');
  const untracked = porcelain
    .filter((l) => l.startsWith('?? '))
    .map((l) => l.slice(3).trim())
    .slice(0, UNTRACKED_CAP);
  for (const rel of untracked) {
    try {
      const st = statSync(join(cwd, rel));
      hash.update(`\n${rel}:${st.size}:${Math.round(st.mtimeMs)}`);
    } catch {
      hash.update(`\n${rel}:gone`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}
