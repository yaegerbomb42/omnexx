import { execa } from 'execa';
import { readdir, rm, stat } from 'node:fs/promises';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeJsonAtomic } from '../core/atomic.js';
import { killGroup } from '../core/exec.js';
import { git } from '../git/git.js';
import { workingTreeDiff } from '../git/repo.js';
import { matchesAny } from '../security/glob.js';
import { TEST_FILE_PATTERNS } from '../verify/anticheat.js';
import { analyzeFile, exportedSymbolsChanged } from './ast-analysis.js';
import { listFilesRecursive } from './quality-ratchet.js';
import { normalizeModulePath, resolveTestImport } from './verification-pipeline.js';
import { isShipExcludedPath } from './worktree-manager.js';

/**
 * Shipping controller for the 24/7 autonomous daemon.
 *
 * Every finished task is scored and shipped by risk tier. Nothing here touches the user's
 * primary checkout: Tier 1 fast-forwards the autonomous branch by pushing the worktree's
 * HEAD to it (a push is fast-forward-only by default, so a non-FF target falls back to a
 * PR instead of forcing anything), and Tiers 2/3 open pull requests from a pushed branch.
 */

export type ChangeCategory =
  'test-only' | 'dead-code' | 'lint-fix' | 'bug-fix' | 'dep-update' | 'refactor' | 'public-api';

/**
 * Base risk by change category. A bug fix only earns the low 10 when it carries Stage-3
 * revert proof; without proof it is scored as a 25 like any other multi-file change.
 */
export function categoryBaseRisk(category: ChangeCategory, revertProof = false): number {
  switch (category) {
    case 'test-only':
    case 'dead-code':
    case 'lint-fix':
      return 0;
    case 'bug-fix':
      return revertProof ? 10 : 25;
    case 'dep-update':
    case 'refactor':
      return 25;
    case 'public-api':
      return 60;
  }
}

export interface RiskInputs {
  filesChanged: number;
  /** Added + removed lines. */
  netLoCChanged: number;
  /** Most imports any single changed file receives from elsewhere in the repo. */
  maxInboundImports: number;
  category: ChangeCategory;
  /** Stage-3 revert proof present (only matters for `bug-fix`). */
  revertProof?: boolean;
}

export interface RiskScore {
  score: number;
  tier: 1 | 2 | 3;
  breakdown: { files: number; loc: number; imports: number; category: number };
}

/** RiskScore = (FilesChanged * 5) + (NetLoCChanged * 0.3) + (MaxInboundImports * 2.5) + CategoryBaseRisk. */
export function computeRiskScore(input: RiskInputs): RiskScore {
  const files = input.filesChanged * 5;
  const loc = input.netLoCChanged * 0.3;
  const imports = input.maxInboundImports * 2.5;
  const category = categoryBaseRisk(input.category, input.revertProof);
  const score = files + loc + imports + category;
  const tier: 1 | 2 | 3 = score <= 25 ? 1 : score <= 55 ? 2 : 3;
  return { score, tier, breakdown: { files, loc, imports, category } };
}

/**
 * Most inbound imports any single changed file receives from elsewhere in the
 * repo: scan src/** + test/** relative imports (including re-exports),
 * resolve each to a module path, and count edges per module. A change to a
 * widely-imported module is riskier than one to a leaf, and the risk model
 * must see the real number — it previously defaulted to 0.
 *
 * Only importers OUTSIDE the change set count: blast radius is the unchanged
 * code that depends on the changed file. An importer that is itself part of
 * the diff (the task's own new test) is verified together with the change —
 * counting it would penalize a fix for carrying its own proof.
 */
export function computeMaxInboundImports(
  worktreePath: string,
  changedFiles: readonly string[],
): number {
  if (changedFiles.length === 0) return 0;
  const changedSet = new Set(changedFiles);
  const changedModules = new Map<string, string>(); // module key → changed file
  for (const f of changedFiles) changedModules.set(normalizeModulePath(f), f);
  const counts = new Map<string, number>();
  const repoFiles = [
    ...listFilesRecursive(join(worktreePath, 'src'), [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.mts',
      '.mjs',
    ]),
    ...listFilesRecursive(join(worktreePath, 'test'), [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.mts',
      '.mjs',
    ]),
  ];
  for (const abs of repoFiles) {
    const rel = abs.slice(worktreePath.length + 1).replace(/\\/g, '/');
    if (changedSet.has(rel)) continue; // part of the change, not blast radius
    for (const spec of analyzeFile(abs).relativeImports) {
      const resolved = resolveTestImport(rel, spec);
      if (resolved === null) continue;
      const target = changedModules.get(resolved);
      if (target === undefined || target === rel) continue; // not changed, or self-import
      counts.set(resolved, (counts.get(resolved) ?? 0) + 1);
    }
  }
  let max = 0;
  for (const n of counts.values()) max = Math.max(max, n);
  return max;
}

/**
 * Diff stats for a finished task, collected from the worktree against its
 * base, including the real max inbound-import count for the changed files.
 * When the caller already collected the verified diff (the daemon's TOCTOU
 * re-check does), pass it as `precollected` to skip a second collection —
 * unless it contains ship-excluded paths, whose line counts the aggregate
 * cannot un-mix; then collect precisely.
 */
export async function collectChangeStats(
  worktreePath: string,
  baseSha: string,
  precollected?: { files: readonly string[]; linesAdded: number; linesDeleted: number },
): Promise<Omit<RiskInputs, 'category' | 'revertProof'>> {
  if (precollected && !precollected.files.some((f) => isShipExcludedPath(f))) {
    const changedFiles = [...precollected.files];
    return {
      filesChanged: changedFiles.length,
      netLoCChanged: precollected.linesAdded + precollected.linesDeleted,
      maxInboundImports: computeMaxInboundImports(worktreePath, changedFiles),
    };
  }
  const diff = await workingTreeDiff(worktreePath, baseSha);
  // Judge the file set that actually ships: ship-excluded paths (the
  // node_modules symlink, coverage output, .omnexx state) are never
  // committed, so they must not inflate the risk score either. (In a repo
  // whose .gitignore misses node_modules, the symlink alone would add +5
  // to every ship.)
  const changes = diff.changes.filter((c) => !isShipExcludedPath(c.path));
  const netLoCChanged = changes.reduce((s, c) => s + c.added + c.removed, 0);
  const changedFiles = changes.map((c) => c.path);
  return {
    filesChanged: changes.length,
    netLoCChanged,
    maxInboundImports: computeMaxInboundImports(worktreePath, changedFiles),
  };
}

const MANIFEST_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
]);

/**
 * Derive the change category from the actual diff, not the finding kind: a
 * "bugfix" that rewrites a public export is a public-api change and must be
 * scored as one. Rules: all test files ⇒ test-only; manifests/lockfiles only
 * ⇒ dep-update; any changed code file whose exported-symbol set changed ⇒
 * public-api; otherwise the finding-kind fallback.
 */
export function deriveChangeCategory(
  changedFiles: readonly string[],
  readHead: (file: string) => string | undefined,
  readCurrent: (file: string) => string | undefined,
  fallback: ChangeCategory,
): ChangeCategory {
  if (changedFiles.length === 0) return fallback;
  const isTest = (f: string): boolean => matchesAny(f, TEST_FILE_PATTERNS) !== undefined;
  if (changedFiles.every(isTest)) return 'test-only';
  if (changedFiles.every((f) => MANIFEST_FILES.has(f.split('/').pop() ?? f))) return 'dep-update';
  for (const file of changedFiles) {
    if (isTest(file)) continue;
    if (!/\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(file)) continue;
    const before = readHead(file) ?? '';
    const after = readCurrent(file) ?? '';
    if (exportedSymbolsChanged(before, after, file)) return 'public-api';
  }
  // The diff contradicts a low-risk fallback: a "test-only" or "dep-update"
  // finding that changed real source files is at least a bug-fix-level
  // change and must be scored as one.
  const hasSourceChange = changedFiles.some(
    (f) => !isTest(f) && !MANIFEST_FILES.has(f.split('/').pop() ?? f),
  );
  if (hasSourceChange && (fallback === 'test-only' || fallback === 'dep-update')) {
    return 'bug-fix';
  }
  return fallback;
}

export interface ShipTask extends RiskInputs {
  taskId: string;
  worktreePath: string;
  baseSha: string;
  title: string;
  /** Verification receipt (gates, tests) pasted into the PR body. */
  verificationReceipt: string;
  /**
   * Force the PR path even when the risk score earns Tier 1 (e.g. the target
   * branch moved and the rebase conflicted — a human resolves it in the PR).
   * Never forces Tier 1: forcing only ever routes to a human-merged PR.
   */
  forceTier?: 2;
}

export interface ReviewQueueEntry {
  taskId: string;
  tier: 1 | 2 | 3;
  riskScore: number;
  branch: string;
  prUrl?: string | undefined;
  needsHumanApproval: boolean;
  createdAt: number;
}

export interface ShipResult {
  taskId: string;
  tier: 1 | 2 | 3;
  riskScore: number;
  branch: string;
  merged: boolean;
  /**
   * What actually happened. The daemon must not infer this from `prUrl` /
   * `merged` alone: a pushed branch whose `gh pr create` failed looks
   * identical to a failed push on those two fields, but one is 90% shipped
   * (branch on the remote, PR body on disk, review-queue entry written)
   * and the other shipped nothing. Every return below sets this explicitly.
   */
  outcome: ShipOutcome;
  /** The commit that was shipped (worktree HEAD at ship time), when anything shipped. */
  shippedSha?: string | undefined;
  prUrl?: string | undefined;
  /** Written when `gh` is unavailable: the PR body for a human to open by hand. */
  prBodyPath?: string | undefined;
  needsHumanApproval: boolean;
  /** Set when the run fell back because `gh` (or the push) was unavailable. */
  note?: string | undefined;
}

/**
 * Ship outcomes, from the daemon's point of view:
 * - `merged`: Tier 1 fast-forward push landed.
 * - `pr_created`: branch pushed and a PR was opened (`prUrl` set).
 * - `branch_pushed_pr_failed`: branch pushed, but no PR exists (`gh`
 *   unavailable or `gh pr create` failed). The work is on the remote and
 *   the PR body is on disk (`prBodyPath`); the daemon marks this
 *   done-with-caveat, it must never be treated as "not shipped".
 * - `push_failed`: the branch itself never reached the remote. Nothing
 *   shipped; the PR body is on disk for a human.
 */
export type ShipOutcome = 'merged' | 'pr_created' | 'branch_pushed_pr_failed' | 'push_failed';

export interface ShippingControllerOptions {
  repoRoot: string;
  /** Branch Tier 1 fast-forwards to. Defaults to `omnexx/auto-main`. */
  targetBranch?: string;
  /** Remote to push to. Defaults to `origin`. */
  remote?: string;
  /** Where the VS Code review queue lives. Defaults to `<repoRoot>/.omnexx/review-queue.json`. */
  reviewQueuePath?: string;
  /** Where PR bodies go when `gh` is absent. Defaults to `<repoRoot>/.omnexx/pr-bodies`. */
  prBodiesDir?: string;
  /** Injectable `gh` availability check (default: `gh --version`). */
  ghAvailable?: () => Promise<boolean>;
  /** Injectable `gh` runner (default: execa). */
  runGh?: (args: string[], input?: string) => Promise<{ ok: boolean; out: string }>;
  now?: () => number;
}

/** Run `gh` in its own process group with a wall-clock limit; timeout kills the group. */
async function runGhBounded(
  args: string[],
  timeoutMs: number,
  input?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = execa('gh', args, {
    reject: false,
    detached: true,
    ...(input !== undefined ? { input } : { stdin: 'ignore' }),
    env: { GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
  });
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    if (child.pid === undefined) return;
    const pid = child.pid;
    graceTimer = setTimeout(() => {
      killGroup(pid, 'SIGKILL');
    }, 5_000);
    graceTimer.unref();
    killGroup(pid, 'SIGTERM');
  }, timeoutMs);
  const r = await child.catch((err: unknown) => ({
    exitCode: -1,
    stdout: '',
    stderr: (err as Error).message,
  }));
  clearTimeout(timer);
  if (graceTimer) clearTimeout(graceTimer);
  if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL');
  return { exitCode: r.exitCode ?? -1, stdout: r.stdout, stderr: r.stderr };
}

async function defaultGhAvailable(): Promise<boolean> {
  const r = await runGhBounded(['--version'], 15_000);
  return r.exitCode === 0;
}

async function defaultRunGh(args: string[], input?: string): Promise<{ ok: boolean; out: string }> {
  const r = await runGhBounded(args, 120_000, input);
  return { ok: r.exitCode === 0, out: `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim() };
}

export class ShippingController {
  private readonly targetBranch: string;
  private readonly remote: string;
  private readonly reviewQueuePath: string;
  private readonly prBodiesDir: string;
  private readonly ghAvailable: () => Promise<boolean>;
  private readonly runGh: (args: string[], input?: string) => Promise<{ ok: boolean; out: string }>;
  private readonly now: () => number;

  constructor(options: ShippingControllerOptions) {
    this.targetBranch = options.targetBranch ?? 'omnexx/auto-main';
    this.remote = options.remote ?? 'origin';
    this.reviewQueuePath =
      options.reviewQueuePath ?? join(options.repoRoot, '.omnexx', 'review-queue.json');
    this.prBodiesDir = options.prBodiesDir ?? join(options.repoRoot, '.omnexx', 'pr-bodies');
    this.ghAvailable = options.ghAvailable ?? defaultGhAvailable;
    this.runGh = options.runGh ?? defaultRunGh;
    this.now = options.now ?? Date.now;
  }

  async ship(task: ShipTask): Promise<ShipResult> {
    const risk = computeRiskScore(task);
    const branch = `omnexx/auto/${task.taskId}`;
    const tier = task.forceTier ?? risk.tier;
    const base: ShipResult = {
      taskId: task.taskId,
      tier,
      riskScore: risk.score,
      branch,
      merged: false,
      // Default; every return below overrides it with the real outcome.
      outcome: 'push_failed',
      needsHumanApproval: tier === 3,
    };

    if (tier === 1) {
      // Fast-forward-only push of the worktree HEAD onto the autonomous branch.
      // The daemon already fetched the target tip, rebased onto it, and
      // re-verified before calling ship(); rebasing again here would push
      // code that never passed verification, so the shipper only pushes.
      const head = (await git(task.worktreePath, ['rev-parse', 'HEAD'])).stdout.trim();
      const push = await git(
        task.worktreePath,
        ['push', '-q', this.remote, `${head}:refs/heads/${this.targetBranch}`],
        { allowFailure: true },
      );
      if (push.exitCode === 0)
        return { ...base, merged: true, outcome: 'merged', shippedSha: head };
      // Non-FF (or unreachable remote): ship as a Tier 2 PR instead.
      return this.openPr({ ...base, tier: 2 }, task, branch);
    }
    return this.openPr(base, task, branch);
  }

  /** URL of an existing open PR for `branch`, when `gh` can see one. */
  private async findExistingPr(branch: string): Promise<string | undefined> {
    if (!(await this.ghAvailable())) return undefined;
    const listed = await this.runGh([
      'pr',
      'list',
      '--head',
      branch,
      '--json',
      'url,state',
      '--limit',
      '5',
    ]);
    if (!listed.ok) return undefined;
    try {
      const parsed = JSON.parse(listed.out) as { url?: string; state?: string }[];
      return parsed.find((p) => p.state === 'OPEN' && p.url)?.url;
    } catch {
      return undefined;
    }
  }

  private async openPr(base: ShipResult, task: ShipTask, branch: string): Promise<ShipResult> {
    const head = (await git(task.worktreePath, ['rev-parse', 'HEAD'])).stdout.trim();
    base = { ...base, shippedSha: head };
    // Fully-qualified destination: the source is a raw SHA (see Tier 1 above).
    const push = await git(
      task.worktreePath,
      ['push', '-q', this.remote, `${head}:refs/heads/${branch}`],
      {
        allowFailure: true,
      },
    );
    const body = this.prBody(task, base);
    if (push.exitCode !== 0) {
      // Idempotency: a previous ship attempt (crash after push, before the
      // outcome was recorded) may have already pushed this exact head, or
      // even opened the PR. Reuse what exists instead of failing non-FF.
      const remoteHead = await git(
        task.worktreePath,
        ['ls-remote', this.remote, `refs/heads/${branch}`],
        { allowFailure: true },
      );
      const remoteSha = remoteHead.stdout.trim().split(/\s+/)[0];
      if (remoteSha !== head) {
        const existingPr = await this.findExistingPr(branch);
        if (existingPr) {
          const result: ShipResult = {
            ...base,
            outcome: 'pr_created',
            prUrl: existingPr,
            note: 'reused existing PR from a previous ship attempt',
          };
          await this.enqueue(result);
          return result;
        }
        // Cannot even push the branch: leave the PR body on disk for a human.
        const prBodyPath = await this.writePrBody(task.taskId, body);
        return {
          ...base,
          outcome: 'push_failed',
          prBodyPath,
          note: `branch push failed (${push.stderr.trim().slice(0, 200)}); branch + PR body left on disk`,
        };
      }
      // Remote branch already carries this head: fall through to the PR step.
    }
    if (!(await this.ghAvailable())) {
      const prBodyPath = await this.writePrBody(task.taskId, body);
      await this.enqueue({ ...base, prBodyPath });
      return {
        ...base,
        outcome: 'branch_pushed_pr_failed',
        prBodyPath,
        note: 'gh CLI unavailable; branch pushed, PR body written to disk',
      };
    }
    // Idempotency: a previous attempt may have opened the PR already (crash
    // between `gh pr create` and recording the outcome). Reuse it — a second
    // `gh pr create` would fail and misreport the ship as branch-only.
    const existingPr = await this.findExistingPr(branch);
    if (existingPr) {
      const result: ShipResult = {
        ...base,
        outcome: 'pr_created',
        prUrl: existingPr,
        note: 'reused existing PR from a previous ship attempt',
      };
      await this.enqueue(result);
      return result;
    }
    const args = [
      'pr',
      'create',
      '--head',
      branch,
      '--base',
      this.targetBranch,
      '--title',
      task.title,
      '--body-file',
      '-',
      ...(base.tier === 3 ? ['--draft'] : []),
    ];
    const created = await this.runGh(args, body);
    const prUrl = created.out
      .split('\n')
      .find((l) => /^https?:\/\/\S+\/pull\/\d+/.test(l.trim()))
      ?.trim();
    if (!created.ok || !prUrl) {
      const prBodyPath = await this.writePrBody(task.taskId, body);
      await this.enqueue({ ...base, prBodyPath });
      return {
        ...base,
        outcome: 'branch_pushed_pr_failed',
        prBodyPath,
        note: `gh pr create failed (${created.out.slice(0, 200)}); PR body written to disk`,
      };
    }
    const result: ShipResult = { ...base, outcome: 'pr_created', prUrl };
    await this.enqueue(result);
    return result;
  }

  private prBody(task: ShipTask, result: ShipResult): string {
    const flag =
      result.tier === 3
        ? '\n\n**NEEDS_HUMAN_APPROVAL** — Tier 3 (risk > 55); do not merge without review.'
        : '';
    return [
      `## omnexx autonomous task ${task.taskId}`,
      '',
      `Risk score: ${result.riskScore.toFixed(1)} (Tier ${result.tier}) — ${task.filesChanged} files, ${task.netLoCChanged} net LoC, category ${task.category}.`,
      '',
      '### Verification receipt',
      '',
      task.verificationReceipt,
      flag,
    ].join('\n');
  }

  private async writePrBody(taskId: string, body: string): Promise<string> {
    await mkdir(this.prBodiesDir, { recursive: true });
    const path = join(this.prBodiesDir, `${taskId}.md`);
    await writeFile(path, body, 'utf8');
    await this.prunePrBodies();
    return path;
  }

  /** Retention cap: keep the newest PR bodies (a 24/7 daemon ships forever). */
  private async prunePrBodies(keep = 100): Promise<void> {
    try {
      const names = await readdir(this.prBodiesDir);
      if (names.length <= keep) return;
      const withTimes = await Promise.all(
        names.map(async (name) => {
          const s = await stat(join(this.prBodiesDir, name)).catch(() => undefined);
          return { name, mtimeMs: s?.mtimeMs ?? 0 };
        }),
      );
      withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of withTimes.slice(keep)) {
        await rm(join(this.prBodiesDir, stale.name), { force: true }).catch(() => undefined);
      }
    } catch {
      // Retention is best-effort; never fail a ship over it.
    }
  }

  /** Append an entry to the VS Code review queue (`.omnexx/review-queue.json`). */
  async enqueue(result: ShipResult): Promise<void> {
    let queue: ReviewQueueEntry[] = [];
    try {
      const raw = await readFile(this.reviewQueuePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) queue = parsed as ReviewQueueEntry[];
    } catch {
      queue = [];
    }
    queue = queue.filter((e) => e.taskId !== result.taskId);
    queue.push({
      taskId: result.taskId,
      tier: result.tier,
      riskScore: result.riskScore,
      branch: result.branch,
      ...(result.prUrl ? { prUrl: result.prUrl } : {}),
      needsHumanApproval: result.needsHumanApproval,
      createdAt: this.now(),
    });
    // Retention cap: keep the newest entries (Tier 3 approvals are never
    // dropped — they wait for a human by design).
    const MAX_QUEUE_ENTRIES = 200;
    if (queue.length > MAX_QUEUE_ENTRIES) {
      const approvals = queue.filter((e) => e.needsHumanApproval);
      const rest = queue
        .filter((e) => !e.needsHumanApproval)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, Math.max(0, MAX_QUEUE_ENTRIES - approvals.length));
      queue = [...approvals, ...rest].sort((a, b) => a.createdAt - b.createdAt);
    }
    await mkdir(dirname(this.reviewQueuePath), { recursive: true });
    await writeJsonAtomic(this.reviewQueuePath, queue);
  }
}
