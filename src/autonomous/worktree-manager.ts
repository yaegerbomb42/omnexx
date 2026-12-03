import { mkdir, rm, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { GitError } from '../errors.js';
import { git } from '../git/git.js';
import { clearStaleGitLocks } from '../git/locks.js';
import { resolveRef, stageAll } from '../git/repo.js';

/**
 * The worktree genuinely has no committable changes (status pre-check found
 * none). Distinct from other commit failures (stale locks, git errors),
 * which must never be misreported as an empty diff.
 */
export class NoChangesError extends GitError {
  constructor(taskId: string) {
    super(`worktree has no changes to commit for ${taskId}`);
    this.name = 'NoChangesError';
  }
}

/**
 * Worktree manager for the 24/7 autonomous daemon.
 *
 * Every task runs in its own detached worktree under `.omnexx/worktrees/task-<id>` so the
 * user's primary working directory (HEAD, index, files) is never mutated. Progress is
 * checkpointed to `refs/omnexx/wip/<task-id>` via `commit-tree`, which likewise leaves the
 * worktree's HEAD and index alone (a throwaway index does the staging).
 */

export interface WorktreeInfo {
  taskId: string;
  path: string;
  baseSha: string;
}

export interface WorktreeListEntry {
  taskId: string;
  path: string;
  /** HEAD sha of the worktree, when it could be resolved. */
  head?: string | undefined;
  detached: boolean;
}

export interface WorktreeManagerOptions {
  /** Repo the daemon works on. */
  repoRoot: string;
  /** Defaults to `<repoRoot>/.omnexx/worktrees`. */
  worktreesRoot?: string;
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Top-level worktree paths that must never be committed by the ship commit.
 * Found live 2026-11-06: the shipped branch `omnexx/auto/01a1b2f6-5594…`
 * contained `coverage/coverage-summary.json` (written into the worktree by
 * the `--coverage` vitest run) and a `node_modules` symlink pointing at an
 * absolute VM path — both swept in by a blind `git add -A`. `.omnexx/` is
 * daemon state (worktrees, the SQLite store, the review queue), never a fix.
 *
 * Matched on the FIRST path segment only: verification writes these at the
 * worktree root, and a nested `coverage/` inside a real package is not ours
 * to drop. The `node_modules` symlink itself stays on disk — verification
 * in the worktree resolves deps through it — it is only ever excluded from
 * staging, never deleted.
 */
export const SHIP_EXCLUDED_TOP_LEVEL: ReadonlySet<string> = new Set([
  'node_modules',
  'coverage',
  '.omnexx',
]);

/** True when `relPath` (worktree-relative, `/`-separated) is ship-excluded. */
export function isShipExcludedPath(relPath: string): boolean {
  const first = relPath.split('/')[0];
  return first !== undefined && SHIP_EXCLUDED_TOP_LEVEL.has(first);
}

/**
 * Parse `git status --porcelain=v1 -z` output into worktree-relative paths.
 * NUL-separated; a rename/copy entry is `XY <orig>\0<new>\0` — the NEW path
 * is the one to stage (the old one no longer exists on disk).
 */
export function parseStatusPaths(zeroSeparated: string): string[] {
  const paths: string[] = [];
  const fields = zeroSeparated.split('\0').filter((f) => f !== '');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? '';
    if (!/^.. /.test(field)) continue; // rename target: consumed with its status line
    const status = field.slice(0, 2);
    if ((status.includes('R') || status.includes('C')) && i + 1 < fields.length) {
      const target = fields[i + 1];
      if (target !== undefined) paths.push(target);
      i++;
    } else {
      paths.push(field.slice(3));
    }
  }
  return paths;
}

function assertTaskId(taskId: string): void {
  if (!TASK_ID.test(taskId)) throw new GitError(`invalid task id: ${taskId}`);
}

export class WorktreeManager {
  readonly repoRoot: string;
  readonly worktreesRoot: string;

  constructor(options: WorktreeManagerOptions) {
    this.repoRoot = resolve(options.repoRoot);
    this.worktreesRoot = resolve(
      options.worktreesRoot ?? join(this.repoRoot, '.omnexx', 'worktrees'),
    );
  }

  /** Create the manager and prune stale worktrees left by crashed runs. */
  static async boot(options: WorktreeManagerOptions): Promise<WorktreeManager> {
    const manager = new WorktreeManager(options);
    await manager.pruneStale();
    return manager;
  }

  pathFor(taskId: string): string {
    assertTaskId(taskId);
    return join(this.worktreesRoot, `task-${taskId}`);
  }

  wipRef(taskId: string): string {
    assertTaskId(taskId);
    return `refs/omnexx/wip/${taskId}`;
  }

  /**
   * Create a detached worktree for `taskId` at `baseSha`. Creates
   * `.omnexx/worktrees/` when it does not exist.
   */
  async create(taskId: string, baseSha: string): Promise<WorktreeInfo> {
    assertTaskId(taskId);
    const base = await resolveRef(this.repoRoot, baseSha);
    const path = this.pathFor(taskId);
    await mkdir(this.worktreesRoot, { recursive: true });
    // A previous run may have died mid-task (crash, SIGKILL, restart) and
    // left this task's worktree behind; `git worktree add` refuses an
    // existing path, which would fail the retried task before it starts.
    // Clear the stale worktree first — its edits are checkpointed on the
    // wip ref when they exist, and a retried task starts from base anyway.
    await this.destroy(taskId);
    const r = await git(this.repoRoot, ['worktree', 'add', '--detach', path, base], {
      allowFailure: true,
    });
    if (r.exitCode !== 0) {
      throw new GitError(`cannot create worktree for ${taskId}: ${r.stderr.trim()}`);
    }
    // Worktrees are bare checkouts — no node_modules — so nothing in them
    // can run the repo's own tooling (tsc/vitest resolve from the worktree
    // up). Verification runs `npx vitest --coverage` in the worktree, which
    // fails outright without @vitest/coverage-v8 and burns both repair
    // rounds on a defect the executor cannot fix (found live 2026-11-06).
    // Link the main checkout's node_modules in when it exists; the
    // worktree's own files (src/test/package.json) still come from git.
    const repoNodeModules = join(this.repoRoot, 'node_modules');
    if (existsSync(repoNodeModules)) {
      await symlink(repoNodeModules, join(path, 'node_modules'), 'dir').catch(() => undefined);
    }
    return { taskId, path, baseSha: base };
  }

  /**
   * Commit the worktree's current changes (tracked + untracked) on its
   * detached HEAD, for shipping: the shipper pushes HEAD, so uncommitted
   * edits would never leave the machine. Returns the new commit sha.
   *
   * Staging is explicit, never a blind `git add -A`. When `files` is given
   * (the verified file set from the verification pipeline), exactly those
   * files are staged and the staged set is asserted equal to them — the
   * ship commit can never contain a file verification did not judge.
   * Otherwise the file list comes from `git status` read at stage time.
   * Ship-excluded paths (coverage output, the node_modules symlink,
   * .omnexx state) are never staged; a post-stage check resets anything
   * excluded that slipped in.
   *
   * Error classification: a status pre-check distinguishes "no changes"
   * (NoChangesError) from real git failures. Stale locks are cleared before
   * staging and once more before a single commit retry — a stale index.lock
   * must not permanently quarantine a verified task. A commit that still
   * fails throws GitError with the real stderr.
   */
  async commit(taskId: string, message: string, files?: readonly string[]): Promise<string> {
    const path = this.pathFor(taskId);
    // The daemon owns this worktree exclusively and every git call on it is
    // awaited serially, so a lock present here is orphaned by definition —
    // clear it regardless of age (minAgeMs: 0). The age guard in
    // clearStaleGitLocks protects interactive checkouts where a user's git
    // may legitimately be running; that cannot happen here.
    await clearStaleGitLocks(path, { minAgeMs: 0 }).catch(() => undefined);
    const status = await git(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const statusFiles = parseStatusPaths(status.stdout).filter((f) => !isShipExcludedPath(f));
    const toStage =
      files !== undefined
        ? [...new Set(files)].filter((f) => !isShipExcludedPath(f))
        : statusFiles;
    if (toStage.length === 0 || statusFiles.length === 0) {
      throw new NoChangesError(taskId);
    }
    await git(path, ['add', '--', ...toStage]);
    // Belt and braces: if anything excluded got staged anyway, unstage it
    // before the commit rather than shipping it.
    const staged = await git(path, ['diff', '--cached', '--name-only', '-z']);
    const stagedFiles = staged.stdout.split('\0').filter((f) => f !== '');
    const leaked = stagedFiles.filter((f) => isShipExcludedPath(f));
    if (leaked.length > 0) {
      await git(path, ['reset', '-q', '--', ...leaked]);
    }
    if (files !== undefined) {
      const stagedSet = new Set(stagedFiles.filter((f) => !isShipExcludedPath(f)));
      const expected = new Set(toStage);
      const mismatch =
        stagedSet.size !== expected.size || [...expected].some((f) => !stagedSet.has(f));
      if (mismatch) {
        throw new GitError(
          `commit set mismatch for ${taskId}: staged [${[...stagedSet].join(', ')}] != verified [${[...expected].join(', ')}]`,
        );
      }
    }
    const attemptCommit = (): Promise<{ exitCode: number; stderr: string }> =>
      git(
        path,
        [
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=omnexx',
          '-c',
          'user.email=omnexx@users.noreply.invalid',
          'commit',
          '-m',
          message,
        ],
        { allowFailure: true },
      );
    let r = await attemptCommit();
    if (r.exitCode !== 0) {
      // One retry after clearing stale locks (the common transient cause).
      await clearStaleGitLocks(path, { minAgeMs: 0 }).catch(() => undefined);
      r = await attemptCommit();
    }
    if (r.exitCode !== 0) {
      throw new GitError(
        `git commit failed for ${taskId} (exit ${r.exitCode}): ${r.stderr.trim().split('\n')[0] ?? ''}`,
      );
    }
    return (await git(path, ['rev-parse', 'HEAD'])).stdout.trim();
  }

  /**
   * Rebase the worktree's HEAD onto `ontoSha` (the moved target tip). On
   * conflict the rebase is aborted and `{ ok: false }` returned — the caller
   * falls back to a PR so a human resolves it.
   */
  async rebaseOnto(
    taskId: string,
    ontoSha: string,
  ): Promise<{ ok: boolean; headSha?: string }> {
    const path = this.pathFor(taskId);
    await clearStaleGitLocks(path, { minAgeMs: 0 }).catch(() => undefined);
    const r = await git(
      path,
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=omnexx',
        '-c',
        'user.email=omnexx@users.noreply.invalid',
        'rebase',
        ontoSha,
      ],
      { allowFailure: true, timeoutMs: 300_000 },
    );
    if (r.exitCode !== 0) {
      await git(path, ['rebase', '--abort'], { allowFailure: true });
      return { ok: false };
    }
    return { ok: true, headSha: (await git(path, ['rev-parse', 'HEAD'])).stdout.trim() };
  }

  /**
   * Move HEAD to `sha` keeping the working tree (mixed reset): the change
   * becomes uncommitted edits on top of the new base, so verification sees
   * the full diff against it.
   */
  async resetMixedTo(taskId: string, sha: string): Promise<void> {
    const path = this.pathFor(taskId);
    await git(path, ['reset', '--mixed', sha]);
  }

  /**
   * Checkpoint the worktree's current state (tracked + untracked files) to
   * `refs/omnexx/wip/<task-id>` without touching the worktree's HEAD or index.
   * Returns the checkpoint commit sha.
   */
  async checkpoint(taskId: string, message?: string): Promise<string> {
    return (await this.checkpointTree(taskId, message)).commitSha;
  }

  /**
   * Checkpoint and return both the wip commit and its tree hash. The tree is
   * staged with `stageAll` semantics (read-tree HEAD + stageAll into a
   * throwaway index) — the same semantics `workingTreeHash`/`workingTreeDiff`
   * use — so the journal can record this tree hash and boot reconciliation
   * compares like with like. The tree stays GC-reachable through the wip ref
   * (a bare tree object with no ref is prunable).
   */
  async checkpointTree(
    taskId: string,
    message?: string,
  ): Promise<{ commitSha: string; treeHash: string }> {
    const path = this.pathFor(taskId);
    const ref = this.wipRef(taskId);
    const head = (await git(path, ['rev-parse', 'HEAD'], { allowFailure: true })).stdout.trim();
    // Throwaway index: stage the working tree (untracked included) without
    // racing the agent's own index use in this worktree.
    const gitDir = (await git(path, ['rev-parse', '--git-dir'])).stdout.trim();
    const absGitDir = gitDir.startsWith('/') ? gitDir : join(path, gitDir);
    const indexFile = join(absGitDir, `omnexx-wip-index-${taskId}`);
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      await git(path, ['read-tree', head || 'HEAD'], { env, allowFailure: true });
      await stageAll(path, head || 'HEAD', env);
      const tree = (await git(path, ['write-tree'], { env })).stdout.trim();
      const parent = head ? [head] : [];
      const commit = (
        await git(
          path,
          [
            '-c',
            'commit.gpgsign=false',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=omnexx',
            '-c',
            'user.email=omnexx@users.noreply.invalid',
            'commit-tree',
            tree,
            ...parent.flatMap((p) => ['-p', p]),
            '-m',
            message ?? `omnexx wip checkpoint for ${taskId}`,
          ],
          { env },
        )
      ).stdout.trim();
      await git(this.repoRoot, ['update-ref', ref, commit]);
      return { commitSha: commit, treeHash: tree };
    } finally {
      await rm(indexFile, { force: true });
    }
  }

  /** Reset the worktree's files to the tree recorded by a checkpoint. */
  async resetToCheckpoint(taskId: string, treeHash: string): Promise<void> {
    const path = this.pathFor(taskId);
    if (!/^[0-9a-f]{40}$/.test(treeHash)) throw new GitError(`invalid tree hash: ${treeHash}`);
    await git(path, ['read-tree', treeHash]);
    await git(path, ['checkout-index', '-f', '-a']);
    // Drop files the checkpoint does not know about (tracked state is the tree's).
    await git(path, ['clean', '-fd', '-q'], { allowFailure: true });
    // `clean -fd` removes the node_modules symlink when the target repo does
    // not gitignore it; restore it so verification tooling keeps resolving.
    const repoNodeModules = join(this.repoRoot, 'node_modules');
    if (existsSync(repoNodeModules) && !existsSync(join(path, 'node_modules'))) {
      await symlink(repoNodeModules, join(path, 'node_modules'), 'dir').catch(() => undefined);
    }
  }

  /** Remove the worktree and its wip ref. */
  async destroy(taskId: string): Promise<void> {
    const path = this.pathFor(taskId);
    // Clear stale git locks so a worktree left by a killed process cannot wedge
    // the removal (a stale index.lock would otherwise abort `worktree remove`).
    await clearStaleGitLocks(path, { minAgeMs: 0 }).catch(() => undefined);
    await git(this.repoRoot, ['worktree', 'remove', '--force', path], { allowFailure: true });
    await git(this.repoRoot, ['update-ref', '-d', this.wipRef(taskId)], { allowFailure: true });
    await rm(path, { recursive: true, force: true });
    await git(this.repoRoot, ['worktree', 'prune'], { allowFailure: true });
  }

  /** Worktrees under the daemon's root, parsed from `git worktree list --porcelain`. */
  async list(): Promise<WorktreeListEntry[]> {
    const out = await git(this.repoRoot, ['worktree', 'list', '--porcelain'], {
      allowFailure: true,
    });
    if (out.exitCode !== 0) return [];
    const entries: WorktreeListEntry[] = [];
    let current: { path?: string; head?: string; detached?: boolean } = {};
    const flush = (): void => {
      if (!current.path) return;
      const name = basename(current.path);
      const m = /^task-(.+)$/.exec(name);
      if (m && current.path.startsWith(this.worktreesRoot)) {
        entries.push({
          taskId: m[1] ?? '',
          path: current.path,
          ...(current.head ? { head: current.head } : {}),
          detached: current.detached ?? false,
        });
      }
      current = {};
    };
    for (const line of out.stdout.split('\n')) {
      if (line === '') {
        flush();
        continue;
      }
      if (line.startsWith('worktree ')) current.path = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
      else if (line === 'detached') current.detached = true;
    }
    flush();
    return entries;
  }

  /**
   * Prune stale worktrees: git's own prune plus any orphan directory under the
   * daemon root that git no longer knows about (crashed run, manual delete).
   */
  async pruneStale(): Promise<string[]> {
    await git(this.repoRoot, ['worktree', 'prune'], { allowFailure: true });
    const known = new Set((await this.list()).map((e) => resolve(e.path)));
    const removed: string[] = [];
    await mkdir(this.worktreesRoot, { recursive: true });
    const { readdir, stat } = await import('node:fs/promises');
    const names = await readdir(this.worktreesRoot).catch(() => null);
    if (names === null) return removed;
    for (const name of names) {
      if (!name.startsWith('task-')) continue;
      const path = join(this.worktreesRoot, name);
      if (known.has(resolve(path))) continue;
      const isDir = await stat(path).then(
        (s) => s.isDirectory(),
        () => false,
      );
      if (!isDir) continue;
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    }
    return removed;
  }
}
