import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { statFingerprint, FingerprintCache, treeSignature } from '../guard/file-replay.js';
import { isSecretPath } from '../security/paths.js';
import { compareCodeUnits } from '../providers/cache-pinning.js';
import { distance, walk } from './did-you-mean.js';
import { extractSymbols, type Symbol } from './outline.js';
import { SKIP_DIRS } from './search.js';
import {
  buildModel,
  candidateNames,
  enclosingDef,
  indexText,
  resolveCall,
  scanCalls,
  signatureTypeBlocks,
  spanOf,
  type GoModule,
  type IndexedFile,
  type RepoModel,
} from './symbol-resolve.js';
import {
  MAX_CALL_SITES,
  MAX_REFS,
  MAX_UNRESOLVED,
  REF_CHARS,
  type CallSite,
  type SourceBlock,
  type SymbolQuery,
  type SymbolRef,
  type SymbolResult,
  type UnresolvedCall,
} from './symbol-types.js';

/**
 * read_symbol without a language service: definitions come from the outline rules (TS/JS,
 * Python, Go, Rust), bodies from brace or indent matching, and the call graph from
 * scope- and import-aware resolution (symbol-resolve.ts) over masked source. Calls that
 * cannot be proven are labeled unresolved at depth 2, never guessed.
 */

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/;
const MAX_FILES = 3_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_BODY_LINES = 400;
const MAX_SUGGESTIONS = 5;
const SITE_CONTEXT = 2;

const skipped = (rel: string): boolean => rel.split('/').some((seg) => SKIP_DIRS.has(seg));

const TSCONFIG_RE = /(?:^|\/)tsconfig[^/]*\.json$/;
const GO_MOD_RE = /(?:^|\/)go\.mod$/;

function codeFiles(all: readonly string[]): string[] {
  return all.filter((f) => CODE_FILE.test(f) && !skipped(f) && !isSecretPath(f));
}

/**
 * One signature for everything a read_symbol answer can depend on: every code
 * file's fingerprint, every tsconfig (the language service's program shape),
 * every go.mod (package mapping), and the installed typescript version.
 * Costs a walk + one stat per file — measured ~40ms on this repo vs ~370ms
 * to re-index it.
 */
export async function symbolTreeSignature(root: string): Promise<string> {
  const all = await walk(root);
  const files = [...codeFiles(all), ...all.filter((f) => TSCONFIG_RE.test(f) || GO_MOD_RE.test(f))];
  const signature = await treeSignature(root, files);
  const ts = await statFingerprint(join(root, 'node_modules/typescript/package.json'));
  return `${signature}:${ts?.fingerprint ?? 'no-typescript'}`;
}

/**
 * Per-file index cache: an unchanged file's lines + symbols are reused across
 * lookups, so re-indexing after a one-file edit re-reads one file, not the
 * repo. Bounded by entries and by total indexed chars.
 */
const indexCache = new FingerprintCache<IndexedFile>(MAX_FILES, 4_000_000, (f) =>
  f.lines.reduce((sum, l) => sum + l.length + 1, 0),
);
let extractExecutions = 0;

export const _internal = {
  /** Files actually read + symbol-extracted (index-cache reuses excluded). */
  extractExecutions: (): number => extractExecutions,
  indexStats: () => indexCache.stats(),
  resetIndexCache: (): void => {
    indexCache.clear();
    extractExecutions = 0;
  },
};

async function indexRepo(root: string): Promise<{ files: IndexedFile[]; goModules: GoModule[] }> {
  const all = await walk(root);
  const files = codeFiles(all).slice(0, MAX_FILES);
  const read = await Promise.all(
    files.map(async (file) => {
      const abs = join(root, file);
      const stat = await statFingerprint(abs);
      if (!stat || stat.size > MAX_FILE_BYTES) return undefined;
      const hit = indexCache.get(abs, stat.fingerprint);
      if (hit) return hit;
      const text = await readFile(abs, 'utf8').catch(() => undefined);
      if (text === undefined) return undefined;
      extractExecutions++;
      const indexed = indexText(file, text, extractSymbols(text));
      indexCache.set(abs, stat.fingerprint, indexed);
      return indexed;
    }),
  );
  const goModules: GoModule[] = [];
  for (const file of all.filter((f) => GO_MOD_RE.test(f))) {
    const text = await readFile(join(root, file), 'utf8').catch(() => '');
    const m = /^module\s+(\S+)/m.exec(text);
    if (m) {
      goModules.push({
        dir: file === 'go.mod' ? '' : file.slice(0, -'/go.mod'.length),
        module: m[1] ?? '',
      });
    }
  }
  return { files: read.filter((f): f is IndexedFile => f !== undefined), goModules };
}

const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

function indentEnd(lines: readonly string[], start: number): number {
  const base = indentOf(lines[start] ?? '');
  let end = start;
  for (let i = start + 1; i < lines.length && i - start < MAX_BODY_LINES; i++) {
    const l = lines[i] ?? '';
    if (!l.trim()) continue;
    if (indentOf(l) <= base) break;
    end = i;
  }
  return end;
}

function braceEnd(lines: readonly string[], start: number): number {
  let depth = 0;
  let opened = false;
  const last = Math.min(lines.length, start + MAX_BODY_LINES) - 1;
  for (let i = start; i <= last; i++) {
    const l = lines[i] ?? '';
    for (const ch of l) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') depth--;
    }
    if (opened && depth <= 0) return i;
    if (!opened && l.trimEnd().endsWith(';')) return i;
  }
  return last;
}

function blockAt(f: IndexedFile, line: number): SourceBlock {
  const start = line - 1;
  const end = f.lang === 'python' ? indentEnd(f.lines, start) : braceEnd(f.masked, start);
  return { file: f.file, start: line, end: end + 1, lines: f.lines.slice(start, end + 1) };
}

const refOf = (f: IndexedFile, line: number): SymbolRef => ({
  file: f.file,
  line,
  text: (f.lines[line - 1] ?? '').trim().slice(0, REF_CHARS),
});

function inPath(file: string, path: string | undefined): boolean {
  if (!path) return true;
  const p = path.replace(/^\.\//, '').replace(/\/$/, '');
  return file === p || file.startsWith(`${p}/`);
}

function definitions(files: readonly IndexedFile[], name: string, kinds?: Set<string>) {
  return files.flatMap((f) =>
    f.symbols
      .filter((s) => s.name === name && (!kinds || kinds.has(s.kind)))
      .map((s) => ({ f, s })),
  );
}

const sameDef = (a: { f: IndexedFile; s: Symbol }, b: { f: IndexedFile; s: Symbol }): boolean =>
  a.f.file === b.f.file && a.s.line === b.s.line;

interface Neighborhood {
  callees: { ref: SymbolRef; block: SourceBlock }[];
  callers: SymbolRef[];
  sites: CallSite[];
  siteTotal: number;
  unresolved: UnresolvedCall[];
  unresolvedTotal: number;
}

/** Proven callees, callers and call sites of a definition, plus labeled unknowns. */
function neighborhood(
  model: RepoModel,
  target: { f: IndexedFile; s: Symbol },
  defBlock: SourceBlock,
): Neighborhood {
  const callees: { ref: SymbolRef; block: SourceBlock }[] = [];
  const calleeSeen = new Set<string>();
  const unresolved: UnresolvedCall[] = [];
  const unresSeen = new Set<string>();
  const addUnresolved = (u: UnresolvedCall): void => {
    const key = u.site ? `site:${u.file}:${String(u.line)}` : `callee:${u.name}:${u.reason}`;
    if (unresSeen.has(key)) return;
    unresSeen.add(key);
    unresolved.push(u);
  };

  for (const hit of scanCalls(target.f, defBlock.start, defBlock.end)) {
    const res = resolveCall(model, target.f, hit);
    if (res.kind === 'def') {
      if (sameDef(res, target)) continue; // recursion is not a callee of itself
      const key = `${res.f.file}:${String(res.s.line)}`;
      if (!calleeSeen.has(key)) {
        calleeSeen.add(key);
        callees.push({ ref: refOf(res.f, res.s.line), block: blockAt(res.f, res.s.line) });
      }
    } else if (res.kind === 'unresolved') {
      addUnresolved({
        name: hit.name,
        reason: res.reason,
        file: target.f.file,
        line: hit.line,
        site: false,
      });
    } else if (res.kind === 'shadowed' && res.namesake) {
      addUnresolved({
        name: hit.name,
        reason: res.reason,
        file: target.f.file,
        line: hit.line,
        site: false,
      });
    }
  }

  const sites: CallSite[] = [];
  const callerRefs = new Map<string, SymbolRef>();
  const targetSpan = spanOf(target.s);
  for (const f of model.files) {
    const names = new Set(candidateNames(model, f, target));
    for (const hit of scanCalls(f, 1, f.lines.length)) {
      if (!names.has(hit.name)) continue;
      if (f.file === target.f.file && hit.line >= targetSpan.start && hit.line <= targetSpan.end) {
        continue;
      }
      const res = resolveCall(model, f, hit);
      if (res.kind === 'def' && sameDef(res, target)) {
        const from = Math.max(1, hit.line - SITE_CONTEXT);
        const to = Math.min(f.lines.length, hit.line + SITE_CONTEXT);
        sites.push({
          line: hit.line,
          context: { file: f.file, start: from, end: to, lines: f.lines.slice(from - 1, to) },
        });
        const enclosing = enclosingDef(f, hit.line);
        const ref = refOf(f, enclosing?.line ?? hit.line);
        callerRefs.set(`${ref.file}:${String(ref.line)}`, ref);
      } else if (res.kind === 'unresolved') {
        addUnresolved({
          name: hit.name,
          reason: `call site candidate: ${res.reason}`,
          file: f.file,
          line: hit.line,
          site: true,
        });
      } else if (res.kind === 'shadowed') {
        addUnresolved({
          name: hit.name,
          reason: `call site candidate: ${res.reason}`,
          file: f.file,
          line: hit.line,
          site: true,
        });
      }
    }
  }
  sites.sort((a, b) => compareCodeUnits(a.context.file, b.context.file) || a.line - b.line);
  unresolved.sort(
    (a, b) =>
      Number(a.site) - Number(b.site) || compareCodeUnits(a.file, b.file) || a.line - b.line,
  );
  return {
    callees,
    callers: [...callerRefs.values()],
    sites: sites.slice(0, MAX_CALL_SITES),
    siteTotal: sites.length,
    unresolved: unresolved.slice(0, MAX_UNRESOLVED),
    unresolvedTotal: unresolved.length,
  };
}

/** Up to five symbol names in the repo close to `name`. */
function suggestions(files: readonly IndexedFile[], name: string): string[] {
  const want = name.toLowerCase();
  const limit = Math.max(2, Math.floor(name.length / 3));
  const names = new Set(files.flatMap((f) => f.symbols.map((s) => s.name)));
  return [...names]
    .map((n) => {
      const have = n.toLowerCase();
      const near = have.includes(want) ? 1 : distance(want, have);
      return { n, d: near };
    })
    .filter(({ d }) => d <= limit)
    .sort((a, b) => a.d - b.d || compareCodeUnits(a.n, b.n))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ n }) => n);
}

function findSymbol(
  files: IndexedFile[],
  goModules: GoModule[],
  q: SymbolQuery,
  modelRef: { model?: RepoModel },
): SymbolResult {
  const found = definitions(files, q.symbol).filter(({ f }) => inPath(f.file, q.path));
  if (!found.length) return { kind: 'missing', suggestions: suggestions(files, q.symbol) };
  const first = found[0];
  if (found.length > 1 || !first) {
    return { kind: 'ambiguous', candidates: found.map(({ f, s }) => refOf(f, s.line)) };
  }
  modelRef.model ??= buildModel(files, goModules);
  const model = modelRef.model;
  const def = blockAt(first.f, first.s.line);
  const types = signatureTypeBlocks(model, first.f, first.s, (f, s) => blockAt(f, s.line));
  const hood = q.depth
    ? neighborhood(model, first, def)
    : { callees: [], callers: [], sites: [], siteTotal: 0, unresolved: [], unresolvedTotal: 0 };
  return {
    kind: 'found',
    engine: 'heuristic',
    def,
    types,
    callers: hood.callers.slice(0, MAX_REFS),
    callees: hood.callees.slice(0, MAX_REFS).map((c) => c.ref),
    callerTotal: hood.callers.length,
    calleeTotal: hood.callees.length,
    calleeBodies: q.depth === 2 ? hood.callees.slice(0, MAX_REFS).map((c) => c.block) : [],
    callSites: q.depth === 2 ? hood.sites : [],
    callSiteTotal: q.depth === 2 ? hood.siteTotal : 0,
    unresolved: q.depth === 2 ? hood.unresolved : [],
    unresolvedTotal: q.depth === 2 ? hood.unresolvedTotal : 0,
  };
}

export async function readSymbolHeuristic(root: string, q: SymbolQuery): Promise<SymbolResult> {
  const { files, goModules } = await indexRepo(root);
  return findSymbol(files, goModules, q, {});
}

/** Several lookups over one repo index and resolution model, in query order. */
export async function readSymbolsHeuristic(
  root: string,
  qs: readonly SymbolQuery[],
): Promise<SymbolResult[]> {
  const { files, goModules } = await indexRepo(root);
  const modelRef: { model?: RepoModel } = {};
  return qs.map((q) => findSymbol(files, goModules, q, modelRef));
}

export interface HeuristicDef {
  file: string;
  line: number;
  kind: string;
  text: string;
}

/**
 * Definitions of `name` by the same outline rules read_symbol uses, so rename_symbol's
 * heuristic path finds exactly the definitions read_symbol would report.
 */
export async function findHeuristicDefs(
  root: string,
  name: string,
  path?: string,
): Promise<{ defs: HeuristicDef[]; suggestions: string[] }> {
  const { files } = await indexRepo(root);
  const defs = definitions(files, name)
    .filter(({ f }) => inPath(f.file, path))
    .map(({ f, s }) => ({ file: f.file, line: s.line, kind: s.kind, text: refOf(f, s.line).text }));
  return { defs, suggestions: defs.length ? [] : suggestions(files, name) };
}
