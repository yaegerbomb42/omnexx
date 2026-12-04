import { execa } from 'execa';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { killGroup } from '../core/exec.js';

/**
 * Shared low-level plumbing for the autonomous daemon's verification modules:
 * TypeScript AST analysis (assertion counting, skip/only detection, cyclomatic
 * complexity, import collection) and a small injectable command runner so the
 * pipeline, ratchet and flake detector can all be unit-tested with stubbed
 * commands instead of spawning real tsc / vitest runs.
 */

// ---------------------------------------------------------------------------
// Command runner
// ---------------------------------------------------------------------------

export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; timeoutMs?: number; env?: Record<string, string> },
) => Promise<RunCommandResult>;

/**
 * Default runner: execa, never throws on non-zero exit, never hangs forever.
 * Runs in its own process group; on timeout the whole group is killed
 * (SIGTERM, then SIGKILL after a grace period) — execa's own `timeout` only
 * kills the direct child, which leaks test-runner workers.
 */
export const defaultRunCommand: RunCommand = async (command, args, opts) => {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const child = execa(command, [...args], {
    cwd: opts.cwd,
    reject: false,
    detached: true,
    maxBuffer: 64 * 1024 * 1024,
    stripFinalNewline: true,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });
  let timedOut = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid === undefined) return;
          const pid = child.pid;
          graceTimer = setTimeout(() => { killGroup(pid, 'SIGKILL'); }, 5_000);
          graceTimer.unref();
          killGroup(pid, 'SIGTERM');
        }, timeoutMs)
      : undefined;
  const result = await child;
  if (timer) clearTimeout(timer);
  if (graceTimer) clearTimeout(graceTimer);
  if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL');
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode ?? -1,
    timedOut,
    durationMs: Date.now() - started,
  };
};

// ---------------------------------------------------------------------------
// AST analysis (TypeScript compiler API — no ts-morph dependency in this repo)
// ---------------------------------------------------------------------------

export interface SourceAnalysis {
  /** Calls to expect(...) / assert(...) (including expect(x).toBe, assert.ok, …). */
  assertionCount: number;
  /** Any `.skip` / `.only` / xdescribe / xit / fit marker. */
  hasSkipOrOnly: boolean;
  /** Highest per-function cyclomatic complexity (1 + decision points). */
  maxCyclomaticComplexity: number;
  /** Raw relative import specifiers (`./…` / `../…`). */
  relativeImports: string[];
}

const TEST_FNS = new Set([
  'describe',
  'it',
  'test',
  'suite',
  'context',
  'xit',
  'xdescribe',
  'xtest',
  'fit',
  'fdescribe',
]);
/** Property names that skip, focus or stub a test when chained off a test fn. */
const SKIP_ONLY = new Set(['skip', 'only', 'todo', 'skipIf', 'runIf']);
/** Bare identifiers that are themselves skip/focus markers. */
const SKIP_IDENTIFIERS = new Set(['xit', 'xdescribe', 'xtest', 'fit', 'fdescribe']);

/**
 * True when a call's callee chain roots at a test function and passes through a
 * skip/only/todo/skipIf/runIf property anywhere along the chain. Walks through
 * property accesses, element accesses with string literals, and curried calls
 * (`describe.skipIf(cond)(...)`, `test.describe.skip(...)`, `it['skip'](...)`).
 */
function isSkipOrOnlyCall(callee: ts.Expression): boolean {
  const names: string[] = [];
  let node: ts.Expression = callee;
  for (;;) {
    if (ts.isPropertyAccessExpression(node)) {
      names.push(node.name.text);
      node = node.expression;
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression)
    ) {
      names.push(node.argumentExpression.text);
      node = node.expression;
    } else if (ts.isCallExpression(node)) {
      node = node.expression;
    } else {
      break;
    }
  }
  if (!ts.isIdentifier(node)) return false;
  if (SKIP_IDENTIFIERS.has(node.text)) return true;
  if (!TEST_FNS.has(node.text)) return false;
  return names.some((n) => SKIP_ONLY.has(n));
}

/** A test file: `*.test.*` or `*.spec.*` in any JS/TS flavour. */
const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
export function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_RE.test(filePath);
}

// ---------------------------------------------------------------------------
// Expected values (`expect(...).toBe/toEqual/toStrictEqual(<literal>)`)
// ---------------------------------------------------------------------------

export interface ExpectedAssertion {
  /** Title of the enclosing `it`/`test`, with enclosing `describe` titles joined by ` › `. */
  testTitle: string;
  matcher: 'toBe' | 'toEqual' | 'toStrictEqual';
  /** Source text of the expected value (`toBe(5)` → `5`; `toBe(-1)` → `-1`). */
  expected: string;
  /** Source text of the value under test (`expect(add(2, 3))` → `add(2, 3)`). */
  actual: string;
}

const EXPECT_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);

/** Literal expected values only: a non-literal (`toBe(SOME_CONST)`) cannot be compared by text. */
function isLiteralExpected(node: ts.Node): boolean {
  return (
    ts.isNumericLiteral(node) ||
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isArrayLiteralExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    (ts.isPrefixUnaryExpression(node) &&
      (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
      ts.isNumericLiteral(node.operand))
  );
}

/**
 * The `expect(...)` call a matcher chain hangs off (`expect(x).toBe` /
 * `expect(x).not.toBe`), or undefined when the chain does not root at one.
 */
function expectRoot(node: ts.Node): ts.CallExpression | undefined {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && callee.text === 'expect') return node;
    return undefined;
  }
  if (ts.isPropertyAccessExpression(node)) return expectRoot(node.expression);
  return undefined;
}

/**
 * Extract every `expect(<actual>).toBe/toEqual/toStrictEqual(<literal>)`
 * assertion, tagged with its enclosing test title. Pure — no filesystem
 * access. Used by the verification pipeline to tell a weakened expectation
 * (`toBe(5)` → `toBe(6)`) from an added one: changing an expected value
 * keeps the assertion count the same, so counting alone cannot see it.
 *
 * Known limits: non-literal expected values are skipped (not comparable by
 * text), and `it.each`/`test.each` titles are not resolved (the title is the
 * enclosing describe scope, or '' at top level).
 */
export function extractExpectations(sourceText: string, fileName = 'file.ts'): ExpectedAssertion[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const out: ExpectedAssertion[] = [];

  const titleOf = (call: ts.CallExpression): string | undefined => {
    const first = call.arguments[0];
    return first && ts.isStringLiteral(first) ? first.text : undefined;
  };

  const visit = (node: ts.Node, scope: string, testTitle: string): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      // describe('...', fn): extend the scope for the children.
      if (ts.isIdentifier(callee) && (callee.text === 'describe' || callee.text === 'xdescribe')) {
        const title = titleOf(node);
        const nextScope = title === undefined ? scope : scope ? `${scope} › ${title}` : title;
        node.forEachChild((child) => {
          visit(child, nextScope, testTitle);
        });
        return;
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'describe' &&
        (callee.name.text === 'skip' || callee.name.text === 'only')
      ) {
        const title = titleOf(node);
        const nextScope = title === undefined ? scope : scope ? `${scope} › ${title}` : title;
        node.forEachChild((child) => {
          visit(child, nextScope, testTitle);
        });
        return;
      }
      // it('...', fn) / test('...', fn): the callback's assertions belong to this title.
      if (
        ts.isIdentifier(callee) &&
        (callee.text === 'it' ||
          callee.text === 'test' ||
          callee.text === 'xit' ||
          callee.text === 'fit' ||
          callee.text === 'xtest')
      ) {
        const title = titleOf(node);
        const full = title === undefined ? testTitle : scope ? `${scope} › ${title}` : title;
        node.forEachChild((child) => {
          visit(child, scope, full);
        });
        return;
      }
      // expect(<actual>).toBe/toEqual/toStrictEqual(<literal>)
      if (ts.isPropertyAccessExpression(callee) && EXPECT_MATCHERS.has(callee.name.text)) {
        const root = expectRoot(callee.expression);
        const expectedArg = node.arguments[0];
        if (root && root.arguments.length > 0 && expectedArg && isLiteralExpected(expectedArg)) {
          out.push({
            testTitle,
            matcher: callee.name.text as ExpectedAssertion['matcher'],
            expected: expectedArg.getText(sf),
            actual: (root.arguments[0] as ts.Node).getText(sf),
          });
        }
      }
    }
    node.forEachChild((child) => {
      visit(child, scope, testTitle);
    });
  };
  visit(sf, '', '');
  return out;
}

function isDecision(node: ts.Node): boolean {
  if (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node)
  ) {
    return true;
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    return (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    );
  }
  return false;
}

/** Analyse one source text. Pure — no filesystem access. */
export function analyzeSourceText(sourceText: string, fileName = 'file.ts'): SourceAnalysis {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  let assertionCount = 0;
  let hasSkipOrOnly = false;
  let maxComplexity = 0;
  const relativeImports: string[] = [];

  const isTestCall = (node: ts.CallExpression): boolean => {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text === 'expect' || callee.text === 'assert';
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
      return callee.expression.text === 'expect' || callee.expression.text === 'assert';
    }
    return false;
  };

  const isFunctionLike = (node: ts.Node): boolean =>
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node);

  // Cyclomatic complexity, scored per function (nested functions get their own
  // budget) plus one unit for top-level code.
  const scoreFunction = (fn: ts.Node): void => {
    let decisions = 0;
    const walk = (node: ts.Node): void => {
      if (isFunctionLike(node)) {
        scoreFunction(node);
        return;
      }
      if (isDecision(node)) decisions++;
      ts.forEachChild(node, walk);
    };
    ts.forEachChild(fn, walk);
    maxComplexity = Math.max(maxComplexity, 1 + decisions);
  };
  let topLevelDecisions = 0;
  const walkTopLevel = (node: ts.Node): void => {
    if (isFunctionLike(node)) {
      scoreFunction(node);
      return;
    }
    if (isDecision(node)) topLevelDecisions++;
    ts.forEachChild(node, walkTopLevel);
  };
  ts.forEachChild(sf, walkTopLevel);
  maxComplexity = Math.max(maxComplexity, 1 + topLevelDecisions);

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith('.')) relativeImports.push(spec);
    }
    // Re-exports (`export { x } from './y'`) are inbound edges too — barrel
    // files would otherwise hide the modules they re-export.
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith('.')) relativeImports.push(spec);
    }
    if (ts.isCallExpression(node)) {
      if (isTestCall(node)) assertionCount++;
      if (isSkipOrOnlyCall(node.expression)) hasSkipOrOnly = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { assertionCount, hasSkipOrOnly, maxCyclomaticComplexity: maxComplexity, relativeImports };
}

/** Analyse one file from disk. Returns zeros when the file cannot be read. */
export function analyzeFile(filePath: string): SourceAnalysis {
  try {
    return analyzeSourceText(readFileSync(filePath, 'utf8'), filePath);
  } catch {
    return {
      assertionCount: 0,
      hasSkipOrOnly: false,
      maxCyclomaticComplexity: 0,
      relativeImports: [],
    };
  }
}

/** Total expect/assert calls across the given files. */
export function countAssertionsInFiles(filePaths: readonly string[]): number {
  return filePaths.reduce((sum, p) => sum + analyzeFile(p).assertionCount, 0);
}

/** Highest per-function cyclomatic complexity across the given files. */
export function maxComplexityInFiles(filePaths: readonly string[]): number {
  return filePaths.reduce((max, p) => Math.max(max, analyzeFile(p).maxCyclomaticComplexity), 0);
}

/** Relative import specifiers of one file (for the flake detector's import graph). */
export function collectRelativeImports(filePath: string): string[] {
  return analyzeFile(filePath).relativeImports;
}

// ---------------------------------------------------------------------------
// Exported symbols (for the shipping risk model: exported-symbol change ⇒ public-api)
// ---------------------------------------------------------------------------

/**
 * Names a module exports: `export function/class/const/let/var/interface/type/enum X`,
 * `export { A, B as C }` (exported names), `export default …` → 'default', and
 * `export * from '…'` → '*'. Pure — no filesystem access.
 */
export function collectExportedSymbols(sourceText: string, fileName = 'file.ts'): Set<string> {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
  const isExported = (node: ts.Node): boolean => hasModifier(node, ts.SyntaxKind.ExportKeyword);
  const isDefault = (node: ts.Node): boolean => hasModifier(node, ts.SyntaxKind.DefaultKeyword);

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) names.add(el.name.text);
      } else if (!stmt.exportClause) {
        names.add('*');
      }
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      names.add('default');
      continue;
    }
    if (!isExported(stmt)) continue;
    if (isDefault(stmt)) {
      names.add('default');
      continue;
    }
    if (
      ts.isFunctionDeclaration(stmt) ||
      ts.isClassDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt)
    ) {
      if (stmt.name) names.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
        else if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) names.add(el.name.text);
          }
        }
      }
    }
  }
  return names;
}

/** True when the exported-symbol set differs between two versions of a module. */
export function exportedSymbolsChanged(
  headText: string,
  currentText: string,
  fileName = 'file.ts',
): boolean {
  const before = collectExportedSymbols(headText, fileName);
  const after = collectExportedSymbols(currentText, fileName);
  if (before.size !== after.size) return true;
  for (const name of before) if (!after.has(name)) return true;
  return false;
}
