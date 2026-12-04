import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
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

/** Marker prepended to a replayed bash result so the model knows no re-execution happened. */
export const RERUN_MARKER =
  '[cached: working tree unchanged since this command last ran; edit a file to re-run for real]';

export interface RerunHit {
  /** The tool text the original run returned. */
  text: string;
  failed: boolean;
}

interface CacheEntry extends RerunHit {
  /** Session cwd the stored run executed in (its reported post-run cwd). */
  cwd: string;
}

/** Commands that mutate session env; a replay after one could reproduce the wrong outcome. */
const ENV_MUTATION = /(^|[;&|]\s*)(export|source|\.)\s/;

/**
 * The bash-tool counterpart of the gate guard: identical test commands issued through the
 * bash tool on an unchanged tree replay their recorded result instead of re-executing.
 * Keyed by (repo root, session, command, tree hash) and valid only while the session
 * still sits in the cwd the stored run executed in — `cd` moves it, `export`/`source`
 * clear it. Timed-out runs are never stored (a timeout may be load, not the tree).
 */
export class TestRerunCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly sessionCwd = new Map<string, string>();

  private scope(repoRoot: string, session: string): string {
    return `${repoRoot}\0${session}`;
  }

  private key(repoRoot: string, session: string, command: string, treeHash: string): string {
    return `${this.scope(repoRoot, session)}\0${command}\0${treeHash}`;
  }

  lookup(
    repoRoot: string,
    session: string,
    command: string,
    treeHash: string,
  ): RerunHit | undefined {
    const entry = this.entries.get(this.key(repoRoot, session, command, treeHash));
    if (!entry) return undefined;
    // The session moved since the stored run: the same command would run elsewhere.
    if (this.sessionCwd.get(this.scope(repoRoot, session)) !== entry.cwd) return undefined;
    return { text: entry.text, failed: entry.failed };
  }

  store(
    repoRoot: string,
    session: string,
    command: string,
    treeHash: string,
    text: string,
    failed: boolean,
    cwd: string,
  ): void {
    const key = this.key(repoRoot, session, command, treeHash);
    this.entries.delete(key);
    this.entries.set(key, { text, failed, cwd });
    this.sessionCwd.set(this.scope(repoRoot, session), cwd);
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * Record a completed bash call in the session: track its cwd, and forget cached
   * results when the command mutated the session env they were recorded under.
   */
  noteSession(repoRoot: string, session: string, cwd: string, command: string): void {
    const scope = this.scope(repoRoot, session);
    this.sessionCwd.set(scope, cwd);
    if (ENV_MUTATION.test(command)) {
      for (const key of [...this.entries.keys()]) {
        if (key.startsWith(`${scope}\0`)) this.entries.delete(key);
      }
    }
  }
}

/** Process-wide: one harness process serves one run's tools, keyed by repo root regardless. */
export const sharedTestRerunCache = new TestRerunCache();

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
  const status = await git(['status', '--porcelain=v1', '-uall']);
  if (status === undefined) return undefined;
  const diff = await git(['diff', '--no-color', 'HEAD']);
  const hash = createHash('sha256');
  // Porcelain lines only: wrappers and hooks may print one-time notices around git
  // output, and a notice must not read as a tree change. `-uall` lists every untracked
  // file individually so edits inside new untracked directories change the hash too.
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
      const abs = join(cwd, rel);
      const st = statSync(abs);
      if (st.isFile() && st.size <= 65_536) {
        hash.update(`\n${rel}:${st.size}:`);
        hash.update(readFileSync(abs));
      } else {
        hash.update(`\n${rel}:${st.size}:${st.mtimeMs}`);
      }
    } catch {
      hash.update(`\n${rel}:gone`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}
