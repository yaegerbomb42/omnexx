import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { compareCodeUnits } from '../providers/cache-pinning.js';

/**
 * Affected-test selection from the import graph: a spec runs when its transitive import
 * closure (bounded depth) reaches a changed file, when its name mirrors a changed source
 * file, or when it changed itself. Selection is computed in-process so the verify layer
 * knows the spec list, the reason, and the fallback decision before anything runs —
 * runner-native `vitest related` cannot report any of those, and it pays a graph walk
 * even when the answer is "almost everything".
 *
 * Fallbacks (run the full suite) are deliberate: config/infra changes can affect every
 * spec; an empty selection on a source change means the graph missed an edge (dynamic
 * imports, aliases); a selection covering ≥80% of the suite saves nothing. When the
 * graph itself is unavailable (no specs discovered, scan budget exceeded) the selection
 * is marked `unavailable` so callers may defer to runner-native narrowing instead.
 */

export interface AffectedSelection {
  /** Repo-relative spec paths to run, code-unit sorted. Empty when `fallback`. */
  tests: string[];
  /** Specs discovered in the selected languages. */
  total: number;
  /** Why these specs (or why the full suite) — recorded on the gate result. */
  reason: string;
  /** True: run the full suite instead of `tests`. */
  fallback: boolean;
  /** True when the graph could not be built at all; runner-native narrowing may still work. */
  unavailable?: boolean;
}

export interface AffectedOptions {
  cwd: string;
  /** Import hops followed from a spec. Default 6. */
  maxDepth?: number;
  /** Selection share at/above which narrowing is pointless. Default 0.8. */
  fallbackRatio?: number;
  /** Languages to select for; inferred from the changed files when omitted. */
  languages?: readonly ('js' | 'py')[];
}

export type VerifyMode = 'affected' | 'strict';

/** `OMNEXX_TRAJECTORY_VERIFY=strict` runs full suites; anything else selects affected specs. */
export function verifyModeFromEnv(env: Record<string, string | undefined>): VerifyMode {
  return env.OMNEXX_TRAJECTORY_VERIFY === 'strict' ? 'strict' : 'affected';
}

const JS_EXT = /\.[cm]?[jt]sx?$/;
const JS_TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const PY_TEST = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const MAX_WALK_ENTRIES = 20_000;
const MAX_WALK_DEPTH = 14;
const MAX_SCANNED_FILES = 4_000;
const MAX_IMPORTS_PER_FILE = 64;
const MAX_FILE_BYTES = 512_000;
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
]);

/** Changes that can invalidate every spec: runner/build config, lockfiles, test setup. */
const CONFIG_FILE =
  /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig(?:\..*)?\.json|jsconfig\.json|vitest\.config\.[^/]+|jest\.config\.[^/]+|vite\.config\.[^/]+|webpack\.config\.[^/]+|babel\.config\.[^/]+|\.babelrc[^/]*|pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|conftest\.py|setupTests?\.[^/]+|vitest\.setup\.[^/]+|test[-_.]?setup\.[^/]+)$/;
/** Non-spec files inside test trees are shared infrastructure (helpers, fixtures, setup). */
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|spec)\//;

const isJsTest = (p: string): boolean =>
  JS_TEST.test(p) || (/(?:^|\/)__tests__\//.test(p) && JS_EXT.test(p));
const isPyTest = (p: string): boolean => PY_TEST.test(p);
const isTestFile = (p: string): boolean => isJsTest(p) || isPyTest(p);
const isSourceFile = (p: string): boolean =>
  (JS_EXT.test(p) || p.endsWith('.py')) && !isTestFile(p);

const toRel = (cwd: string, abs: string): string => relative(cwd, abs).split('\\').join('/');
const toAbs = (cwd: string, p: string): string => (isAbsolute(p) ? p : resolve(cwd, p));

function isFile(abs: string): boolean {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** Every spec and source file under `cwd` (bounded walk), repo-relative. */
function discoverFiles(cwd: string): { tests: string[]; sources: string[] } {
  const tests: string[] = [];
  const sources: string[] = [];
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || visited > MAX_WALK_ENTRIES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      visited++;
      if (visited > MAX_WALK_ENTRIES) return;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name) && !e.name.startsWith('.')) walk(abs, depth + 1);
      } else if (e.isFile() && isTestFile(e.name)) {
        tests.push(toRel(cwd, abs));
      } else if (e.isFile() && (JS_EXT.test(e.name) || e.name.endsWith('.py'))) {
        sources.push(toRel(cwd, abs));
      }
    }
  };
  walk(cwd, 0);
  return { tests: tests.sort(compareCodeUnits), sources };
}

const JS_SPECIFIER =
  /(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const JS_RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

function resolveJs(fromDir: string, spec: string, cwd: string): string | undefined {
  let base: string;
  if (spec.startsWith('.')) base = resolve(fromDir, spec);
  else if (spec.startsWith('@/')) base = resolve(cwd, 'src', spec.slice(2));
  else if (spec.startsWith('/')) base = resolve(cwd, `.${spec}`);
  else return undefined; // bare specifier: a dependency, never a changed source file
  const candidates = [base];
  for (const ext of JS_RESOLVE_EXTS) candidates.push(`${base}${ext}`);
  // ESM TypeScript style: './foo.js' names foo.ts on disk.
  if (/\.m?js$/.test(base)) {
    candidates.push(base.replace(/\.m?js$/, '.ts'), base.replace(/\.m?js$/, '.tsx'));
  }
  for (const ext of JS_RESOLVE_EXTS) candidates.push(join(base, `index${ext}`));
  return candidates.find(isFile);
}

const PY_FROM = /^\s*from\s+(\.*)([\w.]*)\s+import\s+\(?([^)\n]+)/gm;
const PY_IMPORT = /^\s*import\s+([\w.,\s]+)/gm;

function pyCandidates(roots: readonly string[], dotted: string): string[] {
  const parts = dotted.split('.').filter(Boolean);
  const out: string[] = [];
  for (const root of roots) {
    out.push(join(root, ...parts) + '.py', join(root, ...parts, '__init__.py'));
  }
  return out;
}

function resolvePy(fromDir: string, cwd: string, dots: string, mod: string, names: string): string[] {
  const roots: string[] = [];
  if (dots) {
    let dir = fromDir;
    for (let i = 1; i < dots.length; i++) dir = dirname(dir);
    roots.push(dir);
  } else {
    roots.push(cwd, join(cwd, 'src'), fromDir);
  }
  const found = new Set<string>();
  const modules = mod ? [mod] : [];
  // `from a.b import c` may name the submodule a/b/c.py; `from . import c` names ./c.py.
  for (const name of names.split(',').map((s) => s.trim().split(/\s+as\s+/)[0] ?? '')) {
    if (/^\w+$/.test(name)) modules.push(mod ? `${mod}.${name}` : name);
  }
  for (const m of modules) {
    for (const cand of pyCandidates(roots, m)) {
      if (isFile(cand)) found.add(cand);
    }
  }
  return [...found];
}

/** Absolute paths `abs` imports (bounded, memoized by the caller's cache). */
function importsOf(abs: string, cwd: string, cache: Map<string, string[]>): string[] {
  const hit = cache.get(abs);
  if (hit) return hit;
  let text = '';
  try {
    if (statSync(abs).size <= MAX_FILE_BYTES) text = readFileSync(abs, 'utf8');
  } catch {
    text = '';
  }
  const out = new Set<string>();
  const fromDir = dirname(abs);
  if (JS_EXT.test(abs)) {
    for (const m of text.matchAll(JS_SPECIFIER)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      const resolved = resolveJs(fromDir, spec, cwd);
      if (resolved) out.add(resolved);
      if (out.size >= MAX_IMPORTS_PER_FILE) break;
    }
  } else if (abs.endsWith('.py')) {
    for (const m of text.matchAll(PY_FROM)) {
      for (const f of resolvePy(fromDir, cwd, m[1] ?? '', m[2] ?? '', m[3] ?? '')) out.add(f);
      if (out.size >= MAX_IMPORTS_PER_FILE) break;
    }
    if (out.size < MAX_IMPORTS_PER_FILE) {
      for (const m of text.matchAll(PY_IMPORT)) {
        for (const mod of (m[1] ?? '').split(',')) {
          const name = mod.trim().split(/\s+as\s+/)[0] ?? '';
          if (!/^[\w.]+$/.test(name)) continue;
          for (const f of resolvePy(fromDir, cwd, '', name, '')) out.add(f);
        }
        if (out.size >= MAX_IMPORTS_PER_FILE) break;
      }
    }
  }
  const list = [...out];
  cache.set(abs, list);
  return list;
}

/** Mirror spec paths for a changed source file (same dir, __tests__, src→test mirrors). */
function mirrorCandidates(rel: string): string[] {
  const out: string[] = [];
  const dir = dirname(rel);
  const file = rel.slice(dir === '.' ? 0 : dir.length + 1);
  const dirs = [dir, join(dir, '__tests__')];
  if (rel.startsWith('src/')) {
    for (const root of ['test', 'tests', '__tests__']) {
      dirs.push(join(root, dirname(rel.slice(4))));
    }
  }
  if (JS_EXT.test(rel)) {
    const base = file.replace(JS_EXT, '');
    for (const d of dirs)
      for (const kind of ['test', 'spec'])
        for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
          out.push(join(d, `${base}.${kind}${ext}`).split('\\').join('/'));
  } else if (rel.endsWith('.py')) {
    const base = file.replace(/\.py$/, '');
    for (const d of dirs) out.push(join(d, `test_${base}.py`), join(d, `${base}_test.py`));
    // Flat and package-mirrored test roots: pkg/x.py → tests/test_x.py, tests/pkg/test_x.py.
    for (const root of ['tests', 'test']) {
      out.push(join(root, `test_${base}.py`), join(root, dir, `test_${base}.py`));
    }
    if (rel.startsWith('src/')) {
      out.push(join('tests', dirname(rel.slice(4)), `test_${base}.py`));
    }
  }
  return out;
}

const fallback = (
  total: number,
  reason: string,
  unavailable = false,
): AffectedSelection => ({
  tests: [],
  total,
  reason,
  fallback: true,
  ...(unavailable ? { unavailable: true } : {}),
});

/**
 * The specs affected by `changedFiles` (repo-relative), or a fallback to the full suite.
 * Synchronous and bounded: discovery + import scans are capped, and any doubt resolves to
 * the full suite rather than a spec list that might miss a failure.
 */
export function selectAffectedTests(
  changedFiles: readonly string[],
  opts: AffectedOptions,
): AffectedSelection {
  const cwd = resolve(opts.cwd);
  const maxDepth = opts.maxDepth ?? 6;
  const ratio = opts.fallbackRatio ?? 0.8;
  const changed = [...new Set(changedFiles.map((f) => f.split('\\').join('/')))];
  if (!changed.length) return fallback(0, 'no changed files');

  const languages =
    opts.languages ??
    ([
      ...(changed.some((f) => JS_EXT.test(f)) ? ['js' as const] : []),
      ...(changed.some((f) => f.endsWith('.py')) ? ['py' as const] : []),
    ] as ('js' | 'py')[]);
  if (!languages.length) return fallback(0, 'no source changes');

  const found = discoverFiles(cwd);
  const discovered = found.tests.filter((t) => languages.includes(isPyTest(t) ? 'py' : 'js'));
  const total = discovered.length;
  if (!total) return fallback(0, `no test files discovered under ${cwd}`, true);

  for (const f of changed) {
    if (CONFIG_FILE.test(f)) return fallback(total, `changed config/infra file ${f}`);
    if (TEST_DIR.test(f) && !isTestFile(f)) {
      return fallback(total, `changed test infrastructure ${f}`);
    }
  }

  const discoveredAbs = new Set(discovered.map((t) => toAbs(cwd, t)));
  const changedAbs = new Set(changed.map((f) => toAbs(cwd, f)));
  const selected = new Set<string>();
  let mirrors = 0;

  // Changed specs run; mirror specs run even when the graph cannot see the edge
  // (dynamic imports, fixtures loaded by name).
  for (const f of changed) {
    if (isTestFile(f) && discoveredAbs.has(toAbs(cwd, f))) selected.add(f);
    if (isSourceFile(f)) {
      for (const cand of mirrorCandidates(f)) {
        if (discoveredAbs.has(toAbs(cwd, cand)) && !selected.has(cand)) {
          selected.add(cand);
          mirrors++;
        }
      }
    }
  }

  // Graph reachability, computed once in reverse: scan every candidate file's imports
  // (each file read once), invert the edges, then walk importers outward from the
  // changed set. A spec at reverse distance d reaches a changed file in d hops.
  const candidates = [
    ...discovered,
    ...found.sources.filter((s) => languages.includes(s.endsWith('.py') ? 'py' : 'js')),
  ];
  if (candidates.length > MAX_SCANNED_FILES) {
    return fallback(total, 'import graph exceeded the scan budget', true);
  }
  const cache = new Map<string, string[]>();
  const importers = new Map<string, string[]>();
  for (const rel of candidates) {
    const abs = toAbs(cwd, rel);
    for (const dep of importsOf(abs, cwd, cache)) {
      const list = importers.get(dep);
      if (list) list.push(abs);
      else importers.set(dep, [abs]);
    }
  }
  const specAbs = new Map(discovered.map((t) => [toAbs(cwd, t), t]));
  const seen = new Set<string>(changedAbs);
  let frontier = [...changedAbs];
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const importer of importers.get(file) ?? []) {
        if (seen.has(importer)) continue;
        seen.add(importer);
        next.push(importer);
        const spec = specAbs.get(importer);
        if (spec) selected.add(spec);
      }
    }
    frontier = next;
  }

  const tests = [...selected].sort(compareCodeUnits);
  const sourceChanged = changed.some(isSourceFile);
  if (!tests.length) {
    return fallback(
      total,
      sourceChanged
        ? 'no spec reaches the changed files (graph may miss dynamic edges)'
        : 'no spec reaches the changed files',
    );
  }
  if (tests.length >= Math.ceil(total * ratio)) {
    return fallback(
      total,
      `selection covers ${tests.length} of ${total} specs (≥${Math.round(ratio * 100)}%) — narrowing saves nothing`,
    );
  }
  const mirrorNote = mirrors ? ` + ${mirrors} mirror match${mirrors === 1 ? '' : 'es'}` : '';
  return {
    tests,
    total,
    reason: `${tests.length} of ${total} specs reach the change (import graph ≤${maxDepth} hops${mirrorNote})`,
    fallback: false,
  };
}

const SHELL_OPS = /[;&|<>`$()\n]/;
const ENV = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const BIN = String.raw`(?:npx\s+|bunx\s+|pnpm\s+(?:exec\s+)?|yarn(?:\s+dlx)?\s+)?(?:\S*/)?`;
const VITEST = new RegExp(String.raw`^(${ENV}${BIN}vitest)(?:\s+run)?((?:\s+.*)?)$`);
const JEST = new RegExp(String.raw`^(${ENV}${BIN}jest)((?:\s+.*)?)$`);
const PYTEST = new RegExp(
  String.raw`^(${ENV}(?:(?:uv\s+run|poetry\s+run|pipenv\s+run)\s+)?(?:python3?\s+-m\s+)?(?:\S*/)?pytest)((?:\s+.*)?)$`,
);
const NODE_TEST = new RegExp(String.raw`^(${ENV}node\s+--test)((?:\s+.*)?)$`);

/** Options whose value is the next token; the value is never a spec positional. */
const VALUE_OPTS = new Set([
  '--config',
  '-c',
  '--root',
  '--dir',
  '--project',
  '--reporter',
  '--pool',
  '--environment',
  '--exclude',
  '--include',
  '--testNamePattern',
  '-t',
  '--maxWorkers',
  '--minWorkers',
  '--shard',
  '--workspace',
  '-p',
  '-k',
  '-m',
  '--tb',
  '--junitxml',
]);

const quote = (s: string): string => (/^[\w./@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const tokens = (s: string): string[] => s.trim().split(/\s+/).filter(Boolean);
const isPathArg = (t: string): boolean =>
  !t.startsWith('-') && (t.includes('/') || t.endsWith('.py') || t === '.' || /^tests?$/.test(t));

/** Runner options with spec positionals and narrowing leftovers removed. */
function cleanOpts(tail: string): string[] {
  const out: string[] = [];
  const toks = tokens(tail);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] ?? '';
    if (t === 'related' || t === '--findRelatedTests' || t === 'run' || t === '--run') continue;
    if (VALUE_OPTS.has(t)) {
      out.push(t, toks[i + 1] ?? '');
      i++;
      continue;
    }
    if (isPathArg(t)) continue;
    out.push(t);
  }
  return out.filter(Boolean);
}

/**
 * `command` rewritten to run exactly `selection.tests` (explicit spec list), or undefined
 * when the command is not a recognized single test run. Already-narrowed commands
 * (`vitest related …`, `jest --findRelatedTests …`) are de-narrowed first, so the
 * explicit list replaces the runner's own graph walk.
 */
export function affectedCommand(
  command: string,
  selection: AffectedSelection,
): string | undefined {
  if (selection.fallback || !selection.tests.length) return undefined;
  const cmd = command.trim();
  if (SHELL_OPS.test(cmd) || /\s--watch\b/.test(cmd)) return undefined;
  const js = selection.tests.filter((t) => !t.endsWith('.py'));
  const py = selection.tests.filter((t) => t.endsWith('.py'));
  let m = VITEST.exec(cmd);
  if (m) {
    if (!js.length) return undefined;
    const opts = cleanOpts(m[2] ?? '').filter((t) => t !== '--passWithNoTests');
    return [`${m[1] ?? ''} run --passWithNoTests`, ...opts, ...js.map(quote)].join(' ');
  }
  m = JEST.exec(cmd);
  if (m) {
    if (!js.length) return undefined;
    const opts = cleanOpts(m[2] ?? '').filter((t) => t !== '--passWithNoTests');
    return [m[1] ?? '', ...opts, '--passWithNoTests', ...js.map(quote)].join(' ');
  }
  m = PYTEST.exec(cmd);
  if (m) {
    if (!py.length) return undefined;
    return [m[1] ?? '', ...cleanOpts(m[2] ?? ''), ...py.map(quote)].join(' ');
  }
  m = NODE_TEST.exec(cmd);
  if (m) {
    if (!js.length) return undefined;
    return [m[1] ?? '', ...cleanOpts(m[2] ?? ''), ...js.map(quote)].join(' ');
  }
  return undefined;
}

/**
 * Whether `cwd` plausibly roots the changed files: at least one changed source or spec
 * file exists under it. (A stray README would validate almost any directory.)
 */
export function cwdRootsChanges(cwd: string, files: readonly string[]): boolean {
  const root = resolve(cwd);
  return files.some(
    (f) => (JS_EXT.test(f) || f.endsWith('.py')) && existsSync(toAbs(root, f)),
  );
}
