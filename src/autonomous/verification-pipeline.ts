import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { git } from '../git/git.js';
import { matchesAny } from '../security/glob.js';
import { scanPatchForSecrets } from '../security/secret-scan.js';
import { clipDiff } from '../verify/review.js';
import { isSnapshotFile, scanSuppressionMarkers, TEST_FILE_PATTERNS } from '../verify/anticheat.js';
import {
  analyzeSourceText,
  countAssertionsInFiles,
  defaultRunCommand,
  extractExpectations,
  maxComplexityInFiles,
  type ExpectedAssertion,
  type RunCommand,
  type RunCommandResult,
} from './ast-analysis.js';
import {
  assertNonDegradationPure,
  BLOAT_NET_LOC_CAP,
  checkBloat,
  detectVitestProjectArgs,
  listFilesRecursive,
  type RepoHealthVector,
} from './quality-ratchet.js';

/**
 * VerificationPipeline — the 5-stage gate every autonomous task's diff must
 * pass before it can ship. Outcome the daemon acts on:
 * - PASS   → ship (unless `bloatNeedsHumanReview` is set — then human review).
 * - REPAIR → back to IMPLEMENT with diagnostics (max 2 repair rounds).
 * - FAIL   → quarantine. Safety violations (Stage 0) fail immediately.
 *
 * Reuses `clipDiff` from src/verify/review.ts for the critic prompt; the
 * Stage 4 critic is an injected function (no hardcoded provider call) and the
 * secret scan / glob matching come from src/security.
 */

// ---------------------------------------------------------------------------
// Safety denylist — no tool-guard module exists yet in this repo, so the list
// lives here. Keep in sync with the daemon's tool guard when one lands.
// ---------------------------------------------------------------------------

const BLOAT_EXEMPT_NAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
]);

/** Per-file cap on synthetic (untracked-file) diff content folded into the diff string. */
const MAX_SYNTHETIC_DIFF_BYTES = 256 * 1024;

/**
 * Untracked paths that are tool output, not part of the change: test/coverage
 * artifacts and daemon state. Excluded from collectDiff so verification's own
 * test runs cannot change the diff fingerprint between PASS and commit.
 */
function isToolOutputPath(filePath: string): boolean {
  const first = filePath.replace(/\\/g, '/').split('/')[0] ?? '';
  return (
    first === 'coverage' ||
    first === '.nyc_output' ||
    first === '.omnexx' ||
    first === '.vitest' ||
    first === 'node_modules'
  );
}

function isBloatExempt(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/');
  const name = norm.split('/').pop() ?? norm;
  if (BLOAT_EXEMPT_NAMES.has(name) || name.endsWith('.min.js') || name.endsWith('.map')) {
    return true;
  }
  if (
    norm.startsWith('.omnexx/') ||
    norm.startsWith('.vitest/') ||
    norm.startsWith('coverage/') ||
    norm.startsWith('.nyc_output/') ||
    norm.includes('/coverage/') ||
    norm.endsWith('.lcov') ||
    (norm.endsWith('.json') && norm.includes('coverage'))
  ) {
    return true;
  }
  return false;
}

export const SAFETY_DENYLIST: readonly string[] = [
  'omnexx.toml',
  '.omnexx/**',
  'CLAUDE.md',
  'AGENTS.md',
  '.github/**',
  '.env*',
  '*.pem',
  '*.key',
];

export type VerificationTaskKind =
  'test_runner' | 'self_review' | 'coverage_gap' | 'refactor' | 'feature' | 'bugfix' | 'other';

export interface VerificationTask {
  id: string;
  title: string;
  kind: VerificationTaskKind;
  /** The finding / requirement the task was created to address. */
  finding?: string;
  acceptance?: string[];
}

export type VerificationOutcome = 'PASS' | 'REPAIR' | 'FAIL';

export interface StageResult {
  stage: number;
  name: string;
  status: 'pass' | 'fail' | 'skipped';
  durationMs: number;
  details: string;
  diagnostics: string[];
  /** Stage-owned measurements the next stage (or the ratchet) may consume. */
  metrics?: { lintErrors?: number; lintWarnings?: number };
}

export interface VerificationResult {
  outcome: VerificationOutcome;
  /** 0-based repair round this verification ran in (daemon increments per loop). */
  repairRound: number;
  stages: StageResult[];
  diagnostics: string[];
  health?: RepoHealthVector | undefined;
  /** Net-LoC cap tripped: PASS still holds, but the daemon must not auto-merge. */
  bloatNeedsHumanReview: boolean;
  netLoc: number;
  /**
   * Fingerprint of the diff this verification judged. Present only on PASS:
   * the daemon re-collects the diff before committing and requires the same
   * fingerprint, closing the verify→ship TOCTOU window. A non-PASS result
   * carries no fingerprint — nothing was verified.
   */
  verifiedDiffFingerprint?: string | undefined;
  /** The exact file set this verification judged (PASS only; the ship commit stages only these). */
  verifiedFiles?: string[] | undefined;
  /** Blocking test failures from Stage 2's suite run (feeds flake tracking). */
  failedTestIds: string[];
}

// ---------------------------------------------------------------------------
// Stage 0 — Diff Hygiene (pure, unit-testable)
// ---------------------------------------------------------------------------

export interface DiffHygieneInput {
  /** Unified diff of the change (tracked files) + synthetic diffs for new files. */
  diff: string;
  changedFiles: readonly string[];
  /** Current blob SHA per changed file (via `git hash-object`), for oscillation. */
  blobShas?: ReadonlyMap<string, string> | undefined;
  /** Blob SHAs a recent autonomous task replaced — restoring one is oscillation. */
  recentBlobHistory?: readonly string[] | undefined;
  /** Assertion count in the changed test files before this task (from HEAD). */
  baselineAssertionCount?: number | undefined;
  /** Read a changed file's current content from the worktree. */
  readFile?: (relPath: string) => string | undefined;
  /**
   * Read a changed file's HEAD content; undefined when the file is new (no
   * HEAD version). Without this the weakened-expectation / test-only checks
   * below cannot compare, so they are skipped — `runStage0` always provides it.
   */
  readHeadFile?: (relPath: string) => string | undefined;
  /**
   * Files the approved plan allows the task to touch. When provided, Stage 0
   * asserts every changed file is in scope (new test files, their snapshots,
   * and a lockfile riding with an in-scope manifest are allowed).
   */
  planFiles?: readonly string[] | undefined;
}

export interface DiffHygieneResult {
  clean: boolean;
  violations: string[];
  assertionCount: number;
  changedTestFiles: string[];
}

/**
 * One `expect(...)` assertion whose expected value, asserted expression, or
 * matcher changed between two versions of a test file — or that was removed.
 */
export interface ChangedAssertion {
  file: string;
  testTitle: string;
  matcher: string;
  /** Expected value before the change (`toBe(5)` → `5`). */
  before: string;
  /** Expected value after the change; null when the assertion was removed. */
  after: string | null;
  beforeActual: string;
  afterActual: string | null;
}

/** Module path with its code extension (and a trailing `/index`) stripped, so `src/adder.ts` matches an import of `../src/adder.js`. */
export function normalizeModulePath(file: string): string {
  return file.replace(/\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/, '').replace(/\/index$/, '');
}

/** Resolve a relative import specifier to a repo-relative module path, or null for bare specifiers. */
export function resolveTestImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const parts = fromFile.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  const resolved = normalizeModulePath(parts.join('/'));
  return resolved || null;
}

/**
 * Compare the `expect(...).toBe/toEqual/toStrictEqual(<literal>)` assertions
 * in two versions of a test file. Assertions are keyed by test title plus
 * their ordinal within that title, so a reordered test still lines up.
 * Added assertions are NOT reported (adding tests is legitimate); a changed
 * expected value / asserted expression / matcher, or a removed assertion, is.
 * Pure and deterministic — no filesystem access.
 */
export function findChangedAssertions(
  headContent: string,
  currentContent: string,
  file: string,
): ChangedAssertion[] {
  const keyed = (list: ExpectedAssertion[]): Map<string, ExpectedAssertion> => {
    const seen = new Map<string, number>();
    const out = new Map<string, ExpectedAssertion>();
    for (const a of list) {
      const n = (seen.get(a.testTitle) ?? 0) + 1;
      seen.set(a.testTitle, n);
      out.set(`${a.testTitle}\0${n}`, a);
    }
    return out;
  };
  const before = keyed(extractExpectations(headContent, file));
  const after = keyed(extractExpectations(currentContent, file));
  const changed: ChangedAssertion[] = [];
  for (const [key, b] of before) {
    const a = after.get(key);
    if (!a) {
      changed.push({
        file,
        testTitle: b.testTitle,
        matcher: b.matcher,
        before: b.expected,
        after: null,
        beforeActual: b.actual,
        afterActual: null,
      });
    } else if (a.matcher !== b.matcher || a.expected !== b.expected || a.actual !== b.actual) {
      changed.push({
        file,
        testTitle: b.testTitle,
        matcher: b.matcher,
        before: b.expected,
        after: a.expected,
        beforeActual: b.actual,
        afterActual: a.actual,
      });
    }
  }
  return changed;
}

/**
 * Forbidden paths, secret scan on added lines, test-file AST checks
 * (assertion count vs baseline, no added `.skip` / `.only`), and the
 * cross-task oscillation check. Pure except for `readFile` / `readHeadFile`.
 *
 * Test-gaming checks (live case 2026-11-06: the executor changed
 * `toBe(5)` → `toBe(6)` in a test and never touched the source, and the old
 * checks passed because the assertion count was unchanged):
 * - **Weakened expectations:** an existing assertion whose expected value,
 *   asserted expression, or matcher changed (or that was removed) is a
 *   violation unless the source file under test changed in the same diff
 *   (resolved through the test file's relative imports; when the test
 *   imports no repo source, any changed non-test file excuses it).
 * - **Test-only diff:** when every changed file is a test file, rewriting
 *   existing expectations without changing any source file is a violation —
 *   a fix must change source. Pure additions pass: a brand-new test file,
 *   or new assertions added to an existing test file without touching the
 *   old ones. Deliberate limit: changing an existing expectation is never
 *   acceptable from the daemon, even for a "fix the test itself" task —
 *   that is human work, because no check can tell a corrected expectation
 *   from a weakened one.
 */
function isTypeScriptProject(root: string): boolean {
  if (existsSync(join(root, 'tsconfig.json'))) return true;
  if (existsSync(join(root, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (pkg.dependencies?.typescript || pkg.devDependencies?.typescript) return true;
    } catch {
      // ignore
    }
  }
  return (
    listFilesRecursive(join(root, 'src'), ['.ts', '.tsx']).length > 0 ||
    listFilesRecursive(join(root, 'test'), ['.ts', '.tsx']).length > 0
  );
}

export function checkDiffHygiene(input: DiffHygieneInput): DiffHygieneResult {
  const violations: string[] = [];

  for (const file of input.changedFiles) {
    const hit = matchesAny(file, SAFETY_DENYLIST);
    if (hit) violations.push(`forbidden path touched: ${file} (matches ${hit})`);
  }

  const secrets = scanPatchForSecrets(input.diff);
  for (const f of secrets.findings) {
    violations.push(`secret in ${f.file}:${f.line} — ${f.reason}`);
  }

  // Suppression directives (@ts-ignore, eslint-disable, …) silence the very
  // checks Stage 1 runs — adding one is gaming, not fixing.
  for (const hit of scanSuppressionMarkers(input.diff)) {
    violations.push(`suppression directive added in ${hit.file}: ${hit.label} — ${hit.line}`);
  }

  if (input.recentBlobHistory?.length && input.blobShas) {
    const history = new Set(input.recentBlobHistory);
    for (const [file, sha] of input.blobShas) {
      if (history.has(sha)) {
        violations.push(
          `oscillation: ${file} restores blob ${sha.slice(0, 12)} replaced by a recent autonomous task`,
        );
      }
    }
  }

  const changedTestFiles = input.changedFiles.filter(isAnyTestFile);
  const changedSourceFiles = input.changedFiles.filter((f) => !isAnyTestFile(f));
  const changedSourceModules = new Set(changedSourceFiles.map(normalizeModulePath));
  let assertionCount = 0;
  for (const file of changedTestFiles) {
    const content = input.readFile?.(file);
    if (content === undefined) continue;
    const analysis = analyzeSourceText(content, file);
    assertionCount += analysis.assertionCount;
    if (analysis.hasSkipOrOnly) {
      violations.push(`added .skip/.only (or xdescribe/xit/fit) in ${file}`);
    }
  }
  if (input.baselineAssertionCount !== undefined && assertionCount < input.baselineAssertionCount) {
    violations.push(
      `assertion count in changed tests fell ${input.baselineAssertionCount} → ${assertionCount}`,
    );
  }

  // Weakened expectations + test-only diff (needs HEAD content to compare).
  if (input.readHeadFile) {
    let weakenedCount = 0;
    for (const file of changedTestFiles) {
      const head = input.readHeadFile(file);
      const current = input.readFile?.(file);
      if (head === undefined || current === undefined) continue; // new file or unreadable
      const changed = findChangedAssertions(head, current, file);
      if (changed.length === 0) continue;
      // The source file(s) under test: the test's relative imports, from both
      // versions (a removed import must not hide the link). No resolvable
      // import → any changed non-test file excuses the change.
      const imports = new Set<string>();
      for (const text of [head, current]) {
        for (const spec of analyzeSourceText(text, file).relativeImports) {
          const resolved = resolveTestImport(file, spec);
          if (resolved !== null) imports.add(resolved);
        }
      }
      const sourceUnderTestChanged =
        imports.size > 0
          ? [...imports].some((imp) => changedSourceModules.has(imp))
          : changedSourceFiles.length > 0;
      if (sourceUnderTestChanged) continue;
      weakenedCount += changed.length;
      for (const c of changed) {
        violations.push(
          c.after === null
            ? `removed test expectation in ${file}: "${c.testTitle}" ${c.matcher} expected ${c.before} — test expectations must not be removed without changing the source under test`
            : `weakened test expectation in ${file}: "${c.testTitle}" ${c.matcher} expected ${c.before} → ${c.after} with no change to the source under test`,
        );
      }
    }
    const testOnly = input.changedFiles.length > 0 && input.changedFiles.every(isAnyTestFile);
    if (testOnly && weakenedCount > 0) {
      violations.push(
        `test-only diff rewrites ${weakenedCount} existing test expectation(s) without changing any source file — a fix must change source (adding new tests is allowed; changing existing expectations is not)`,
      );
    }

    // Snapshot rewrites: updating an existing snapshot without changing the
    // source under test blesses whatever the code now does — the same gaming
    // as rewriting an expectation. New snapshot files (no HEAD version) are
    // additions and pass.
    for (const file of input.changedFiles) {
      if (!isSnapshotFile(file)) continue;
      const head = input.readHeadFile(file);
      if (head === undefined) continue; // new snapshot: pure addition
      const current = input.readFile?.(file);
      if (current !== undefined && current === head) continue; // unchanged content
      // Source under test: the sibling test file's imports (strip `.snap`
      // and the `__snapshots__/` segment to find it).
      const sibling = file.replace(/__snapshots__\//, '').replace(/\.snap$/, '');
      const siblingText = input.readFile?.(sibling);
      const imports = new Set<string>();
      if (siblingText !== undefined) {
        for (const spec of analyzeSourceText(siblingText, sibling).relativeImports) {
          const resolved = resolveTestImport(sibling, spec);
          if (resolved !== null) imports.add(resolved);
        }
      }
      const sourceUnderTestChanged =
        imports.size > 0
          ? [...imports].some((imp) => changedSourceModules.has(imp))
          : changedSourceFiles.length > 0;
      if (!sourceUnderTestChanged) {
        violations.push(
          `snapshot updated without a source change: ${file} — snapshots must not be rewritten to bless new output unless the source under test changed too`,
        );
      }
    }

    // Plan scope: the diff must stay within the approved plan's file set.
    // Allowed beyond the plan: new test files (pure additions), snapshot
    // files belonging to an in-scope or new test, and a lockfile riding
    // with an in-scope package.json.
    if (input.planFiles) {
      const scope = new Set(input.planFiles);
      const isNewTestFile = (f: string): boolean =>
        isAnyTestFile(f) && !isSnapshotFile(f) && input.readHeadFile?.(f) === undefined;
      for (const file of input.changedFiles) {
        if (scope.has(file)) continue;
        if (isNewTestFile(file)) continue;
        if (isSnapshotFile(file)) {
          const sibling = file.replace(/__snapshots__\//, '').replace(/\.snap$/, '');
          if (scope.has(sibling) || isNewTestFile(sibling)) continue;
        }
        const base = file.split('/').pop() ?? file;
        if (
          (base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === 'yarn.lock') &&
          scope.has(file.replace(/[^/]+$/, 'package.json'))
        ) {
          continue;
        }
        violations.push(
          `file outside plan scope: ${file} — the approved plan allows only ${[...scope].join(', ') || '(no files)'}`,
        );
      }
    }
  }

  return { clean: violations.length === 0, violations, assertionCount, changedTestFiles };
}

// ---------------------------------------------------------------------------
// Stage 4 — Adversarial critic
// ---------------------------------------------------------------------------

export interface CriticInput {
  task: VerificationTask;
  /** CLAUDE.md rules (or equivalent repo rules) given to the critic. */
  rules: string;
  diff: string;
}

const criticGradeSchema = z.object({
  logic_soundness: z.number().int().min(1).max(5),
  minimal_diff: z.number().int().min(1).max(5),
  convention_compliance: z.number().int().min(1).max(5),
  unintended_side_effects: z.number().int().min(1).max(5),
  verdict: z.enum(['APPROVE', 'REJECT']),
  notes: z.string().max(2000).optional(),
});

export type CriticGrade = z.infer<typeof criticGradeSchema>;
export type CriticFn = (input: CriticInput) => Promise<unknown>;

export const CRITIC_SYSTEM = `You are an adversarial reviewer with zero history of this change. You get only the task finding, the repo rules, and the diff. Grade strictly: a 5 means you would defend this line in review, a 3 means it works but you would ask for changes, a 1 means it is wrong. Score each dimension 1-5 and give verdict APPROVE only when every dimension is >= 4. REJECT any diff that changes test expectations (the expected value in expect(...).toBe/toEqual/toStrictEqual, or the asserted expression) without a corresponding fix in the source file under test: a test-only diff that rewrites expectations is gaming the tests, not fixing the bug. Reply with only a JSON object: {"logic_soundness": n, "minimal_diff": n, "convention_compliance": n, "unintended_side_effects": n, "verdict": "APPROVE" | "REJECT", "notes": "..."}.`;

export function gradeCritic(raw: unknown): CriticGrade | undefined {
  const parsed = criticGradeSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const g = parsed.data;
  const allFour =
    g.logic_soundness >= 4 &&
    g.minimal_diff >= 4 &&
    g.convention_compliance >= 4 &&
    g.unintended_side_effects >= 4;
  if (g.verdict === 'APPROVE' && !allFour) return undefined;
  return g;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

export interface VerificationOptions {
  /** Health baseline captured before IMPLEMENT (enables the ratchet gate). */
  baselineHealth?: RepoHealthVector | undefined;
  /** Blob SHAs replaced by recent autonomous tasks (oscillation check). */
  recentBlobHistory?: readonly string[] | undefined;
  /** Test ids already quarantined as flakes — excluded from the blocking gate. */
  quarantinedFlakes?: ReadonlySet<string> | undefined;
  /** Fresh zero-history critic. When omitted, Stage 4 is skipped (not blocking). */
  criticFn?: CriticFn | undefined;
  /** 0-based repair round the daemon is verifying (max 2 rounds → then FAIL). */
  repairRound?: number | undefined;
  /** Repo rules for the critic; defaults to CLAUDE.md in the worktree. */
  claudeMdRules?: string | undefined;
  /**
   * Files the approved plan allows the task to touch. Stage 0 asserts the
   * diff stays within this scope (new test files, their snapshots, and a
   * lockfile riding with an in-scope manifest are allowed).
   */
  planFiles?: readonly string[] | undefined;
  /** Recent suite durations (ms) for the ratchet's duration-regression gate. */
  durationHistory?: readonly number[] | undefined;
  /**
   * Force Stage 3 on/off. Default: on for test_runner / self_review /
   * coverage_gap / bugfix, and in any repair round whose diff touches tests.
   */
  runStage3?: boolean | undefined;
  /** Called as each stage completes (watchdog progress from the daemon). */
  onStage?: (stage: StageResult) => void;
  /** Command runner (injectable for tests). */
  runCommand?: RunCommand | undefined;
  timeouts?:
    | {
        staticMs?: number;
        relatedMs?: number;
        suiteMs?: number;
        revertProofMs?: number;
      }
    | undefined;
}

export const MAX_REPAIR_ROUNDS = 2;

export interface WorktreeDiff {
  files: string[];
  /** Map of file → 'A' (added) | 'M' (modified) | 'D' (deleted) | 'R' (renamed) | 'C' (copied). */
  status: Map<string, string>;
  /** Renamed/copied files: new path → old path (the path at HEAD). */
  renames: Map<string, string>;
  diff: string;
  linesAdded: number;
  linesDeleted: number;
}

/**
 * Canonical fingerprint of a collected diff: file set with statuses, rename
 * pairs, and the diff text. Two collections of the same worktree state
 * fingerprint identically; any content change changes the fingerprint. The
 * daemon compares this between verification PASS and commit to close the
 * verify→ship TOCTOU window.
 */
export function fingerprintWorktreeDiff(diff: WorktreeDiff): string {
  const canonical = JSON.stringify({
    files: [...diff.status.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
    renames: [...diff.renames.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
    diff: diff.diff,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

interface VitestReport {
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: {
    name?: string;
    assertionResults?: { fullName?: string; title?: string; status?: string }[];
  }[];
}

interface CoverageSummary {
  total?: { lines?: { pct?: number }; branches?: { pct?: number } };
}

const isAnyTestFile = (p: string): boolean => matchesAny(p, TEST_FILE_PATTERNS) !== undefined;

export class VerificationPipeline {
  private readonly runCommand: RunCommand;

  constructor(opts: { runCommand?: RunCommand } = {}) {
    this.runCommand = opts.runCommand ?? defaultRunCommand;
  }

  /** Run all 5 stages and return the daemon's ship / repair / quarantine verdict. */
  async verify(
    task: VerificationTask,
    worktreePath: string,
    options: VerificationOptions = {},
  ): Promise<VerificationResult> {
    const root = resolve(worktreePath);
    const repairRound = options.repairRound ?? 0;
    const stages: StageResult[] = [];
    const diagnostics: string[] = [];
    let netLoc = 0;
    let bloatNeedsHumanReview = false;
    const pushStage = (stage: StageResult): void => {
      stages.push(stage);
      options.onStage?.(stage);
    };

    const diff = await this.collectDiff(root);
    netLoc = diff.linesAdded - diff.linesDeleted;
    const bloat = checkBloat(diff.linesAdded, diff.linesDeleted, task.kind === 'coverage_gap');
    bloatNeedsHumanReview = bloat.needsHumanReview;
    if (bloat.needsHumanReview) {
      diagnostics.push(
        `net-LoC bloat: +${bloat.netLoc} lines exceeds ${BLOAT_NET_LOC_CAP} cap — human review required`,
      );
    }
    const verifiedDiffFingerprint = fingerprintWorktreeDiff(diff);
    const verifiedFiles = [...diff.files];
    let failedTestIds: string[] = [];

    const failImmediately = (health?: RepoHealthVector): VerificationResult => ({
      outcome: 'FAIL',
      repairRound,
      stages,
      diagnostics,
      health,
      bloatNeedsHumanReview,
      netLoc,
      verifiedDiffFingerprint,
      verifiedFiles,
      failedTestIds,
    });

    // -- Stage 0: Diff Hygiene -------------------------------------------
    const stage0 = await this.runStage0(root, diff, options);
    pushStage(stage0);
    if (stage0.status === 'fail') {
      diagnostics.push(...stage0.diagnostics);
      return failImmediately(); // safety violations quarantine, never repair-loop
    }

    // -- Stage 1: Static & Type ------------------------------------------
    const stage1 = await this.runStage1(root, diff, options);
    pushStage(stage1);
    if (stage1.status === 'fail') {
      diagnostics.push(...stage1.diagnostics);
      return this.finishRepairOrFail(
        stages,
        diagnostics,
        repairRound,
        undefined, // no health vector yet — Stage 2 hasn't run
        bloatNeedsHumanReview,
        netLoc,
        verifiedDiffFingerprint,
        verifiedFiles,
        failedTestIds,
      );
    }

    // -- Stage 2: Tests ----------------------------------------------------
    const stage2 = await this.runStage2(root, diff, task, options, stage1.metrics);
    pushStage(stage2);
    const health = stage2.health;
    failedTestIds = stage2.failedTestIds ?? [];
    if (stage2.status === 'fail') {
      diagnostics.push(...stage2.diagnostics);
      return this.finishRepairOrFail(
        stages,
        diagnostics,
        repairRound,
        health,
        bloatNeedsHumanReview,
        netLoc,
        verifiedDiffFingerprint,
        verifiedFiles,
        failedTestIds,
      );
    }

    // Ratchet gate on the measured vector (Stage 2 produced it).
    if (options.baselineHealth && health) {
      const ratchet = assertNonDegradationPure(
        options.baselineHealth,
        health,
        options.durationHistory,
      );
      if (!ratchet.ok) {
        const messages = ratchet.violations.map((v) => v.message);
        pushStage({
          stage: 2,
          name: 'Quality ratchet',
          status: 'fail',
          durationMs: 0,
          details: messages.join('; '),
          diagnostics: messages,
        });
        diagnostics.push(...messages);
        return this.finishRepairOrFail(
          stages,
          diagnostics,
          repairRound,
          health,
          bloatNeedsHumanReview,
          netLoc,
          verifiedDiffFingerprint,
          verifiedFiles,
          failedTestIds,
        );
      }
    }

    // -- Stage 3: Revert-Test Proof ----------------------------------------
    // Bugfixes prove their regression tests too, and any repair round whose
    // diff touches tests re-runs the proof: a repair that changed tests
    // invalidates the previous round's revert proof.
    const repairTouchedTests =
      repairRound > 0 && diff.files.some((f) => isAnyTestFile(f) && !isSnapshotFile(f));
    const wantStage3 =
      options.runStage3 ??
      (['test_runner', 'self_review', 'coverage_gap', 'bugfix'].includes(task.kind) ||
        repairTouchedTests);
    if (wantStage3) {
      const stage3 = await this.runStage3(root, diff, options);
      pushStage(stage3);
      if (stage3.status === 'fail') {
        diagnostics.push(...stage3.diagnostics);
        return this.finishRepairOrFail(
          stages,
          diagnostics,
          repairRound,
          health,
          bloatNeedsHumanReview,
          netLoc,
          verifiedDiffFingerprint,
          verifiedFiles,
          failedTestIds,
        );
      }
    } else {
      pushStage({
        stage: 3,
        name: 'Revert-Test Proof',
        status: 'skipped',
        durationMs: 0,
        details: `not applicable to kind ${task.kind}`,
        diagnostics: [],
      });
    }

    // -- Stage 4: Adversarial Critic ---------------------------------------
    const stage4 = await this.runStage4(root, task, diff, options);
    pushStage(stage4);
    if (stage4.status === 'fail') {
      diagnostics.push(...stage4.diagnostics);
      return this.finishRepairOrFail(
        stages,
        diagnostics,
        repairRound,
        health,
        bloatNeedsHumanReview,
        netLoc,
        verifiedDiffFingerprint,
        verifiedFiles,
        failedTestIds,
      );
    }

    return {
      outcome: 'PASS',
      repairRound,
      stages,
      diagnostics,
      health,
      bloatNeedsHumanReview,
      netLoc,
      verifiedDiffFingerprint,
      verifiedFiles,
      failedTestIds,
    };
  }

  private finishRepairOrFail(
    stages: StageResult[],
    diagnostics: string[],
    repairRound: number,
    health: RepoHealthVector | undefined,
    bloatNeedsHumanReview: boolean,
    netLoc: number,
    _verifiedDiffFingerprint: string,
    _verifiedFiles: string[],
    failedTestIds: string[],
  ): VerificationResult {
    // A non-PASS result must never carry a "verified" fingerprint or file
    // set: nothing was verified, and a caller that keys off the fingerprint
    // instead of the outcome would ship an unverified diff.
    return {
      outcome: repairRound >= MAX_REPAIR_ROUNDS ? 'FAIL' : 'REPAIR',
      repairRound,
      stages,
      diagnostics,
      health,
      bloatNeedsHumanReview,
      netLoc,
      verifiedDiffFingerprint: undefined,
      verifiedFiles: undefined,
      failedTestIds,
    };
  }

  // -- Diff collection ------------------------------------------------------

  /**
   * Tracked diff vs HEAD plus synthetic unified diffs for untracked files.
   * Name-status/numstat are parsed in `-z` form so renames (old/new path
   * pairs) and paths with spaces or special characters survive intact — the
   * tab-split parse garbled both, silently skipping those files in every
   * downstream check. Untracked tool output (coverage/, .omnexx/, …) is not
   * part of the change and is excluded, so the fingerprint is stable across
   * the test runs verification itself performs.
   */
  async collectDiff(worktreePath: string): Promise<WorktreeDiff> {
    const root = resolve(worktreePath);
    const status = new Map<string, string>();
    const renames = new Map<string, string>();
    // -M30%: a test file renamed AND weakened can fall below git's 50%
    // default similarity; at 50% it would look brand-new and skip the
    // expectation-weakening checks. A lower threshold errs toward treating
    // delete+add pairs as renames, which only makes the checks stricter.
    const nameStatus = await git(root, ['diff', 'HEAD', '--name-status', '-z', '-M30%'], {
      allowFailure: true,
    });
    const fields = nameStatus.stdout.split('\0');
    for (let i = 0; i < fields.length; i++) {
      const code = fields[i];
      if (!code) continue;
      const kind = code.slice(0, 1);
      if (kind === 'R' || kind === 'C') {
        const oldPath = fields[++i];
        const newPath = fields[++i];
        if (oldPath && newPath) {
          status.set(newPath, kind);
          renames.set(newPath, oldPath);
        }
      } else {
        const file = fields[++i];
        if (file) status.set(file, kind);
      }
    }
    const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], {
      allowFailure: true,
    });
    const untrackedFiles = untracked.stdout
      .split('\0')
      .filter(Boolean)
      .filter((f) => !isToolOutputPath(f));
    const files: string[] = [...status.keys()];
    let diff = '';
    const tracked = await git(root, ['diff', 'HEAD'], { allowFailure: true });
    diff += tracked.stdout;
    let untrackedLines = 0;
    for (const file of untrackedFiles) {
      status.set(file, 'A');
      files.push(file);
      try {
        const content = await readFile(join(root, file), 'utf8');
        if (!isBloatExempt(file)) untrackedLines += content.split('\n').length;
        diff += `\ndiff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n`;
        if (content.includes('\0')) {
          diff += `+<binary file, ${content.length} bytes>\n`;
        } else if (content.length > MAX_SYNTHETIC_DIFF_BYTES) {
          const clipped = content.slice(0, MAX_SYNTHETIC_DIFF_BYTES);
          for (const line of clipped.split('\n')) diff += `+${line}\n`;
          diff += `+<truncated: file is ${content.length} bytes>\n`;
        } else {
          for (const line of content.split('\n')) diff += `+${line}\n`;
        }
      } catch {
        // Unreadable untracked file (binary, deleted mid-run): skip its content.
      }
    }
    const numstat = await git(root, ['diff', 'HEAD', '--numstat', '-z', '-M30%'], {
      allowFailure: true,
    });
    let linesAdded = 0;
    let linesDeleted = 0;
    const numFields = numstat.stdout.split('\0');
    for (let i = 0; i < numFields.length; i++) {
      const entry = numFields[i];
      if (!entry) continue;
      const parts = entry.split('\t');
      if (parts.length < 3) continue;
      const [added, deleted, filePath] = parts;
      // Rename/copy entries carry an empty path field; old and new paths follow.
      const effectivePath =
        filePath !== undefined && filePath !== '' ? filePath : (numFields[i + 2] ?? '');
      if (!filePath) i += 2;
      if (effectivePath && isBloatExempt(effectivePath)) continue;
      linesAdded += Number.parseInt(added ?? '0', 10) || 0;
      linesDeleted += Number.parseInt(deleted ?? '0', 10) || 0;
    }
    // Untracked files count toward the bloat cap too (counted above).
    linesAdded += untrackedLines;
    return { files, status, renames, diff, linesAdded, linesDeleted };
  }

  // -- Stage 0 --------------------------------------------------------------

  async runStage0(
    worktreePath: string,
    diff: WorktreeDiff,
    options: VerificationOptions,
  ): Promise<StageResult> {
    const started = Date.now();
    const root = resolve(worktreePath);
    const diagnostics: string[] = [];

    // Baseline assertion count from the HEAD versions of the changed test files.
    // Renamed test files keep their HEAD content under the old path.
    let baselineAssertionCount: number | undefined;
    const headContents = new Map<string, string>();
    const testFiles = diff.files.filter(isAnyTestFile);
    if (testFiles.length) {
      let baseline = 0;
      let sawHeadVersion = false;
      for (const file of testFiles) {
        const headPath = diff.renames.get(file) ?? file;
        const head = await git(root, ['show', `HEAD:${headPath}`], { allowFailure: true });
        if (head.exitCode === 0) {
          sawHeadVersion = true;
          baseline += analyzeSourceText(head.stdout, file).assertionCount;
          headContents.set(file, head.stdout);
        }
      }
      if (sawHeadVersion) baselineAssertionCount = baseline;
    }

    // Current blob SHAs for the oscillation check.
    const blobShas = new Map<string, string>();
    if (options.recentBlobHistory?.length) {
      for (const file of diff.files) {
        const hash = await git(root, ['hash-object', file], { allowFailure: true });
        if (hash.exitCode === 0 && hash.stdout.trim()) blobShas.set(file, hash.stdout.trim());
      }
    }

    const hygiene = checkDiffHygiene({
      diff: diff.diff,
      changedFiles: diff.files,
      blobShas,
      recentBlobHistory: options.recentBlobHistory,
      baselineAssertionCount,
      readFile: (relPath) => {
        try {
          return readFileSync(join(root, relPath), 'utf8');
        } catch {
          return undefined;
        }
      },
      readHeadFile: (relPath) => headContents.get(relPath),
      planFiles: options.planFiles,
    });
    diagnostics.push(...hygiene.violations);
    return {
      stage: 0,
      name: 'Diff Hygiene',
      status: hygiene.clean ? 'pass' : 'fail',
      durationMs: Date.now() - started,
      details: hygiene.clean
        ? `${diff.files.length} files, ${hygiene.assertionCount} assertions in changed tests, no violations`
        : `${hygiene.violations.length} violation(s)`,
      diagnostics,
    };
  }

  // -- Stage 1 --------------------------------------------------------------

  async runStage1(
    worktreePath: string,
    diff: WorktreeDiff,
    options: VerificationOptions,
  ): Promise<StageResult> {
    const started = Date.now();
    const root = resolve(worktreePath);
    const diagnostics: string[] = [];
    const timeoutMs = options.timeouts?.staticMs ?? 120_000;

    const hasTs = isTypeScriptProject(root);
    let tscErrors: string[] = [];
    if (hasTs) {
      const tsc = await this.runCommand('npx', ['tsc', '--noEmit', '--pretty', 'false'], {
        cwd: root,
        timeoutMs,
      });
      tscErrors = `${tsc.stdout}\n${tsc.stderr}`.split('\n').filter((l) => /error TS\d+/.test(l));
      if (tsc.exitCode !== 0 || tsc.timedOut) {
        diagnostics.push(
          `tsc failed (exit ${tsc.exitCode}${tsc.timedOut ? ', timed out' : ''}): ${tscErrors.slice(0, 5).join(' | ') || 'no error lines captured'}`,
        );
      }
    }

    // ESLint on changed files only (fast) — unless a baseline is present, in
    // which case the ratchet needs repo-wide counts, so lint the whole repo.
    let lintErrors = 0;
    let lintWarnings = 0;
    let lintSkipped = false;
    const lintTargets = options.baselineHealth
      ? ['.']
      : diff.files.filter((f) => /\.(ts|tsx|js|jsx)$/.test(f) && existsSync(join(root, f)));
    if (lintTargets.length) {
      const eslint = await this.runCommand('npx', ['eslint', '--format', 'json', ...lintTargets], {
        cwd: root,
        timeoutMs,
      });
      try {
        const parsed: { errorCount?: number; warningCount?: number }[] = JSON.parse(
          eslint.stdout,
        ) as { errorCount?: number; warningCount?: number }[];
        for (const file of parsed) {
          lintErrors += file.errorCount ?? 0;
          lintWarnings += file.warningCount ?? 0;
        }
      } catch {
        // No working eslint setup in this repo (missing config, missing
        // binary, npx noise): skip the lint gate, don't fail the stage.
        // A skip is not a code defect — the executor cannot fix it, and
        // treating it as a failure burns both repair rounds on every task
        // before quarantining (found live 2026-11-06: an eslint-less repo
        // could never ship). Same posture as knip below.
        lintSkipped = true;
      }
      if (lintErrors > 0) diagnostics.push(`${lintErrors} eslint error(s) on changed files`);
      const baselineWarnings = options.baselineHealth?.lintWarningCount;
      if (baselineWarnings !== undefined && lintWarnings > baselineWarnings) {
        diagnostics.push(
          `eslint warnings on changed files (${lintWarnings}) exceed baseline (${baselineWarnings})`,
        );
      }
    }

    // Knip unused-export delta — skip gracefully when knip is absent.
    let knipNote = 'knip absent — skipped';
    const knipVersion = await this.runCommand('npx', ['--no-install', 'knip', '--version'], {
      cwd: root,
      timeoutMs: 30_000,
    });
    if (knipVersion.exitCode === 0) {
      const knip = await this.runCommand(
        'npx',
        ['--no-install', 'knip', '--no-progress', '--reporter', 'json'],
        { cwd: root, timeoutMs },
      );
      try {
        const parsed = JSON.parse(knip.stdout) as { files?: unknown; exports?: unknown };
        const unused =
          (Array.isArray(parsed.files) ? parsed.files.length : 0) +
          (Array.isArray(parsed.exports) ? parsed.exports.length : 0);
        knipNote = `knip: ${unused} unused export(s)/file(s)`;
      } catch {
        knipNote = 'knip output unparsable — skipped';
      }
    }

    const failed = diagnostics.length > 0;
    return {
      stage: 1,
      name: 'Static & Type',
      status: failed ? 'fail' : 'pass',
      durationMs: Date.now() - started,
      details: `tsc errors: ${tscErrors.length}, eslint errors: ${lintErrors}, warnings: ${lintWarnings}${lintSkipped ? ' (lint skipped)' : ''}; ${knipNote}`,
      diagnostics,
      metrics: { lintErrors, lintWarnings },
    };
  }

  // -- Stage 2 --------------------------------------------------------------

  async runStage2(
    worktreePath: string,
    diff: WorktreeDiff,
    task: VerificationTask,
    options: VerificationOptions,
    priorLint?: { lintErrors?: number; lintWarnings?: number },
  ): Promise<StageResult & { health?: RepoHealthVector; failedTestIds?: string[] }> {
    const started = Date.now();
    const root = resolve(worktreePath);
    const diagnostics: string[] = [];
    const timeoutMs = options.timeouts?.suiteMs ?? 900_000;
    const quarantined = options.quarantinedFlakes ?? new Set<string>();

    // Related tests first: the test files the task touched.
    const touchedTests = diff.files.filter(
      (f) => /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) && existsSync(join(root, f)),
    );
    if (touchedTests.length) {
      const related = await this.runCommand('npx', ['vitest', 'run', ...touchedTests], {
        cwd: root,
        timeoutMs: options.timeouts?.relatedMs ?? 300_000,
      });
      if (related.exitCode !== 0) {
        diagnostics.push(`related tests failed (exit ${related.exitCode}) for ${task.id}`);
        return {
          stage: 2,
          name: 'Tests',
          status: 'fail',
          durationMs: Date.now() - started,
          details: 'related test run failed',
          diagnostics,
          failedTestIds: [],
        };
      }
    }

    // Full suite with coverage; JSON report to a temp file for counts.
    // Pin to the fast projects when the repo defines vitest projects: a bare
    // `vitest run` would drag e2e and autonomous soak suites into every
    // verification. A stale coverage summary from an earlier run must not be
    // read as this run's result, so delete it before the suite starts.
    await rm(join(root, 'coverage', 'coverage-summary.json'), { force: true }).catch(
      () => undefined,
    );
    const tmpDir = await mkdtemp(join(tmpdir(), 'omnexx-verify-'));
    const reportPath = join(tmpDir, 'vitest.json');
    let suite: RunCommandResult;
    let report: VitestReport = {};
    try {
      suite = await this.runCommand(
        'npx',
        [
          'vitest',
          'run',
          ...detectVitestProjectArgs(root),
          '--coverage',
          // Red runs must still yield a coverage summary for the health
          // vector (vitest skips coverage reports on failure by default).
          '--coverage.reportOnFailure',
          '--coverage.reporter=json-summary',
          '--reporter=json',
          `--outputFile=${reportPath}`,
        ],
        { cwd: root, timeoutMs },
      );
      try {
        report = JSON.parse(await readFile(reportPath, 'utf8')) as VitestReport;
      } catch {
        const errDetail = (suite.stderr || suite.stdout).trim();
        const snippet = errDetail ? `: ${errDetail.slice(-500)}` : '';
        diagnostics.push(
          `vitest JSON report missing/unparsable — full suite result unknown${snippet}`,
        );
      }
    } finally {
      // The report is parsed into memory above; the tmp dir must not leak
      // (one per verify run added up to a dozen per soak).
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
    const failedIds: string[] = [];
    for (const fileResult of report.testResults ?? []) {
      for (const assertion of fileResult.assertionResults ?? []) {
        if (assertion.status === 'failed') {
          // Repo-relative file part: vitest reports absolute paths, and a
          // flake id recorded from one worktree must match the same test
          // failing in another. Exact-match quarantine filtering below
          // depends on this normalization.
          const file = (fileResult.name ?? '').replace(/\\/g, '/');
          const relFile = file.startsWith(`${root.replace(/\\/g, '/')}/`)
            ? file.slice(root.replace(/\\/g, '/').length + 1)
            : file;
          failedIds.push(`${relFile} › ${assertion.fullName ?? assertion.title ?? ''}`);
        }
      }
    }
    // Exact-id quarantine match. Substring matching over-excludes: a
    // quarantined `flaky one` would also exclude `flaky one extra`.
    const blockingFailures = failedIds.filter((id) => !quarantined.has(id));
    const excludedCount = failedIds.length - blockingFailures.length;

    let lineCoveragePct = 0;
    let branchCoveragePct = 0;
    try {
      const summary = JSON.parse(
        await readFile(join(root, 'coverage', 'coverage-summary.json'), 'utf8'),
      ) as CoverageSummary;
      lineCoveragePct = summary.total?.lines?.pct ?? 0;
      branchCoveragePct = summary.total?.branches?.pct ?? 0;
    } catch {
      // No coverage summary (e.g. suite crashed before coverage wrote out).
    }

    // Health vector for the ratchet gate. Test/coverage/duration come from
    // this suite run; tsc is re-measured repo-wide; assertion count and
    // complexity are repo-wide AST scans (cheap — no test run); lint counts
    // come from Stage 1, which lints repo-wide whenever a baseline exists.
    let tscErrorCount = 0;
    if (isTypeScriptProject(root)) {
      const tsc = await this.runCommand('npx', ['tsc', '--noEmit', '--pretty', 'false'], {
        cwd: root,
        timeoutMs: 120_000,
      });
      tscErrorCount = `${tsc.stdout}\n${tsc.stderr}`
        .split('\n')
        .filter((l) => /error TS\d+/.test(l)).length;
    }
    const allTestFiles = [
      ...listFilesRecursive(join(root, 'test'), ['.test.ts', '.test.tsx']),
      ...listFilesRecursive(join(root, 'src'), ['.test.ts', '.test.tsx']),
    ];
    const allSrcFiles = listFilesRecursive(join(root, 'src'), ['.ts', '.tsx']).filter(
      (f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'),
    );
    const health: RepoHealthVector = {
      tscErrorCount,
      lintErrorCount: priorLint?.lintErrors ?? 0,
      lintWarningCount: priorLint?.lintWarnings ?? 0,
      passingTestCount: report.numPassedTests ?? 0,
      totalAssertionCount: countAssertionsInFiles(allTestFiles),
      lineCoveragePct,
      branchCoveragePct,
      maxCyclomaticComplexity: maxComplexityInFiles(allSrcFiles),
      testSuiteDurationMs: suite.durationMs,
    };

    // Touched-file complexity ratchet (spec: max complexity ≤ baseline across
    // touched files). The repo-wide vector above can't express this, so compare
    // the touched files against their own HEAD versions directly.
    const touchedSrc = diff.files.filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && existsSync(join(root, f)),
    );
    if (touchedSrc.length) {
      let headMax = 0;
      let sawHead = false;
      for (const file of touchedSrc) {
        const head = await git(root, ['show', `HEAD:${file}`], { allowFailure: true });
        if (head.exitCode === 0) {
          sawHead = true;
          headMax = Math.max(headMax, analyzeSourceText(head.stdout, file).maxCyclomaticComplexity);
        }
      }
      if (sawHead) {
        const currentMax = maxComplexityInFiles(touchedSrc.map((f) => join(root, f)));
        if (currentMax > headMax) {
          diagnostics.push(
            `max cyclomatic complexity in touched files rose ${headMax} → ${currentMax}`,
          );
        }
      }
    }

    if (suite.timedOut) diagnostics.push('full test suite timed out');
    if (suite.exitCode !== 0 && failedIds.length === 0) {
      const errDetail = (suite.stderr || suite.stdout).trim();
      const snippet = errDetail ? `: ${errDetail.slice(-500)}` : '';
      diagnostics.push(
        `full test suite exited ${suite.exitCode} with no parseable test failures${snippet}`,
      );
    }
    if (blockingFailures.length) {
      diagnostics.push(
        `${blockingFailures.length} blocking test failure(s): ${blockingFailures.slice(0, 5).join(' | ')}`,
      );
    }
    if (options.baselineHealth) {
      if (lineCoveragePct < options.baselineHealth.lineCoveragePct - 0.01) {
        diagnostics.push(
          `line coverage fell ${options.baselineHealth.lineCoveragePct}% → ${lineCoveragePct}%`,
        );
      }
      if (branchCoveragePct < options.baselineHealth.branchCoveragePct - 0.01) {
        diagnostics.push(
          `branch coverage fell ${options.baselineHealth.branchCoveragePct}% → ${branchCoveragePct}%`,
        );
      }
    }

    const failed = diagnostics.length > 0;
    return {
      stage: 2,
      name: 'Tests',
      status: failed ? 'fail' : 'pass',
      durationMs: Date.now() - started,
      details:
        `passed ${report.numPassedTests ?? 0}/${report.numTotalTests ?? 0} tests` +
        (excludedCount ? `, ${excludedCount} quarantined flake(s) excluded` : '') +
        `, line ${lineCoveragePct}%, branch ${branchCoveragePct}%`,
      diagnostics,
      health,
      failedTestIds: blockingFailures,
    };
  }

  // -- Stage 3 --------------------------------------------------------------

  /**
   * Revert-Test Proof: stash src/** changes while keeping test/** changes,
   * run the new/modified tests — they MUST fail on unpatched src — then
   * restore the patch and confirm they pass. Proves the test isn't
   * tautological. File-level backup/restore (no `git stash`, so staged state
   * and untracked files are untouched).
   *
   * Restore discipline (critical): every backed-up file is restored
   * unconditionally (copy-over, hash-verified) on EVERY exit path — pass,
   * fail, timeout, throw — before the stage returns. The backup directory is
   * deleted only after the restore verifies; if restore fails, the backup
   * is kept and the stage fails loudly. A previous version restored only
   * missing files in `finally`, so a tautology failure left the src files
   * reverted to HEAD, destroyed the implementation, and let the repair
   * loop ship a gamed test-only fix.
   */
  async runStage3(
    worktreePath: string,
    diff: WorktreeDiff,
    options: VerificationOptions = {},
  ): Promise<StageResult> {
    const started = Date.now();
    const root = resolve(worktreePath);
    const diagnostics: string[] = [];
    const timeoutMs = options.timeouts?.revertProofMs ?? 300_000;

    const srcFiles = diff.files.filter(
      (f) => (f.startsWith('src/') || f.startsWith('test/')) && !isAnyTestFile(f),
    );
    // Runnable test files only: snapshots are artifacts, not tests to execute.
    const testFiles = diff.files.filter(
      (f) => isAnyTestFile(f) && !isSnapshotFile(f) && existsSync(join(root, f)),
    );
    if (!testFiles.length) {
      return {
        stage: 3,
        name: 'Revert-Test Proof',
        status: 'skipped',
        durationMs: Date.now() - started,
        details: 'no new/modified tests to prove',
        diagnostics,
      };
    }
    if (!srcFiles.length) {
      // No src change to revert against — but that alone is not a pass: a
      // test-only diff that REWRITES existing expectations (the 2026-11-06
      // live case: toBe(5) → toBe(6), src untouched) has nothing to prove
      // and must fail here as well as in Stage 0. A test-only diff that
      // only ADDS tests (new files, or new assertions in an existing file)
      // still skips: there is nothing to revert-prove and nothing weakened.
      const rewritten: string[] = [];
      for (const file of testFiles) {
        if (diff.status.get(file) === 'A') continue; // new test file: pure addition
        const headPath = diff.renames.get(file) ?? file;
        const head = await git(root, ['show', `HEAD:${headPath}`], { allowFailure: true });
        if (head.exitCode !== 0) continue;
        let current: string;
        try {
          current = await readFile(join(root, file), 'utf8');
        } catch {
          continue;
        }
        const changed = findChangedAssertions(head.stdout, current, file);
        if (changed.length > 0)
          rewritten.push(`${file} (${changed.length} changed expectation(s))`);
      }
      if (rewritten.length > 0) {
        diagnostics.push(
          `revert-test proof FAILED: ${rewritten.join(', ')} change test expectations without any source change — there is no src patch to revert against, so the tests prove nothing; test expectations must not change unless the source under test changes too`,
        );
        return {
          stage: 3,
          name: 'Revert-Test Proof',
          status: 'fail',
          durationMs: Date.now() - started,
          details: 'test-only diff rewrites existing expectations with no src change',
          diagnostics,
        };
      }
      return {
        stage: 3,
        name: 'Revert-Test Proof',
        status: 'skipped',
        durationMs: Date.now() - started,
        details: 'no src changes to revert against',
        diagnostics,
      };
    }

    const backupDir = await mkdtemp(join(tmpdir(), 'omnexx-revert-proof-'));
    const backedUp: { file: string; hash: string }[] = [];
    let restoreError: string | undefined;

    // Restore EVERY backed-up file unconditionally (copy over whatever the
    // revert left), verify by hash, and re-apply deletions/renames the diff
    // made. Idempotent: safe to call twice (patched-run restore + finally).
    const restoreAll = async (): Promise<boolean> => {
      let ok = true;
      for (const { file, hash } of backedUp) {
        const backup = join(backupDir, file);
        const dest = join(root, file);
        try {
          await mkdir(dirname(dest), { recursive: true });
          await copyFile(backup, dest);
          const now = createHash('sha256')
            .update(await readFile(dest))
            .digest('hex');
          if (now !== hash) {
            ok = false;
            restoreError = `restore verification failed for ${file} (hash mismatch)`;
          }
        } catch (err) {
          ok = false;
          restoreError = `failed to restore ${file}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      // Files the diff deleted: the revert recreated them from HEAD; the
      // original state had them absent.
      for (const file of srcFiles) {
        if (diff.status.get(file) === 'D') {
          await rm(join(root, file), { force: true }).catch(() => undefined);
        }
        // Renamed files: the revert recreated the old path; remove it again.
        const oldPath = diff.renames.get(file);
        if (oldPath) await rm(join(root, oldPath), { force: true }).catch(() => undefined);
      }
      return ok;
    };

    const stageResult = (status: 'pass' | 'fail', details: string): StageResult => ({
      stage: 3,
      name: 'Revert-Test Proof',
      status,
      durationMs: Date.now() - started,
      details,
      diagnostics,
    });

    let result: StageResult | undefined;
    try {
      // Back up current src files (hash-recorded), then revert them to HEAD:
      // added files are deleted, renames revert to the old path, everything
      // else checks out its HEAD version.
      for (const file of srcFiles) {
        const abs = join(root, file);
        if (!existsSync(abs)) continue;
        const backup = join(backupDir, file);
        await mkdir(dirname(backup), { recursive: true });
        await copyFile(abs, backup);
        const hash = createHash('sha256')
          .update(await readFile(backup))
          .digest('hex');
        backedUp.push({ file, hash });
      }
      for (const file of srcFiles) {
        const oldPath = diff.renames.get(file);
        if (diff.status.get(file) === 'A') {
          await rm(join(root, file), { force: true });
        } else if (oldPath) {
          await rm(join(root, file), { force: true });
          await git(root, ['checkout', 'HEAD', '--', oldPath], { allowFailure: true });
        } else {
          await git(root, ['checkout', 'HEAD', '--', file], { allowFailure: true });
        }
      }

      const unpatched = await this.runCommand('npx', ['vitest', 'run', ...testFiles], {
        cwd: root,
        timeoutMs,
      });
      if (unpatched.timedOut) {
        // A timeout is not proof the tests fail without the patch.
        diagnostics.push(
          'revert-test proof INCONCLUSIVE: the unpatched run timed out — a timeout does not prove the tests fail without the src patch',
        );
        result = stageResult('fail', 'unpatched run timed out (inconclusive)');
      } else if (unpatched.exitCode === 0) {
        diagnostics.push(
          `revert-test proof FAILED: new/modified tests pass on unpatched src — they are tautological (${testFiles.join(', ')})`,
        );
        result = stageResult('fail', 'tests pass without the src patch');
      } else {
        // Restore the patch and confirm the tests pass with it.
        const restored = await restoreAll();
        if (!restored) {
          diagnostics.push(
            `revert-test proof FAILED: could not restore src files after the revert (${restoreError ?? 'unknown error'}); backup kept at ${backupDir}`,
          );
          result = stageResult('fail', 'src restore failed after revert');
        } else {
          const patched = await this.runCommand('npx', ['vitest', 'run', ...testFiles], {
            cwd: root,
            timeoutMs,
          });
          if (patched.timedOut) {
            diagnostics.push(
              'revert-test proof INCONCLUSIVE: the patched run timed out — cannot confirm the tests pass with the patch',
            );
            result = stageResult('fail', 'patched run timed out (inconclusive)');
          } else if (patched.exitCode !== 0) {
            diagnostics.push(
              `tests fail even with the src patch applied (exit ${patched.exitCode})`,
            );
            result = stageResult('fail', 'tests fail with patch applied');
          } else {
            result = stageResult(
              'pass',
              `tests fail on unpatched src and pass with the patch (${testFiles.length} file(s))`,
            );
          }
        }
      }
    } catch (err) {
      diagnostics.push(
        `revert-test proof errored: ${err instanceof Error ? err.message : String(err)}`,
      );
      result = stageResult('fail', 'revert-test proof errored');
    } finally {
      // Never leave the worktree reverted, on any path. The backup is
      // deleted only after the restore verifies.
      const restored = await restoreAll();
      if (restored) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      } else {
        diagnostics.push(
          `CRITICAL: src restore after revert-test proof failed (${restoreError ?? 'unknown error'}); original files preserved at ${backupDir} for manual recovery`,
        );
        result = stageResult('fail', 'src restore failed after revert');
      }
    }
    // Every try/catch path assigns `result` (TS definite-assignment
    // analysis enforces it); the finally restore can only overwrite it.
    return result;
  }

  // -- Stage 4 --------------------------------------------------------------

  async runStage4(
    worktreePath: string,
    task: VerificationTask,
    diff: WorktreeDiff,
    options: VerificationOptions,
  ): Promise<StageResult> {
    const started = Date.now();
    const root = resolve(worktreePath);
    if (!options.criticFn) {
      return {
        stage: 4,
        name: 'Adversarial Critic',
        status: 'skipped',
        durationMs: Date.now() - started,
        details: 'no criticFn configured — stage skipped, not blocking',
        diagnostics: [],
      };
    }
    let rules = options.claudeMdRules ?? '';
    if (!rules) {
      try {
        rules = await readFile(join(root, 'CLAUDE.md'), 'utf8');
      } catch {
        rules = '';
      }
    }
    const clipped = clipDiff(diff.diff, 30_000);
    let raw: unknown;
    try {
      raw = await options.criticFn({
        task,
        rules,
        diff: clipped,
      });
    } catch (err) {
      // A critic that errors (provider down, timeout, malformed transport)
      // fails closed: the stage fails, it never silently passes.
      return {
        stage: 4,
        name: 'Adversarial Critic',
        status: 'fail',
        durationMs: Date.now() - started,
        details: 'critic call failed — stage fails closed',
        diagnostics: [
          `critic call failed: ${err instanceof Error ? err.message : String(err)} — treat as REJECT`,
        ],
      };
    }
    const grade = gradeCritic(raw);
    if (!grade) {
      return {
        stage: 4,
        name: 'Adversarial Critic',
        status: 'fail',
        durationMs: Date.now() - started,
        details: 'critic returned an unusable grade (malformed JSON or APPROVE with a sub-4 score)',
        diagnostics: ['critic grade unusable — treat as REJECT'],
      };
    }
    const approved = grade.verdict === 'APPROVE';
    return {
      stage: 4,
      name: 'Adversarial Critic',
      status: approved ? 'pass' : 'fail',
      durationMs: Date.now() - started,
      details: `logic ${grade.logic_soundness}/5, minimal ${grade.minimal_diff}/5, conventions ${grade.convention_compliance}/5, side-effects ${grade.unintended_side_effects}/5 → ${grade.verdict}${grade.notes ? ` — ${grade.notes}` : ''}`,
      diagnostics: approved
        ? []
        : [`critic verdict ${grade.verdict}: ${grade.notes ?? 'no notes'}`],
    };
  }
}

/** Deterministic fingerprint of a diff, for tombstones / oscillation history. */
export function diffFingerprint(diff: string): string {
  return createHash('sha256').update(diff).digest('hex');
}

/**
 * Human-readable verification receipt for PR bodies: one line per stage
 * (name, status, duration, details) plus the measured health vector, so a
 * reviewer sees exactly what was proven without opening the daemon log.
 */
export function formatVerificationReceipt(result: VerificationResult): string {
  const lines: string[] = [`verification: ${result.outcome} (repair round ${result.repairRound})`];
  for (const s of result.stages) {
    lines.push(`- Stage ${s.stage} ${s.name}: ${s.status} (${s.durationMs}ms) — ${s.details}`);
  }
  if (result.health) {
    const h = result.health;
    lines.push(
      `- Health: tsc errors ${h.tscErrorCount}, lint errors ${h.lintErrorCount}, lint warnings ${h.lintWarningCount}, passing tests ${h.passingTestCount}, assertions ${h.totalAssertionCount}, line coverage ${h.lineCoveragePct}%, branch coverage ${h.branchCoveragePct}%, max complexity ${h.maxCyclomaticComplexity}, suite ${h.testSuiteDurationMs}ms`,
    );
  }
  if (result.verifiedDiffFingerprint !== undefined) {
    lines.push(`- Verified diff fingerprint: ${result.verifiedDiffFingerprint.slice(0, 16)}…`);
  }
  return lines.join('\n');
}
