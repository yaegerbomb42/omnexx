import type { Symbol } from './outline.js';
import { langOf, maskLines, type MaskLang } from './symbol-mask.js';
import { MAX_TYPES, type SourceBlock } from './symbol-types.js';

/**
 * Call-graph resolution for the heuristic engine: given a call in a file, prove which
 * repo definition it targets (scope + import linkage per language), prove it is external,
 * or say why it cannot be proven. Nothing is guessed from name matches alone.
 */

export interface IndexedFile {
  file: string;
  lines: string[];
  /** Same-length lines with string/comment contents blanked. */
  masked: string[];
  symbols: Symbol[];
  lang: MaskLang;
}

export function indexText(file: string, text: string, symbols: Symbol[]): IndexedFile {
  const lines = text.split('\n');
  const lang = langOf(file);
  return { file, lines, masked: maskLines(lines, lang), symbols, lang };
}

export interface GoModule {
  /** Directory holding go.mod, relative to root ('' for root). */
  dir: string;
  module: string;
}

export type Resolution =
  | { kind: 'def'; f: IndexedFile; s: Symbol }
  | { kind: 'external' }
  | { kind: 'shadowed'; namesake: boolean; reason: string }
  | { kind: 'unresolved'; reason: string };

const external: Resolution = { kind: 'external' };
const unresolved = (reason: string): Resolution => ({ kind: 'unresolved', reason });

export const spanOf = (s: Symbol): { start: number; end: number } => ({
  start: s.line,
  end: s.endLine ?? s.line,
});

const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

/** Innermost symbol whose span contains `line` (optionally restricted to kinds). */
export function enclosingSymbol(
  f: IndexedFile,
  line: number,
  kinds?: ReadonlySet<string>,
): Symbol | undefined {
  let best: Symbol | undefined;
  for (const s of f.symbols) {
    if (kinds && !kinds.has(s.kind)) continue;
    const { start, end } = spanOf(s);
    if (line < start || line > end) continue;
    if (!best) {
      best = s;
      continue;
    }
    const b = spanOf(best);
    if (start > b.start || (start === b.start && end < b.end)) best = s;
  }
  return best;
}

const DEF_KINDS = new Set(['def', 'func', 'function', 'method']);

/** Innermost function-like symbol containing `line`. */
export const enclosingDef = (f: IndexedFile, line: number): Symbol | undefined =>
  enclosingSymbol(f, line, DEF_KINDS);

/** Symbols strictly containing `s`'s span, outermost last. */
function ancestorsOf(f: IndexedFile, s: Symbol): Symbol[] {
  const { start, end } = spanOf(s);
  return f.symbols
    .filter((o) => o !== s && o.line <= start && spanOf(o).end >= end)
    .sort((a, b) => b.line - a.line || spanOf(a).end - spanOf(b).end);
}

/** Split on commas at bracket depth 0. */
export function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** Index of the bracket matching the one at `open`, or -1. */
export function matchBracket(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const close = pairs[text[open] ?? ''];
  if (!close) return -1;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Lines of a definition's signature (masked), from its first line until the body opens. */
export function signatureLines(f: IndexedFile, s: Symbol): string[] {
  const out: string[] = [];
  let depth = 0;
  for (let i = s.line - 1; i < f.masked.length && out.length < 12; i++) {
    const line = f.masked[i] ?? '';
    out.push(line);
    for (const ch of line) {
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
    }
    if (f.lang === 'python') {
      if (depth <= 0 && /:\s*$/.test(line)) break;
    } else if (f.lang === 'go') {
      if (depth <= 0 && line.includes('{')) break;
    } else if (line.includes('{') || /:\s*$/.test(line)) {
      break;
    }
  }
  return out;
}

export type Receiver =
  | { kind: 'none' }
  | { kind: 'chain'; parts: string[] }
  | { kind: 'super' }
  | { kind: 'call'; chain: string[]; name: string }
  | { kind: 'other' };

export interface CallHit {
  line: number;
  /** Final identifier before `(`. */
  name: string;
  receiver: Receiver;
}

const CALL_RE = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;

/** Classify what stands before a call match: `a.b.name(`, `make().name(`, `super().name(`. */
function receiverOf(line: string, matchStart: number, chain: string[]): Receiver {
  if (chain.length > 1) {
    if (chain[0] === 'super' && chain.length === 2) return { kind: 'super' };
    return { kind: 'chain', parts: chain.slice(0, -1) };
  }
  const prefix = line.slice(0, matchStart).trimEnd();
  if (!prefix.endsWith('.')) return { kind: 'none' };
  const before = prefix.slice(0, -1).trimEnd();
  if (before.endsWith(')')) {
    // Find the matching '(' backwards on this line.
    let depth = 0;
    for (let i = before.length - 1; i >= 0; i--) {
      if (before[i] === ')') depth++;
      else if (before[i] === '(') {
        depth--;
        if (depth === 0) {
          const head = before.slice(0, i).trimEnd();
          const m = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)$/.exec(head);
          if (!m) return { kind: 'other' };
          const parts = (m[1] ?? '').split('.').map((p) => p.trim());
          const callee = parts.at(-1) ?? '';
          if (callee === 'super' && parts.length === 1) return { kind: 'super' };
          return { kind: 'call', chain: parts.slice(0, -1), name: callee };
        }
      }
    }
    return { kind: 'other' };
  }
  return { kind: 'other' };
}

/**
 * Calls in masked lines `fromLine..toLine` (1-based, inclusive). Declaration sites
 * (`def name(`, `func Name(`) are not calls and are skipped.
 */
export function scanCalls(f: IndexedFile, fromLine: number, toLine: number): CallHit[] {
  const declAt = new Set(f.symbols.map((s) => `${String(s.line)}:${s.name}`));
  const skippedDecl = new Set<string>();
  const out: CallHit[] = [];
  for (let n = fromLine; n <= toLine && n <= f.masked.length; n++) {
    const line = f.masked[n - 1] ?? '';
    for (const m of line.matchAll(CALL_RE)) {
      const chain = (m[1] ?? '').split('.').map((p) => p.trim());
      const name = chain.at(-1) ?? '';
      if (!name) continue;
      const declKey = `${String(n)}:${name}`;
      if (declAt.has(declKey) && !skippedDecl.has(declKey)) {
        skippedDecl.add(declKey);
        continue;
      }
      out.push({ line: n, name, receiver: receiverOf(line, m.index, chain) });
    }
  }
  return out;
}

/** Repo-wide definition lookup by name (any kind), for namesake checks. */
export function anyDefNamed(model: RepoModel, name: string): boolean {
  return model.files.some((f) => f.symbols.some((s) => s.name === name));
}

export interface RepoModel {
  files: IndexedFile[];
  byFile: Map<string, IndexedFile>;
  goModules: GoModule[];
  py: Map<string, PyFileInfo>;
  go: Map<string, GoFileInfo>;
  goDirs: Map<string, GoFileInfo[]>;
  ts: Map<string, TsFileInfo>;
  goFuncsCache: Map<string, Map<string, { f: IndexedFile; s: Symbol }>>;
  goTypesCache: Map<string, Map<string, { f: IndexedFile; t: GoTypeInfo }>>;
  goMethodsCache: Map<string, Map<string, Map<string, { f: IndexedFile; s: Symbol }>>>;
  goLocalsCache: Map<string, GoScope>;
  tsLocalsCache: Map<string, TsScope>;
}

export function buildModel(files: IndexedFile[], goModules: GoModule[]): RepoModel {
  const model: RepoModel = {
    files,
    byFile: new Map(files.map((f) => [f.file, f])),
    goModules,
    py: new Map(),
    go: new Map(),
    goDirs: new Map(),
    ts: new Map(),
    goFuncsCache: new Map(),
    goTypesCache: new Map(),
    goMethodsCache: new Map(),
    goLocalsCache: new Map(),
    tsLocalsCache: new Map(),
  };
  for (const f of files) {
    if (f.lang === 'python') model.py.set(f.file, buildPyFile(f));
    else if (f.lang === 'go') {
      const info = buildGoFile(f);
      model.go.set(f.file, info);
      const list = model.goDirs.get(info.dir) ?? [];
      list.push(info);
      model.goDirs.set(info.dir, list);
    } else if (f.lang === 'ts') model.ts.set(f.file, buildTsFile(f));
  }
  return model;
}

/** Resolve one call. `f` is the file the call is in. */
export function resolveCall(model: RepoModel, f: IndexedFile, hit: CallHit): Resolution {
  if (f.lang === 'python') return resolvePyCall(model, f, hit);
  if (f.lang === 'go') return resolveGoCall(model, f, hit);
  if (f.lang === 'ts') return resolveTsCall(model, f, hit);
  return resolveRustCall(model, f, hit);
}

/** Bare names in `f` that could bind `target` (its name plus import aliases of it). */
export function candidateNames(
  model: RepoModel,
  f: IndexedFile,
  target: { f: IndexedFile; s: Symbol },
): string[] {
  const names = new Set([target.s.name]);
  if (f.lang === 'python') {
    for (const b of pyInfo(model, f).bindings) {
      if (b.binding.kind !== 'import-name') continue;
      const hit = pyLookupName(model, f, b.name, 0);
      if (hit.kind === 'def' && hit.f === target.f && hit.s === target.s) names.add(b.name);
    }
  } else if (f.lang === 'ts') {
    for (const local of tsInfo(model, f).imports.keys()) {
      const hit = tsLookupName(model, f, local, 0);
      if (hit.kind === 'def' && hit.f === target.f && hit.s === target.s) names.add(local);
    }
  }
  return [...names];
}

/** Signature type blocks for a definition, resolved with linkage preference. */
export function signatureTypeBlocks(
  model: RepoModel,
  f: IndexedFile,
  s: Symbol,
  blockOf: (f: IndexedFile, s: Symbol) => SourceBlock,
): SourceBlock[] {
  if (f.lang === 'python') return pySignatureTypes(model, f, s, blockOf);
  if (f.lang === 'go') return goSignatureTypes(model, f, s, blockOf);
  if (f.lang === 'ts') return tsSignatureTypes(model, f, s, blockOf);
  return rustSignatureTypes(model, f, s, blockOf);
}

export { ancestorsOf, external, indentOf, unresolved };

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

type PyBinding =
  | { kind: 'def'; s: Symbol }
  | { kind: 'import-name'; module: string; level: number; orig: string }
  | { kind: 'import-module'; module: string; level: number }
  | { kind: 'assign'; rhs: string }
  | { kind: 'other' };

interface PyNameBinding {
  line: number;
  name: string;
  binding: PyBinding;
}

interface PyClassInfo {
  s: Symbol;
  name: string;
  bases: string[];
  methods: Map<string, Symbol>;
  /** `self.attr = ClassName(...)` / `attr: ClassName` instance attribute types. */
  attrTypes: Map<string, string>;
}

interface PyFileInfo {
  f: IndexedFile;
  bindings: PyNameBinding[];
  starImports: { module: string; level: number; line: number }[];
  classes: PyClassInfo[];
  classBySymbol: Map<Symbol, PyClassInfo>;
  localsCache: Map<number, PyScope>;
}

type PyLocal =
  | { kind: 'param'; annotation?: string }
  | { kind: 'assign'; rhs: string; line: number }
  | { kind: 'def'; s: Symbol }
  | { kind: 'import-name'; module: string; level: number; orig: string }
  | { kind: 'import-module'; module: string; level: number }
  | { kind: 'other' };

const PY_BUILTINS = new Set([
  'print',
  'len',
  'range',
  'str',
  'int',
  'float',
  'bool',
  'list',
  'dict',
  'set',
  'tuple',
  'frozenset',
  'bytes',
  'bytearray',
  'type',
  'isinstance',
  'issubclass',
  'getattr',
  'setattr',
  'hasattr',
  'delattr',
  'super',
  'object',
  'repr',
  'id',
  'hash',
  'iter',
  'next',
  'enumerate',
  'zip',
  'map',
  'filter',
  'sorted',
  'reversed',
  'min',
  'max',
  'sum',
  'abs',
  'round',
  'open',
  'input',
  'vars',
  'dir',
  'callable',
  'format',
  'chr',
  'ord',
  'hex',
  'oct',
  'bin',
  'divmod',
  'pow',
  'all',
  'any',
  'breakpoint',
  'compile',
  'eval',
  'exec',
  'globals',
  'locals',
  'memoryview',
  'slice',
  'staticmethod',
  'classmethod',
  'property',
  'complex',
  'True',
  'False',
]);

const PY_TYPE_BUILTINS = new Set([
  'int',
  'str',
  'float',
  'bool',
  'bytes',
  'bytearray',
  'list',
  'dict',
  'set',
  'tuple',
  'frozenset',
  'object',
  'None',
  'True',
  'False',
  'Any',
  'Optional',
  'Union',
  'Callable',
  'Iterable',
  'Iterator',
  'Sequence',
  'MutableSequence',
  'Mapping',
  'MutableMapping',
  'Awaitable',
  'Coroutine',
  'Self',
  'ClassVar',
  'Final',
  'Literal',
  'Annotated',
  'Type',
  'type',
  'complex',
  'memoryview',
  'range',
  'slice',
  'NotRequired',
  'Required',
  'TypedDict',
  'NamedTuple',
  'Protocol',
  'Generic',
  'TypeVar',
  'ParamSpec',
  'Concatenate',
  'Never',
  'NoReturn',
  'assert_never',
  'override',
  'dataclass',
]);

/** Join masked lines from `start` while brackets are unbalanced (import statements). */
function joinedStatement(f: IndexedFile, start: number): { text: string; end: number } {
  let depth = 0;
  let text = '';
  for (let i = start; i < f.masked.length && i < start + 20; i++) {
    const line = f.masked[i] ?? '';
    text += (text ? '\n' : '') + line;
    for (const ch of line) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth--;
    }
    if (depth <= 0 && !line.trimEnd().endsWith('\\')) return { text, end: i };
  }
  return { text, end: start };
}

function parsePyImports(
  f: IndexedFile,
  indent: number | undefined,
  from: number,
  to: number,
): {
  bindings: PyNameBinding[];
  stars: { module: string; level: number; line: number }[];
} {
  const bindings: PyNameBinding[] = [];
  const stars: { module: string; level: number; line: number }[] = [];
  for (let i = from; i <= to && i < f.masked.length; i++) {
    const line = f.masked[i] ?? '';
    if (indent !== undefined && indentOf(line) !== indent) continue;
    if (!/^\s*(?:import|from)\s/.test(line)) continue;
    const { text, end } = joinedStatement(f, i);
    const flat = text.replace(/\s+/g, ' ').trim();
    const fromMatch = /^from\s+(\.*)([\w.]*)\s+import\s+(.+)$/.exec(flat);
    if (fromMatch) {
      const level = (fromMatch[1] ?? '').length;
      const module = fromMatch[2] ?? '';
      const namesText = (fromMatch[3] ?? '').replace(/[()]/g, ' ');
      if (namesText.trim() === '*') {
        stars.push({ module, level, line: i + 1 });
      } else {
        for (const part of splitTopLevel(namesText)) {
          const m = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
          if (!m) continue;
          bindings.push({
            line: i + 1,
            name: m[2] ?? m[1] ?? '',
            binding: { kind: 'import-name', module, level, orig: m[1] ?? '' },
          });
        }
      }
      i = end;
      continue;
    }
    const importMatch = /^import\s+(.+)$/.exec(flat);
    if (importMatch) {
      for (const part of splitTopLevel(importMatch[1] ?? '')) {
        const m = /^\s*([\w.]+)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
        if (!m) continue;
        const full = m[1] ?? '';
        bindings.push({
          line: i + 1,
          name: m[2] ?? full.split('.')[0] ?? '',
          binding: {
            kind: 'import-module',
            module: m[2] ? full : (full.split('.')[0] ?? ''),
            level: 0,
          },
        });
      }
      i = end;
    }
  }
  return { bindings, stars };
}

function buildPyFile(f: IndexedFile): PyFileInfo {
  const bindings: PyNameBinding[] = [];
  const imports = parsePyImports(f, 0, 0, f.masked.length - 1);
  bindings.push(...imports.bindings);
  for (const s of f.symbols) {
    if (indentOf(f.lines[s.line - 1] ?? '') !== 0) continue;
    if (s.kind === 'def' || s.kind === 'class') {
      bindings.push({ line: s.line, name: s.name, binding: { kind: 'def', s } });
    }
  }
  f.masked.forEach((line, i) => {
    if (indentOf(line) !== 0) return;
    const m = /^\(?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::[^=]*)?=(?!=)\s*(.*)$/.exec(
      line,
    );
    if (!m) return;
    for (const name of (m[1] ?? '').split(',').map((x) => x.trim())) {
      bindings.push({ line: i + 1, name, binding: { kind: 'assign', rhs: (m[2] ?? '').trim() } });
    }
  });
  bindings.sort((a, b) => a.line - b.line);

  const classes: PyClassInfo[] = [];
  const classBySymbol = new Map<Symbol, PyClassInfo>();
  for (const s of f.symbols) {
    if (s.kind !== 'class') continue;
    const info: PyClassInfo = {
      s,
      name: s.name,
      bases: [],
      methods: new Map(),
      attrTypes: new Map(),
    };
    const sig = signatureLines(f, s).join('\n');
    const open = sig.indexOf('(');
    if (open >= 0) {
      const close = matchBracket(sig, open);
      const inner = close > open ? sig.slice(open + 1, close) : '';
      info.bases = splitTopLevel(inner)
        .map((p) => p.trim())
        .filter((p) => p && !/^[A-Za-z_]\w*\s*=/.test(p));
    }
    classes.push(info);
    classBySymbol.set(s, info);
  }
  for (const s of f.symbols) {
    if (s.kind !== 'def') continue;
    const cls = enclosingSymbol(f, s.line, new Set(['class']));
    if (cls && cls.line < s.line) classBySymbol.get(cls)?.methods.set(s.name, s);
  }
  // Instance attribute types from __init__ assignments and class-level annotations.
  for (const info of classes) {
    const init = info.methods.get('__init__');
    if (init) {
      const { end } = spanOf(init);
      for (let n = init.line + 1; n <= end; n++) {
        const m = /^\s*self\.([A-Za-z_]\w*)\s*(?::\s*([^=]+))?=(?!=)\s*(.*)$/.exec(
          f.masked[n - 1] ?? '',
        );
        if (!m) continue;
        const fromCall = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/.exec((m[3] ?? '').trim());
        const typed = (m[2] ?? '').trim() || (fromCall?.[1] ?? '');
        if (typed) info.attrTypes.set(m[1] ?? '', typed);
      }
    }
    const { start, end } = spanOf(info.s);
    const classIndent = indentOf(f.lines[start - 1] ?? '');
    for (let n = start + 1; n <= end; n++) {
      const line = f.masked[n - 1] ?? '';
      if (indentOf(line) <= classIndent) continue;
      const m = /^\s*([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w.[\], |]*?)\s*(?:=|$)/.exec(line);
      if (m && !info.attrTypes.has(m[1] ?? '')) info.attrTypes.set(m[1] ?? '', (m[2] ?? '').trim());
    }
  }
  return {
    f,
    bindings,
    starImports: imports.stars,
    classes,
    classBySymbol,
    localsCache: new Map(),
  };
}

function pyInfo(model: RepoModel, f: IndexedFile): PyFileInfo {
  let info = model.py.get(f.file);
  if (!info) {
    info = buildPyFile(f);
    model.py.set(f.file, info);
  }
  return info;
}

function dirOf(file: string): string {
  const i = file.lastIndexOf('/');
  return i < 0 ? '' : file.slice(0, i);
}

function ascend(dir: string, levels: number): string | undefined {
  let d = dir;
  for (let i = 0; i < levels; i++) {
    const parent = dirOf(d);
    if (parent === d) return undefined;
    d = parent;
  }
  return d;
}

/** The repo file a Python module path resolves to from `fromFile`, if provable. */
function pyModuleFile(
  model: RepoModel,
  fromFile: string,
  module: string,
  level: number,
): IndexedFile | 'ambiguous' | undefined {
  const parts = module ? module.split('.') : [];
  let bases: string[];
  if (level > 0) {
    const base = ascend(dirOf(fromFile), level - 1);
    if (base === undefined) return undefined;
    bases = [base];
  } else {
    bases = [''];
    let d = dirOf(fromFile);
    while (d) {
      bases.push(d);
      d = dirOf(d);
    }
  }
  const found = new Set<string>();
  for (const base of bases) {
    const stem = [base, ...parts].filter(Boolean).join('/');
    for (const cand of [`${stem}.py`, stem ? `${stem}/__init__.py` : '__init__.py']) {
      if (model.byFile.has(cand)) found.add(cand);
    }
    if (!parts.length && base && model.byFile.has(`${base}/__init__.py`)) {
      found.add(`${base}/__init__.py`);
    }
  }
  if (found.size === 1) return model.byFile.get([...found][0] ?? '');
  if (found.size > 1) return 'ambiguous';
  return undefined;
}

type PyLookup =
  | { kind: 'def'; f: IndexedFile; s: Symbol }
  | { kind: 'module'; f: IndexedFile }
  | { kind: 'external' }
  | { kind: 'ambiguous' }
  | { kind: 'missing' }
  | { kind: 'other' };

/** What a module-level name in `f` provably binds to (last binding wins). */
function pyLookupName(model: RepoModel, f: IndexedFile, name: string, depth: number): PyLookup {
  if (depth > 4) return { kind: 'missing' };
  const info = pyInfo(model, f);
  const binding = info.bindings.filter((b) => b.name === name).at(-1);
  if (!binding) {
    const hits: PyLookup[] = [];
    for (const star of info.starImports) {
      const modFile = pyModuleFile(model, f.file, star.module, star.level);
      if (modFile && modFile !== 'ambiguous') {
        const hit = pyLookupName(model, modFile, name, depth + 1);
        if (hit.kind === 'def') hits.push(hit);
      }
    }
    if (hits.length === 1) return hits[0] ?? { kind: 'missing' };
    if (hits.length > 1) return { kind: 'ambiguous' };
    return { kind: 'missing' };
  }
  const b = binding.binding;
  if (b.kind === 'def') return { kind: 'def', f, s: b.s };
  if (b.kind === 'other') return { kind: 'other' };
  if (b.kind === 'assign') return pyLookupChain(model, f, b.rhs, depth + 1);
  const modFile = pyModuleFile(model, f.file, b.module, b.level);
  if (modFile === 'ambiguous') return { kind: 'ambiguous' };
  if (!modFile) {
    const top = b.module.split('.')[0] ?? '';
    const inRepo = model.files.some((x) => x.file === `${top}.py` || x.file.startsWith(`${top}/`));
    return inRepo || b.level > 0 ? { kind: 'missing' } : { kind: 'external' };
  }
  if (b.kind === 'import-module') return { kind: 'module', f: modFile };
  const hit = pyLookupName(model, modFile, b.orig, depth + 1);
  if (hit.kind !== 'missing') return hit;
  // `from pkg import sub` where sub is a submodule file.
  const dir = dirOf(modFile.file);
  const sub = [dir, `${b.orig}.py`].filter(Boolean).join('/');
  const subPkg = [dir, b.orig, '__init__.py'].filter(Boolean).join('/');
  const subFile = model.byFile.get(sub) ?? model.byFile.get(subPkg);
  return subFile ? { kind: 'module', f: subFile } : { kind: 'missing' };
}

/** Resolve a dotted name reference (`mod.sub.Name`) as a value, for re-export assignments. */
function pyLookupChain(model: RepoModel, f: IndexedFile, text: string, depth: number): PyLookup {
  const m = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.exec(text.trim());
  if (!m) return { kind: 'other' };
  const parts = (m[1] ?? '').split('.');
  let cur = pyLookupName(model, f, parts[0] ?? '', depth);
  for (const part of parts.slice(1)) {
    if (cur.kind !== 'module') return { kind: 'other' };
    const next = pyLookupName(model, cur.f, part, depth);
    if (next.kind === 'missing') {
      const dir = dirOf(cur.f.file);
      const sub = model.byFile.get([dir, `${part}.py`].filter(Boolean).join('/'));
      cur = sub ? { kind: 'module', f: sub } : { kind: 'missing' };
    } else {
      cur = next;
    }
  }
  return cur;
}

/** Resolve a class expression (`Base`, `mod.Base`) to its class info, if provable. */
function pyClassOf(
  model: RepoModel,
  f: IndexedFile,
  expr: string,
  depth: number,
): { f: IndexedFile; info: PyClassInfo } | undefined {
  const clean = expr.replace(/\[.*\]$/, '').trim();
  const hit = pyLookupChain(model, f, clean, depth);
  if (hit.kind !== 'def' || hit.s.kind !== 'class') return undefined;
  const info = pyInfo(model, hit.f).classBySymbol.get(hit.s);
  return info ? { f: hit.f, info } : undefined;
}

/** Method lookup on a class and its repo bases (left-to-right, cycle-safe). */
function pyMethod(
  model: RepoModel,
  f: IndexedFile,
  info: PyClassInfo,
  name: string,
  depth: number,
): { f: IndexedFile; s: Symbol } | undefined {
  if (depth > 4) return undefined;
  const own = info.methods.get(name);
  if (own) return { f, s: own };
  for (const base of info.bases) {
    const resolved = pyClassOf(model, f, base, depth + 1);
    if (!resolved) continue;
    const hit = pyMethod(model, resolved.f, resolved.info, name, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

interface PyScope {
  def?: Symbol;
  locals: Map<string, PyLocal>;
  globals: Set<string>;
  nonlocals: Set<string>;
  firstParam?: string;
}

/** Parse a Python signature's parameters: names, annotations, return annotation. */
function pySignature(
  f: IndexedFile,
  s: Symbol,
): {
  params: { name: string; annotation?: string }[];
  returns?: string;
} {
  const sigLines = signatureLines(f, s);
  const sig = sigLines.join('\n');
  // Masked and original text share positions; annotations come from the original so
  // quoted forward references ("Item") stay visible.
  const original = f.lines.slice(s.line - 1, s.line - 1 + sigLines.length).join('\n');
  const open = sig.indexOf('(');
  if (open < 0) return { params: [] };
  const close = matchBracket(sig, open);
  if (close < 0) return { params: [] };
  const inner = sig.slice(open + 1, close);
  const params: { name: string; annotation?: string }[] = [];
  let offset = open + 1;
  for (const part of splitTopLevel(inner)) {
    const m = /^\s*\*{0,2}\s*([A-Za-z_]\w*)/.exec(part);
    if (m) {
      const colon = part.indexOf(':', m[0].length);
      let annotation: string | undefined;
      if (colon >= 0) {
        let eq = part.indexOf('=', colon);
        if (eq < 0) eq = part.length;
        annotation = original.slice(offset + colon + 1, offset + eq).trim();
      }
      params.push({ name: m[1] ?? '', ...(annotation ? { annotation } : {}) });
    }
    offset += part.length + 1;
  }
  const tail = sig.slice(close + 1);
  const ret = /->\s*(.+?)\s*:\s*$/.exec(tail.trim());
  const returns = ret
    ? original
        .slice(close + 1 + tail.indexOf('->') + 2)
        .replace(/:\s*$/, '')
        .trim()
    : undefined;
  return { params, ...(returns ? { returns } : {}) };
}

function pyLocals(model: RepoModel, f: IndexedFile, s: Symbol): PyScope {
  const info = pyInfo(model, f);
  const cached = info.localsCache.get(s.line);
  if (cached) return cached;
  const { params } = pySignature(f, s);
  const locals = new Map<string, PyLocal>();
  const globals = new Set<string>();
  const nonlocals = new Set<string>();
  for (const p of params) {
    locals.set(p.name, { kind: 'param', ...(p.annotation ? { annotation: p.annotation } : {}) });
  }
  const { end } = spanOf(s);
  const nestedSpans = f.symbols
    .filter(
      (o) =>
        o !== s && o.line > s.line && o.line <= end && (o.kind === 'def' || o.kind === 'class'),
    )
    .map((o) => ({ s: o, ...spanOf(o) }));
  const inNested = (n: number): boolean => nestedSpans.some((sp) => n > sp.start && n <= sp.end);
  for (const sp of nestedSpans) {
    if (
      sp.start > s.line &&
      !nestedSpans.some((o) => o !== sp && sp.start > o.start && sp.start <= o.end)
    ) {
      locals.set(sp.s.name, { kind: 'def', s: sp.s });
    }
  }
  for (let n = s.line + 1; n <= end; n++) {
    if (inNested(n)) continue;
    const line = f.masked[n - 1] ?? '';
    const trimmed = line.trim();
    const globalMatch = /^global\s+(.+)$/.exec(trimmed);
    if (globalMatch) {
      for (const name of (globalMatch[1] ?? '').split(',').map((x) => x.trim())) globals.add(name);
      continue;
    }
    const nonlocalMatch = /^nonlocal\s+(.+)$/.exec(trimmed);
    if (nonlocalMatch) {
      for (const name of (nonlocalMatch[1] ?? '').split(',').map((x) => x.trim()))
        nonlocals.add(name);
      continue;
    }
    if (/^(?:import|from)\s/.test(trimmed)) {
      const parsed = parsePyImports(f, undefined, n - 1, n - 1);
      for (const b of parsed.bindings) {
        if (b.binding.kind === 'import-name' || b.binding.kind === 'import-module') {
          locals.set(b.name, b.binding);
        }
      }
      continue;
    }
    const assign = /^\(?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::[^=]*)?=(?!=)\s*(.*)$/.exec(
      line,
    );
    if (assign) {
      for (const name of (assign[1] ?? '').split(',').map((x) => x.trim())) {
        locals.set(name, { kind: 'assign', rhs: (assign[2] ?? '').trim(), line: n });
      }
    }
    const aug = /^\s*([A-Za-z_]\w*)\s*[+\-*/%&|^]=/.exec(line);
    if (aug) locals.set(aug[1] ?? '', { kind: 'other' });
    const forMatch = /\bfor\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+in\b/.exec(line);
    if (forMatch) {
      for (const name of (forMatch[1] ?? '').split(',').map((x) => x.trim())) {
        if (!locals.has(name)) locals.set(name, { kind: 'other' });
      }
    }
    const asMatch = /\bas\s+([A-Za-z_]\w*)/g;
    for (const m of line.matchAll(asMatch)) locals.set(m[1] ?? '', { kind: 'other' });
    const walrus = /\(([A-Za-z_]\w*)\s*:=/g;
    for (const m of line.matchAll(walrus)) locals.set(m[1] ?? '', { kind: 'other' });
  }
  const scope: PyScope = {
    def: s,
    locals,
    globals,
    nonlocals,
    ...(params[0] ? { firstParam: params[0].name } : {}),
  };
  info.localsCache.set(s.line, scope);
  return scope;
}

/** Def scopes enclosing a line, innermost first. */
function pyScopes(model: RepoModel, f: IndexedFile, line: number): PyScope[] {
  const chain: Symbol[] = [];
  let cur = enclosingDef(f, line);
  while (cur) {
    chain.push(cur);
    const parent = ancestorsOf(f, cur).find((a) => DEF_KINDS.has(a.kind));
    cur = parent && parent.line < cur.line ? parent : undefined;
  }
  return chain.map((s) => pyLocals(model, f, s));
}

function pyNamesake(model: RepoModel, name: string): boolean {
  return anyDefNamed(model, name);
}

/** Resolve a bare name in Python scope at `line`. */
function pyResolveBare(model: RepoModel, f: IndexedFile, line: number, name: string): Resolution {
  const scopes = pyScopes(model, f, line);
  for (const scope of scopes) {
    if (scope.globals.has(name)) break;
    const local = scope.locals.get(name);
    if (!local) {
      if (scope.nonlocals.has(name)) continue;
      continue;
    }
    if (local.kind === 'def') return { kind: 'def', f, s: local.s };
    if (local.kind === 'import-name' || local.kind === 'import-module') {
      const modFile = pyModuleFile(model, f.file, local.module, local.level);
      if (modFile === 'ambiguous') return unresolved(`import of '${name}' is ambiguous`);
      if (!modFile) {
        const top = local.module.split('.')[0] ?? '';
        const inRepo = model.files.some(
          (x) => x.file === `${top}.py` || x.file.startsWith(`${top}/`),
        );
        return inRepo || local.level > 0
          ? unresolved(`imported from '${local.module}'; module not found in repo`)
          : external;
      }
      if (local.kind === 'import-module')
        return unresolved(`'${name}' is a module, not a callable`);
      const hit = pyLookupName(model, modFile, local.orig, 0);
      if (hit.kind === 'def') return { kind: 'def', f: hit.f, s: hit.s };
      if (hit.kind === 'external') return external;
      if (hit.kind === 'ambiguous')
        return unresolved(`'${local.orig}' is ambiguous in '${local.module}'`);
      return unresolved(`imported from '${local.module}'; no definition there`);
    }
    // param / assign / other local binding
    return {
      kind: 'shadowed',
      namesake: pyNamesake(model, name),
      reason: `bound to a local in ${scope.def?.name ?? 'scope'}; target unknown`,
    };
  }
  // Module scope: function-body calls see the last binding; module-level calls the binding in effect.
  const info = pyInfo(model, f);
  const inFunction = scopes.length > 0;
  const binding = info.bindings
    .filter((b) => b.name === name && (inFunction || b.line < line))
    .at(-1);
  if (binding) {
    const hit = pyLookupName(model, f, name, 0);
    if (hit.kind === 'def') return { kind: 'def', f: hit.f, s: hit.s };
    if (hit.kind === 'external') return external;
    if (hit.kind === 'ambiguous') return unresolved(`'${name}' is ambiguous in this module`);
    if (hit.kind === 'module') return unresolved(`'${name}' is a module, not a callable`);
    return unresolved(`'${name}' is bound to a value, not a definition`);
  }
  const star = pyLookupName(model, f, name, 0);
  if (star.kind === 'def') return { kind: 'def', f: star.f, s: star.s };
  if (star.kind === 'ambiguous') return unresolved(`'${name}' arrives via multiple star imports`);
  if (PY_BUILTINS.has(name)) return external;
  return pyNamesake(model, name)
    ? unresolved(`no import links this call to a definition of '${name}'`)
    : unresolved(`no definition of '${name}' in repo`);
}

/** The class a Python receiver expression provably has, if any. */
function pyReceiverClass(
  model: RepoModel,
  f: IndexedFile,
  hit: CallHit,
  parts: string[],
): { f: IndexedFile; info: PyClassInfo } | undefined {
  const scopes = pyScopes(model, f, hit.line);
  const innermost = scopes[0];
  const recv = parts[0] ?? '';
  const enclosingClass = enclosingSymbol(f, hit.line, new Set(['class']));
  // self / cls: first parameter of a method.
  if (innermost?.firstParam === recv && enclosingClass) {
    const info = pyInfo(model, f).classBySymbol.get(enclosingClass);
    if (info) return walkAttrs(model, f, info, parts.slice(1));
  }
  // Local variable with a provable type.
  for (const scope of scopes) {
    const local = scope.locals.get(recv);
    if (!local) continue;
    if (local.kind === 'param' && local.annotation) {
      const cls = pyClassFromAnnotation(model, f, local.annotation);
      if (cls) return walkAttrs(model, cls.f, cls.info, parts.slice(1));
    }
    if (local.kind === 'assign' && local.line < hit.line) {
      const cls = pyClassFromRhs(model, f, local.rhs, hit.line);
      if (cls) return walkAttrs(model, cls.f, cls.info, parts.slice(1));
    }
    break;
  }
  // A class name used directly (classmethod / staticmethod access).
  const asClass = pyClassOf(model, f, recv, 0);
  if (asClass) return walkAttrs(model, asClass.f, asClass.info, parts.slice(1));
  return undefined;
}

function walkAttrs(
  model: RepoModel,
  f: IndexedFile,
  info: PyClassInfo,
  attrs: string[],
): { f: IndexedFile; info: PyClassInfo } | undefined {
  let cur = { f, info };
  for (const attr of attrs) {
    const typed = cur.info.attrTypes.get(attr);
    if (!typed) return undefined;
    const next = pyClassOf(model, cur.f, typed, 0);
    if (!next) return undefined;
    cur = next;
  }
  return cur;
}

/** Class named by a type annotation (`Worker`, `Worker | None`, `Optional[Worker]`). */
function pyClassFromAnnotation(
  model: RepoModel,
  f: IndexedFile,
  annotation: string,
): { f: IndexedFile; info: PyClassInfo } | undefined {
  const idents = [...annotation.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)]
    .map((m) => m[0])
    .filter((x) => !PY_TYPE_BUILTINS.has(x.split('.')[0] ?? ''));
  const classes = idents
    .map((x) => pyClassOf(model, f, x, 0))
    .filter((x): x is { f: IndexedFile; info: PyClassInfo } => x !== undefined);
  return classes.length === 1 ? classes[0] : undefined;
}

/** Class of a value built by an assignment RHS (`Worker()`, `mod.Worker()`, `make()`). */
function pyClassFromRhs(
  model: RepoModel,
  f: IndexedFile,
  rhs: string,
  line: number,
): { f: IndexedFile; info: PyClassInfo } | undefined {
  const call = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/.exec(rhs.trim());
  if (!call) return undefined;
  const chain = (call[1] ?? '').split('.');
  const asClass = pyClassOf(model, f, call[1] ?? '', 0);
  if (asClass) return asClass;
  // Factory function: use its return annotation.
  const hit: CallHit = { line, name: chain.at(-1) ?? '', receiver: { kind: 'none' } };
  const res =
    chain.length === 1
      ? pyResolveBare(model, f, line, hit.name)
      : pyResolveChain(model, f, hit, chain.slice(0, -1));
  if (res.kind === 'def') {
    const { returns } = pySignature(res.f, res.s);
    if (returns) return pyClassFromAnnotation(model, res.f, returns);
  }
  return undefined;
}

/** Resolve `parts.name(` where parts is a receiver chain. */
function pyResolveChain(
  model: RepoModel,
  f: IndexedFile,
  hit: CallHit,
  parts: string[],
): Resolution {
  // Module chain: longest prefix resolving to a module file.
  let cur = pyLookupName(model, f, parts[0] ?? '', 0);
  let i = 1;
  while (cur.kind === 'module' && i < parts.length) {
    const part = parts[i] ?? '';
    const next = pyLookupName(model, cur.f, part, 0);
    if (next.kind === 'missing') {
      const dir = dirOf(cur.f.file);
      const sub =
        model.byFile.get([dir, `${part}.py`].filter(Boolean).join('/')) ??
        model.byFile.get([dir, part, '__init__.py'].filter(Boolean).join('/'));
      cur = sub ? { kind: 'module', f: sub } : { kind: 'missing' };
    } else {
      cur = next;
    }
    i++;
  }
  if (cur.kind === 'module') {
    const hitDef = pyLookupName(model, cur.f, hit.name, 0);
    if (hitDef.kind === 'def') return { kind: 'def', f: hitDef.f, s: hitDef.s };
    if (hitDef.kind === 'external') return external;
    if (hitDef.kind === 'ambiguous')
      return unresolved(`'${hit.name}' is ambiguous in '${cur.f.file}'`);
    return unresolved(`no definition of '${hit.name}' in '${cur.f.file}'`);
  }
  if (cur.kind === 'external') return external;
  if (cur.kind === 'def' && cur.s.kind === 'class' && i === 1) {
    // ClassName.method( — fall through to receiver-class handling below.
  } else if (cur.kind === 'def') {
    return unresolved(`'${parts[0] ?? ''}' is not a module or class`);
  }
  // Receiver with a provable class.
  const cls = pyReceiverClass(model, f, hit, parts);
  if (cls) {
    const method = pyMethod(model, cls.f, cls.info, hit.name, 0);
    if (method) return { kind: 'def', f: method.f, s: method.s };
    return unresolved(`no method '${hit.name}' on ${cls.info.name} or its repo bases`);
  }
  return pyNamesake(model, hit.name) ? unresolved(`method call; receiver type unknown`) : external;
}

const PY_KEYWORDS = new Set([
  'if',
  'elif',
  'for',
  'while',
  'with',
  'assert',
  'return',
  'yield',
  'await',
  'lambda',
  'not',
  'and',
  'or',
  'in',
  'is',
  'del',
  'raise',
  'except',
  'finally',
  'class',
  'def',
  'import',
  'from',
  'global',
  'nonlocal',
  'pass',
  'break',
  'continue',
  'try',
  'else',
]);

function resolvePyCall(model: RepoModel, f: IndexedFile, hit: CallHit): Resolution {
  if (hit.receiver.kind === 'none' && PY_KEYWORDS.has(hit.name)) return external;
  const r = hit.receiver;
  if (r.kind === 'none') return pyResolveBare(model, f, hit.line, hit.name);
  if (r.kind === 'super') {
    const enclosingClass = enclosingSymbol(f, hit.line, new Set(['class']));
    const info = enclosingClass ? pyInfo(model, f).classBySymbol.get(enclosingClass) : undefined;
    if (!info) return unresolved('super() outside a class');
    for (const base of info.bases) {
      const resolved = pyClassOf(model, f, base, 0);
      if (!resolved) continue;
      const method = pyMethod(model, resolved.f, resolved.info, hit.name, 0);
      if (method) return { kind: 'def', f: method.f, s: method.s };
    }
    return unresolved(`no method '${hit.name}' on bases of ${info.name}`);
  }
  if (r.kind === 'call') {
    const cls =
      pyClassOf(model, f, [...r.chain, r.name].join('.'), 0) ??
      pyClassFromRhs(model, f, `${[...r.chain, r.name].join('.')}()`, hit.line);
    if (cls) {
      const method = pyMethod(model, cls.f, cls.info, hit.name, 0);
      if (method) return { kind: 'def', f: method.f, s: method.s };
      return unresolved(`no method '${hit.name}' on ${cls.info.name} or its repo bases`);
    }
    return pyNamesake(model, hit.name)
      ? unresolved('method call; receiver type unknown')
      : external;
  }
  if (r.kind === 'chain') return pyResolveChain(model, f, hit, r.parts);
  return pyNamesake(model, hit.name) ? unresolved('method call; receiver type unknown') : external;
}

function pySignatureTypes(
  model: RepoModel,
  f: IndexedFile,
  s: Symbol,
  blockOf: (f: IndexedFile, s: Symbol) => SourceBlock,
): SourceBlock[] {
  const { params, returns } = pySignature(f, s);
  const annotations = [...params.map((p) => p.annotation ?? ''), returns ?? ''];
  const idents: string[] = [];
  for (const ann of annotations) {
    for (const m of ann.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)) {
      const id = m[0];
      if (!PY_TYPE_BUILTINS.has(id.split('.')[0] ?? '')) idents.push(id);
    }
  }
  const out: SourceBlock[] = [];
  const seen = new Set<string>();
  for (const id of idents) {
    const hit = pyLookupChain(model, f, id, 0);
    let def: { f: IndexedFile; s: Symbol } | undefined;
    if (hit.kind === 'def' && (hit.s.kind === 'class' || hit.s.kind === 'def')) {
      def = { f: hit.f, s: hit.s };
    } else if (hit.kind === 'missing') {
      // Unlinked: include only a unique repo-wide class of that name.
      const name = id.split('.').at(-1) ?? '';
      const all = model.files.flatMap((x) =>
        x.symbols.filter((y) => y.name === name && y.kind === 'class').map((y) => ({ f: x, s: y })),
      );
      if (all.length === 1) def = all[0];
    }
    if (!def || def.s === s) continue;
    const key = `${def.f.file}:${String(def.s.line)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(blockOf(def.f, def.s));
    if (out.length >= MAX_TYPES) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

interface GoTypeInfo {
  name: string;
  line: number;
  s?: Symbol;
  /** Embedded type expressions of a struct (`Base`, `*pkg.Base`). */
  embedded: string[];
  /** Struct field name -> type expression. */
  fields: Map<string, string>;
  /** Method names declared by an interface type. */
  ifaceMethods: Set<string>;
  /** 1-based lines of interface method specs: declarations, never calls. */
  specLines: Set<number>;
  isInterface: boolean;
}

interface GoFileInfo {
  f: IndexedFile;
  pkg: string;
  dir: string;
  /** Import alias (or default package name slot) -> import path. */
  imports: Map<string, string>;
  dotImports: string[];
}

const GO_BUILTINS = new Set([
  'append',
  'cap',
  'clear',
  'close',
  'complex',
  'copy',
  'delete',
  'imag',
  'len',
  'make',
  'max',
  'min',
  'new',
  'panic',
  'print',
  'println',
  'real',
  'recover',
]);

const GO_TYPE_BUILTINS = new Set([
  'bool',
  'byte',
  'complex64',
  'complex128',
  'error',
  'float32',
  'float64',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'rune',
  'string',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'any',
  'comparable',
]);

function buildGoFile(f: IndexedFile): GoFileInfo {
  const imports = new Map<string, string>();
  const dotImports: string[] = [];
  const original = f.lines.join('\n');
  const pkgMatch = /^package\s+(\w+)/m.exec(original);
  const pkg = pkgMatch?.[1] ?? '';
  const importRe = /^\s*(?:(\w+|\.|_)\s+)?"([^"]+)"/gm;
  const importBlock = /import\s*\(([^)]*)\)/.exec(original);
  const collect = (text: string): void => {
    for (const m of text.matchAll(importRe)) {
      const alias = m[1];
      const path = m[2] ?? '';
      if (alias === '_') continue;
      if (alias === '.') dotImports.push(path);
      else imports.set(alias ?? path.split('/').at(-1) ?? '', path);
    }
  };
  if (importBlock) collect(importBlock[1] ?? '');
  for (const m of original.matchAll(/^import\s+(?:(\w+|\.|_)\s+)?"([^"]+)"/gm)) {
    const alias = m[1];
    const path = m[2] ?? '';
    if (alias === '_') continue;
    if (alias === '.') dotImports.push(path);
    else imports.set(alias ?? path.split('/').at(-1) ?? '', path);
  }
  return { f, pkg, dir: dirOf(f.file), imports, dotImports };
}

function goInfo(model: RepoModel, f: IndexedFile): GoFileInfo {
  let info = model.go.get(f.file);
  if (!info) {
    info = buildGoFile(f);
    model.go.set(f.file, info);
  }
  return info;
}

/** Directory an import path resolves to inside the repo, if any. */
function goImportDir(model: RepoModel, path: string): string | undefined {
  let best: { dir: string; len: number } | undefined;
  for (const mod of model.goModules) {
    if (path === mod.module) {
      if (!best || mod.module.length > best.len) best = { dir: mod.dir, len: mod.module.length };
    } else if (path.startsWith(`${mod.module}/`)) {
      const rest = path.slice(mod.module.length + 1);
      const dir = mod.dir ? `${mod.dir}/${rest}` : rest;
      if (!best || mod.module.length > best.len) best = { dir, len: mod.module.length };
    }
  }
  return best?.dir;
}

/** Package-level funcs of a directory (same package name as the dir's main package). */
function goPackageFuncs(model: RepoModel, dir: string): Map<string, { f: IndexedFile; s: Symbol }> {
  const cached = model.goFuncsCache.get(dir);
  if (cached) return cached;
  const out = new Map<string, { f: IndexedFile; s: Symbol }>();
  for (const info of model.goDirs.get(dir) ?? []) {
    for (const s of info.f.symbols) {
      if (s.kind !== 'func') continue;
      if (/^func\s*\(/.test(info.f.masked[s.line - 1] ?? '')) continue; // method
      if (!out.has(s.name)) out.set(s.name, { f: info.f, s });
    }
  }
  model.goFuncsCache.set(dir, out);
  return out;
}

function goPackageTypes(
  model: RepoModel,
  dir: string,
): Map<string, { f: IndexedFile; t: GoTypeInfo }> {
  const cached = model.goTypesCache.get(dir);
  if (cached) return cached;
  const out = new Map<string, { f: IndexedFile; t: GoTypeInfo }>();
  for (const info of model.goDirs.get(dir) ?? []) {
    info.f.masked.forEach((line, i) => {
      const m = /^type\s+([A-Za-z_]\w*)/.exec(line);
      if (!m || out.has(m[1] ?? '')) return;
      const name = m[1] ?? '';
      const t: GoTypeInfo = {
        name,
        line: i + 1,
        embedded: [],
        fields: new Map(),
        ifaceMethods: new Set(),
        specLines: new Set(),
        isInterface: /\binterface\b/.test(line),
      };
      const sym = info.f.symbols.find((s) => s.line === i + 1 && s.name === name);
      if (sym) t.s = sym;
      // Struct/interface body: lines until the closing brace at depth 0.
      let depth = 0;
      let opened = false;
      for (let n = i; n < info.f.masked.length; n++) {
        const l = info.f.masked[n] ?? '';
        for (const ch of l) {
          if (ch === '{') {
            depth++;
            opened = true;
          } else if (ch === '}') depth--;
        }
        if (n > i && opened && depth >= 1) {
          const trimmed = l.trim();
          const field = /^([A-Za-z_]\w*)\s+(\S.*)$/.exec(trimmed);
          const embed = /^(\*?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)$/.exec(trimmed);
          if (t.isInterface) {
            const im = /^([A-Za-z_]\w*)\s*\(/.exec(trimmed);
            if (im) {
              t.ifaceMethods.add(im[1] ?? '');
              t.specLines.add(n + 1);
            } else if (embed) t.embedded.push(embed[1] ?? '');
          } else if (field && !trimmed.startsWith('//')) {
            t.fields.set(field[1] ?? '', (field[2] ?? '').trim());
          } else if (embed) {
            t.embedded.push(embed[1] ?? '');
          }
        }
        if (opened && depth <= 0) break;
        if (!opened && n > i) break;
      }
      out.set(name, { f: info.f, t });
    });
  }
  model.goTypesCache.set(dir, out);
  return out;
}

/** Methods of a directory grouped by receiver base type name. */
function goPackageMethods(
  model: RepoModel,
  dir: string,
): Map<string, Map<string, { f: IndexedFile; s: Symbol }>> {
  const cached = model.goMethodsCache.get(dir);
  if (cached) return cached;
  const out = new Map<string, Map<string, { f: IndexedFile; s: Symbol }>>();
  for (const info of model.goDirs.get(dir) ?? []) {
    for (const s of info.f.symbols) {
      if (s.kind !== 'func') continue;
      const recv = goReceiverOf(info.f, s);
      if (!recv) continue;
      const byName = out.get(recv.type) ?? new Map<string, { f: IndexedFile; s: Symbol }>();
      if (!byName.has(s.name)) byName.set(s.name, { f: info.f, s });
      out.set(recv.type, byName);
    }
  }
  model.goMethodsCache.set(dir, out);
  return out;
}

/** Receiver (name + base type) of a Go method symbol. */
function goReceiverOf(f: IndexedFile, s: Symbol): { name: string; type: string } | undefined {
  const line = f.masked[s.line - 1] ?? '';
  const m = /^func\s*\(\s*([A-Za-z_]\w*)\s+\*?([A-Za-z_]\w*)/.exec(line);
  if (!m) return undefined;
  return { name: m[1] ?? '', type: m[2] ?? '' };
}

interface GoSignature {
  params: { name?: string; type: string }[];
  results: string[];
  receiver?: { name: string; type: string };
}

/** Type identifiers in a Go type expression, qualified ones keeping their package alias. */
function goTypeIdents(expr: string): { pkg?: string; name: string }[] {
  const out: { pkg?: string; name: string }[] = [];
  const keywords = new Set(['map', 'chan', 'func', 'interface', 'struct', 'select']);
  for (const m of expr.matchAll(/([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?/g)) {
    const first = m[1] ?? '';
    const second = m[2];
    if (second) {
      out.push({ pkg: first, name: second });
    } else if (!keywords.has(first) && !GO_TYPE_BUILTINS.has(first)) {
      out.push({ name: first });
    }
  }
  return out;
}

function goSignature(f: IndexedFile, s: Symbol): GoSignature {
  const sig = signatureLines(f, s).join('\n');
  const receiver = goReceiverOf(f, s);
  let rest = sig.replace(/^func\s*/, '');
  if (receiver) {
    const open = rest.indexOf('(');
    const close = matchBracket(rest, open);
    rest = rest.slice(close + 1);
  }
  const nameMatch = /^\s*[A-Za-z_]\w*/.exec(rest);
  rest = rest.slice(nameMatch?.[0].length ?? 0);
  // Generic type parameters [T any] sit between name and params.
  rest = rest.trimStart();
  if (rest.startsWith('[')) {
    const close = matchBracket(rest, 0);
    rest = rest.slice(close + 1);
  }
  const open = rest.indexOf('(');
  const close = open >= 0 ? matchBracket(rest, open) : -1;
  const paramText = open >= 0 && close > open ? rest.slice(open + 1, close) : '';
  const params: { name?: string; type: string }[] = [];
  let pending: string[] = [];
  for (const group of splitTopLevel(paramText)) {
    const trimmed = group.trim();
    if (!trimmed) continue;
    const named = /^([A-Za-z_]\w*)\s+(.+)$/s.exec(trimmed);
    if (named && !/^(map|chan|func|interface|struct|\*|\[)/.test(trimmed)) {
      for (const name of pending) params.push({ name, type: named[2] ?? '' });
      pending = [];
      params.push({ name: named[1] ?? '', type: named[2] ?? '' });
    } else if (/^[A-Za-z_]\w*$/.test(trimmed)) {
      pending.push(trimmed);
    } else {
      for (const name of pending) params.push({ name, type: trimmed });
      pending = [];
      params.push({ type: trimmed });
    }
  }
  for (const name of pending) params.push({ name, type: '' });
  const tail = (close > open ? rest.slice(close + 1) : '').replace(/\{\s*$/, '').trim();
  const results: string[] = [];
  if (tail) {
    if (tail.startsWith('(')) {
      const end = matchBracket(tail, 0);
      const inner = end > 0 ? tail.slice(1, end) : tail.slice(1);
      for (const seg of splitTopLevel(inner)) {
        const named = /^[A-Za-z_]\w*\s+(.+)$/s.exec(seg.trim());
        results.push(named ? (named[1] ?? '') : seg.trim());
      }
    } else {
      results.push(tail);
    }
  }
  return { params, results, ...(receiver ? { receiver } : {}) };
}

interface GoScope {
  locals: Map<string, { typeExpr?: string; assignRhs?: string; line: number }>;
}

function goLocals(f: IndexedFile, s: Symbol): GoScope {
  const locals = new Map<string, { typeExpr?: string; assignRhs?: string; line: number }>();
  const sig = goSignature(f, s);
  if (sig.receiver) locals.set(sig.receiver.name, { typeExpr: sig.receiver.type, line: s.line });
  for (const p of sig.params) {
    if (p.name) locals.set(p.name, { typeExpr: p.type, line: s.line });
  }
  const { end } = spanOf(s);
  for (let n = s.line + 1; n <= end; n++) {
    const line = f.masked[n - 1] ?? '';
    const shortDecl = /^\s*(?:if|for|switch)?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:=/.exec(
      line,
    );
    if (shortDecl) {
      const rhs = line.slice(line.indexOf(':=') + 2).trim();
      for (const name of (shortDecl[1] ?? '').split(',').map((x) => x.trim())) {
        if (name !== '_') locals.set(name, { assignRhs: rhs, line: n });
      }
      continue;
    }
    const varDecl = /^\s*var\s+([A-Za-z_]\w*)\s+(\S.*)$/.exec(line);
    if (varDecl) {
      const typeExpr = (varDecl[2] ?? '').split('=')[0]?.trim();
      locals.set(varDecl[1] ?? '', { ...(typeExpr ? { typeExpr } : {}), line: n });
    }
  }
  return { locals };
}

interface GoTypeRef {
  dir: string;
  name: string;
}

/** Resolve a Go type expression to a repo type (dir + name), if provable. */
function goResolveType(
  model: RepoModel,
  f: IndexedFile,
  expr: string,
): GoTypeRef | 'external' | undefined {
  const idents = goTypeIdents(expr.replace(/^\*+/, '').replace(/^\[\]\s*/, ''));
  const first = idents[0];
  if (!first) return undefined;
  const info = goInfo(model, f);
  if (first.pkg) {
    const path = info.imports.get(first.pkg);
    if (!path) return undefined;
    const dir = goImportDir(model, path);
    if (dir === undefined) return 'external';
    return goPackageTypes(model, dir).has(first.name) ? { dir, name: first.name } : undefined;
  }
  const types = goPackageTypes(model, info.dir);
  return types.has(first.name) ? { dir: info.dir, name: first.name } : undefined;
}

/** Method lookup on a Go type, walking embedded fields (depth-bounded). */
function goMethod(
  model: RepoModel,
  ref: GoTypeRef,
  name: string,
  depth: number,
): { f: IndexedFile; s: Symbol } | undefined {
  if (depth > 3) return undefined;
  const hit = goPackageMethods(model, ref.dir).get(ref.name)?.get(name);
  if (hit) return hit;
  const typeInfo = goPackageTypes(model, ref.dir).get(ref.name);
  if (!typeInfo) return undefined;
  for (const embedded of typeInfo.t.embedded) {
    const base = goResolveType(model, typeInfo.f, embedded.replace(/^\*/, ''));
    if (base && base !== 'external') {
      const found = goMethod(model, base, name, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function goMethodNamesake(model: RepoModel, name: string): boolean {
  for (const dir of model.goDirs.keys()) {
    for (const byName of goPackageMethods(model, dir).values()) {
      if (byName.has(name)) return true;
    }
  }
  return false;
}

/** The type a Go receiver variable provably has at `line`, if any. */
function goReceiverType(
  model: RepoModel,
  f: IndexedFile,
  scope: GoScope,
  varName: string,
  line: number,
): GoTypeRef | 'external' | undefined {
  const local = scope.locals.get(varName);
  if (!local) return undefined;
  if (local.typeExpr) return goResolveType(model, f, local.typeExpr);
  const rhs = local.assignRhs ?? '';
  if (local.line >= line) return undefined;
  const composite = /^&?\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\{/.exec(rhs);
  if (composite) return goResolveType(model, f, composite[1] ?? '');
  const assertion = /\.\(\*?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\)/.exec(rhs);
  if (assertion) return goResolveType(model, f, assertion[1] ?? '');
  const call = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/.exec(rhs);
  if (call) {
    const fn = goResolveFunc(model, f, call[1] ?? '');
    if (fn) {
      const sig = goSignature(fn.f, fn.s);
      const first = sig.results[0];
      if (first) return goResolveType(model, fn.f, first);
    }
  }
  const alias = /^([A-Za-z_]\w*)$/.exec(rhs.trim());
  if (alias && alias[1] !== varName) return goReceiverType(model, f, scope, alias[1] ?? '', line);
  return undefined;
}

/** Resolve a bare or selector func reference (`NewT`, `pkg.NewT`) to its definition. */
function goResolveFunc(
  model: RepoModel,
  f: IndexedFile,
  chainText: string,
): { f: IndexedFile; s: Symbol } | undefined {
  const parts = chainText.split('.');
  const info = goInfo(model, f);
  if (parts.length === 1) {
    return goPackageFuncs(model, info.dir).get(parts[0] ?? '');
  }
  const path = info.imports.get(parts[0] ?? '');
  if (!path) return undefined;
  const dir = goImportDir(model, path);
  if (dir === undefined) return undefined;
  return goPackageFuncs(model, dir).get(parts[1] ?? '');
}

const GO_KEYWORDS = new Set([
  'func',
  'if',
  'for',
  'switch',
  'select',
  'return',
  'go',
  'defer',
  'case',
  'range',
  'type',
  'var',
  'const',
  'map',
  'chan',
  'interface',
  'struct',
  'fallthrough',
  'goto',
  'break',
  'continue',
  'else',
  'import',
  'package',
]);

function resolveGoCall(model: RepoModel, f: IndexedFile, hit: CallHit): Resolution {
  if (hit.receiver.kind === 'none' && GO_KEYWORDS.has(hit.name)) return external;
  const info = goInfo(model, f);
  // An interface method spec (`Run(Item) Result`) is a declaration, not a call.
  for (const { f: tf, t } of goPackageTypes(model, dirOf(f.file)).values()) {
    if (tf === f && t.specLines.has(hit.line)) return external;
  }
  const enclosing = enclosingDef(f, hit.line);
  const scopeKey = `${f.file}:${String(enclosing?.line ?? 0)}`;
  let scope = model.goLocalsCache.get(scopeKey);
  if (!scope) {
    scope = enclosing ? goLocals(f, enclosing) : { locals: new Map() };
    model.goLocalsCache.set(scopeKey, scope);
  }
  const r = hit.receiver;

  const methodOn = (ref: GoTypeRef | 'external' | undefined): Resolution => {
    if (ref === 'external') return external;
    if (!ref) {
      return goMethodNamesake(model, hit.name)
        ? unresolved('method call; receiver type unknown')
        : external;
    }
    const typeInfo = goPackageTypes(model, ref.dir).get(ref.name);
    if (typeInfo?.t.isInterface) {
      return typeInfo.t.ifaceMethods.has(hit.name)
        ? unresolved(`interface dispatch via ${ref.name}`)
        : unresolved(`no method '${hit.name}' on interface ${ref.name}`);
    }
    const method = goMethod(model, ref, hit.name, 0);
    if (method) return { kind: 'def', f: method.f, s: method.s };
    return unresolved(`no method '${hit.name}' on ${ref.name}`);
  };

  if (r.kind === 'chain') {
    const head = r.parts[0] ?? '';
    const path = info.imports.get(head);
    if (path && r.parts.length === 1) {
      const dir = goImportDir(model, path);
      if (dir === undefined) return external;
      const fn = goPackageFuncs(model, dir).get(hit.name);
      if (fn) return { kind: 'def', f: fn.f, s: fn.s };
      const type = goPackageTypes(model, dir).get(hit.name);
      if (type?.t.s) return { kind: 'def', f: type.f, s: type.t.s };
      return unresolved(`no '${hit.name}' in package '${path}'`);
    }
    // Value receiver, possibly with field hops.
    let ref = goReceiverType(model, f, scope, head, hit.line);
    for (const field of r.parts.slice(1)) {
      if (!ref || ref === 'external') break;
      const typeInfo = goPackageTypes(model, ref.dir).get(ref.name);
      const fieldType = typeInfo?.t.fields.get(field);
      ref = fieldType && typeInfo ? goResolveType(model, typeInfo.f, fieldType) : undefined;
    }
    return methodOn(ref);
  }

  if (r.kind === 'call') {
    const fn = goResolveFunc(model, f, [...r.chain, r.name].join('.'));
    if (fn) {
      const sig = goSignature(fn.f, fn.s);
      const first = sig.results[0];
      if (first) return methodOn(goResolveType(model, fn.f, first));
    }
    return goMethodNamesake(model, hit.name)
      ? unresolved('method call; receiver type unknown')
      : external;
  }

  if (r.kind === 'other' || r.kind === 'super') {
    return goMethodNamesake(model, hit.name)
      ? unresolved('method call; receiver type unknown')
      : external;
  }

  // Bare name.
  const local = scope.locals.get(hit.name);
  if (local) {
    const namesake =
      goPackageFuncs(model, info.dir).has(hit.name) ||
      goPackageTypes(model, info.dir).has(hit.name);
    return {
      kind: 'shadowed',
      namesake,
      reason: `shadowed by a local in ${enclosing?.name ?? 'scope'}`,
    };
  }
  const fn = goPackageFuncs(model, info.dir).get(hit.name);
  if (fn) return { kind: 'def', f: fn.f, s: fn.s };
  const type = goPackageTypes(model, info.dir).get(hit.name);
  if (type?.t.s) return { kind: 'def', f: type.f, s: type.t.s };
  for (const dotPath of info.dotImports) {
    const dir = goImportDir(model, dotPath);
    if (dir === undefined) continue;
    const dotFn = goPackageFuncs(model, dir).get(hit.name);
    if (dotFn) return { kind: 'def', f: dotFn.f, s: dotFn.s };
  }
  if (GO_BUILTINS.has(hit.name) || GO_TYPE_BUILTINS.has(hit.name)) return external;
  return anyDefNamed(model, hit.name)
    ? unresolved(`no definition of '${hit.name}' in package ${info.pkg}; not imported`)
    : unresolved(`no definition of '${hit.name}' in repo`);
}

function goSignatureTypes(
  model: RepoModel,
  f: IndexedFile,
  s: Symbol,
  blockOf: (f: IndexedFile, s: Symbol) => SourceBlock,
): SourceBlock[] {
  const sig = goSignature(f, s);
  const exprs = [
    ...(sig.receiver ? [sig.receiver.type] : []),
    ...sig.params.map((p) => p.type),
    ...sig.results,
  ];
  const out: SourceBlock[] = [];
  const seen = new Set<string>();
  for (const expr of exprs) {
    for (const ident of goTypeIdents(expr)) {
      const ref = goResolveType(model, f, ident.pkg ? `${ident.pkg}.${ident.name}` : ident.name);
      if (!ref || ref === 'external') continue;
      const type = goPackageTypes(model, ref.dir).get(ref.name);
      if (!type?.t.s || type.t.s === s) continue;
      const key = `${type.f.file}:${String(type.t.line)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(blockOf(type.f, type.t.s));
      if (out.length >= MAX_TYPES) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript (heuristic fallback when no language service)
// ---------------------------------------------------------------------------

interface TsFileInfo {
  f: IndexedFile;
  /** Local name -> import binding. */
  imports: Map<string, { spec: string; orig: string }>;
  /** Local namespace name -> module specifier. */
  namespaces: Map<string, string>;
  /** Re-export bindings: exported name -> import binding. */
  reexports: Map<string, { spec: string; orig: string }>;
  topDefs: Map<string, Symbol>;
}

const TS_GLOBALS = new Set([
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'fetch',
  'Promise',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'Array',
  'Object',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURIComponent',
  'decodeURIComponent',
  'encodeURI',
  'decodeURI',
  'require',
  'process',
  'console',
  'Math',
  'JSON',
  'Date',
  'RegExp',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Reflect',
  'Proxy',
  'Intl',
  'URL',
  'URLSearchParams',
  'TextEncoder',
  'TextDecoder',
  'queueMicrotask',
  'structuredClone',
  'atob',
  'btoa',
  'alert',
  'confirm',
  'prompt',
]);

const TS_TYPE_BUILTINS = new Set([
  'Promise',
  'Array',
  'ReadonlyArray',
  'Record',
  'Map',
  'Set',
  'Partial',
  'Readonly',
  'Required',
  'Pick',
  'Omit',
  'Error',
  'Date',
  'RegExp',
  'String',
  'Number',
  'Boolean',
  'Object',
  'Symbol',
  'BigInt',
  'WeakMap',
  'WeakSet',
  'Iterable',
  'AsyncIterable',
  'Iterator',
  'Generator',
  'AsyncGenerator',
  'Function',
  'IArguments',
  'ArrayLike',
  'PromiseLike',
]);

function buildTsFile(f: IndexedFile): TsFileInfo {
  const imports = new Map<string, { spec: string; orig: string }>();
  const namespaces = new Map<string, string>();
  const reexports = new Map<string, { spec: string; orig: string }>();
  const text = f.lines.join('\n');
  const importRe =
    /^\s*import\s+(?:type\s+)?(?:(\w+)\s*,\s*)?(?:\{([^}]*)\}|\*\s+as\s+(\w+)|(\w+))?\s*from\s*['"]([^'"]+)['"]/gm;
  for (const m of text.matchAll(importRe)) {
    const spec = m[5] ?? '';
    if (m[1]) imports.set(m[1], { spec, orig: 'default' });
    if (m[4]) imports.set(m[4], { spec, orig: 'default' });
    if (m[3]) namespaces.set(m[3], spec);
    if (m[2]) {
      for (const part of m[2].split(',')) {
        const named = /^\s*(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
        if (named) imports.set(named[2] ?? named[1] ?? '', { spec, orig: named[1] ?? '' });
      }
    }
  }
  for (const m of text.matchAll(
    /^\s*export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gm,
  )) {
    for (const part of (m[1] ?? '').split(',')) {
      const named = /^\s*(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (named)
        reexports.set(named[2] ?? named[1] ?? '', { spec: m[2] ?? '', orig: named[1] ?? '' });
    }
  }
  for (const m of text.matchAll(
    /^\s*(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/gm,
  )) {
    namespaces.set(m[1] ?? '', m[2] ?? '');
  }
  const topDefs = new Map<string, Symbol>();
  for (const s of f.symbols) {
    if (indentOf(f.lines[s.line - 1] ?? '') === 0 && !topDefs.has(s.name)) topDefs.set(s.name, s);
  }
  return { f, imports, namespaces, reexports, topDefs };
}

function tsInfo(model: RepoModel, f: IndexedFile): TsFileInfo {
  let info = model.ts.get(f.file);
  if (!info) {
    info = buildTsFile(f);
    model.ts.set(f.file, info);
  }
  return info;
}

const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** The repo file a TS module specifier resolves to from `fromFile`, if provable. */
function tsModuleFile(model: RepoModel, fromFile: string, spec: string): IndexedFile | undefined {
  if (!spec.startsWith('.')) return undefined;
  const dir = dirOf(fromFile);
  const parts = `${dir}/${spec}`.split('/');
  const normalized: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') normalized.pop();
    else normalized.push(part);
  }
  const stem = normalized.join('/');
  const candidates = [stem];
  for (const ext of TS_EXTS) candidates.push(`${stem}${ext}`);
  if (/\.(?:js|jsx|mjs|cjs)$/.test(stem)) {
    candidates.push(
      stem.replace(/\.(?:js|jsx|mjs|cjs)$/, '.ts'),
      stem.replace(/\.(?:js|jsx|mjs|cjs)$/, '.tsx'),
    );
  }
  for (const ext of TS_EXTS) candidates.push(`${stem}/index${ext}`);
  for (const cand of candidates) {
    const hit = model.byFile.get(cand);
    if (hit) return hit;
  }
  return undefined;
}

type TsLookup =
  { kind: 'def'; f: IndexedFile; s: Symbol } | { kind: 'external' } | { kind: 'missing' };

function tsLookupName(model: RepoModel, f: IndexedFile, name: string, depth: number): TsLookup {
  if (depth > 4) return { kind: 'missing' };
  const info = tsInfo(model, f);
  if (name === 'default') {
    const def = f.symbols.find(
      (s) =>
        indentOf(f.lines[s.line - 1] ?? '') === 0 &&
        /export\s+default/.test(f.lines[s.line - 1] ?? ''),
    );
    return def ? { kind: 'def', f, s: def } : { kind: 'missing' };
  }
  const own = info.topDefs.get(name);
  if (own) return { kind: 'def', f, s: own };
  const binding = info.imports.get(name) ?? info.reexports.get(name);
  if (binding) {
    if (!binding.spec.startsWith('.')) return { kind: 'external' };
    const modFile = tsModuleFile(model, f.file, binding.spec);
    if (!modFile) return { kind: 'missing' };
    return tsLookupName(model, modFile, binding.orig, depth + 1);
  }
  return { kind: 'missing' };
}

interface TsScope {
  def?: Symbol;
  locals: Map<string, { typeExpr?: string; assignRhs?: string; nested?: Symbol }>;
}

function tsLocals(f: IndexedFile, s: Symbol): TsScope {
  const locals = new Map<string, { typeExpr?: string; assignRhs?: string; nested?: Symbol }>();
  const sig = signatureLines(f, s).join('\n');
  const open = sig.indexOf('(');
  if (open >= 0) {
    const close = matchBracket(sig, open);
    const inner = close > open ? sig.slice(open + 1, close) : '';
    for (const part of splitTopLevel(inner)) {
      const m = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*(?::\s*([^=]+?))?\s*(?:=.*)?$/s.exec(part);
      if (m) locals.set(m[1] ?? '', { ...(m[2] ? { typeExpr: m[2].trim() } : {}) });
    }
  }
  const { end } = spanOf(s);
  for (let n = s.line + 1; n <= end; n++) {
    const line = f.masked[n - 1] ?? '';
    const decl =
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*([^=;]+?))?\s*(?:=\s*(.*))?$/.exec(
        line.trim(),
      );
    if (decl) {
      locals.set(decl[1] ?? '', {
        ...(decl[2] ? { typeExpr: decl[2].trim() } : {}),
        ...(decl[3] ? { assignRhs: decl[3].trim() } : {}),
      });
    }
    const fnDecl = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
    if (fnDecl) {
      const nested = f.symbols.find((o) => o.line === n && o.name === (fnDecl[1] ?? ''));
      locals.set(fnDecl[1] ?? '', nested ? { nested } : {});
    }
    const catchParam = /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/.exec(line);
    if (catchParam) locals.set(catchParam[1] ?? '', {});
  }
  return { def: s, locals };
}

/** Class info for TS: methods within the class span, plus its `extends` base name. */
function tsClassMethods(
  f: IndexedFile,
  classSymbol: Symbol,
): { methods: Map<string, Symbol>; base?: string } {
  const methods = new Map<string, Symbol>();
  const { start, end } = spanOf(classSymbol);
  for (const s of f.symbols) {
    if (s.line > start && s.line <= end && (s.kind === 'method' || s.kind === 'function')) {
      if (!methods.has(s.name)) methods.set(s.name, s);
    }
  }
  const base = /\bextends\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)/.exec(
    f.masked[classSymbol.line - 1] ?? '',
  );
  return { methods, ...(base ? { base: base[1] } : {}) };
}

function tsMethod(
  model: RepoModel,
  f: IndexedFile,
  classSymbol: Symbol,
  name: string,
  depth: number,
): { f: IndexedFile; s: Symbol } | undefined {
  if (depth > 3) return undefined;
  const { methods, base } = tsClassMethods(f, classSymbol);
  const own = methods.get(name);
  if (own) return { f, s: own };
  if (base) {
    const baseHit = tsLookupName(model, f, base.split('.')[0] ?? '', 0);
    if (baseHit.kind === 'def' && baseHit.s.kind === 'class') {
      return tsMethod(model, baseHit.f, baseHit.s, name, depth + 1);
    }
  }
  return undefined;
}

/** The class a TS receiver variable provably has, if any. */
function tsReceiverClass(
  model: RepoModel,
  f: IndexedFile,
  scope: TsScope,
  varName: string,
): { f: IndexedFile; s: Symbol } | undefined {
  const local = scope.locals.get(varName);
  if (!local) return undefined;
  const fromType = (expr: string): { f: IndexedFile; s: Symbol } | undefined => {
    const name = /([A-Za-z_$][\w$]*)/.exec(expr)?.[1] ?? '';
    const hit = tsLookupName(model, f, name, 0);
    return hit.kind === 'def' && hit.s.kind === 'class' ? { f: hit.f, s: hit.s } : undefined;
  };
  if (local.typeExpr) return fromType(local.typeExpr);
  const rhs = local.assignRhs ?? '';
  const constructed = /^new\s+([A-Za-z_$][\w$]*)/.exec(rhs);
  if (constructed) return fromType(constructed[1] ?? '');
  const alias = /^([A-Za-z_$][\w$]*)$/.exec(rhs.trim());
  if (alias && alias[1] !== varName) return tsReceiverClass(model, f, scope, alias[1] ?? '');
  return undefined;
}

const TS_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'function',
  'return',
  'typeof',
  'await',
  'new',
  'delete',
  'void',
  'in',
  'of',
  'instanceof',
  'yield',
  'do',
  'else',
  'case',
  'throw',
  'class',
  'extends',
  'super',
  'this',
  'import',
  'export',
  'default',
  'const',
  'let',
  'var',
]);

function resolveTsCall(model: RepoModel, f: IndexedFile, hit: CallHit): Resolution {
  if (hit.receiver.kind === 'none' && TS_KEYWORDS.has(hit.name)) return external;
  const info = tsInfo(model, f);
  const enclosing = enclosingDef(f, hit.line);
  const scopeKey = `${f.file}:${String(enclosing?.line ?? 0)}`;
  let scope = model.tsLocalsCache.get(scopeKey);
  if (!scope) {
    scope = enclosing ? tsLocals(f, enclosing) : { locals: new Map() };
    model.tsLocalsCache.set(scopeKey, scope);
  }
  const r = hit.receiver;

  const methodOn = (cls: { f: IndexedFile; s: Symbol } | undefined, label: string): Resolution => {
    if (!cls) {
      return anyDefNamed(model, hit.name)
        ? unresolved('method call; receiver type unknown')
        : external;
    }
    const method = tsMethod(model, cls.f, cls.s, hit.name, 0);
    if (method) return { kind: 'def', f: method.f, s: method.s };
    return unresolved(`no method '${hit.name}' on ${label}`);
  };

  if (r.kind === 'super') {
    const cls = enclosingSymbol(f, hit.line, new Set(['class']));
    if (!cls) return unresolved('super call outside a class');
    const { base } = tsClassMethods(f, cls);
    if (!base) return unresolved(`no base class for ${cls.name}`);
    const baseHit = tsLookupName(model, f, base.split('.')[0] ?? '', 0);
    return baseHit.kind === 'def' && baseHit.s.kind === 'class'
      ? methodOn({ f: baseHit.f, s: baseHit.s }, base)
      : unresolved(`base class '${base}' not found in repo`);
  }

  if (r.kind === 'chain') {
    const head = r.parts[0] ?? '';
    if (head === 'this' && r.parts.length === 1) {
      const cls = enclosingSymbol(f, hit.line, new Set(['class']));
      return cls ? methodOn({ f, s: cls }, cls.name) : unresolved('this call outside a class');
    }
    const nsSpec = info.namespaces.get(head);
    if (nsSpec && r.parts.length === 1) {
      if (!nsSpec.startsWith('.')) return external;
      const modFile = tsModuleFile(model, f.file, nsSpec);
      if (!modFile) return unresolved(`module '${nsSpec}' not found in repo`);
      const hitDef = tsLookupName(model, modFile, hit.name, 0);
      if (hitDef.kind === 'def') return { kind: 'def', f: hitDef.f, s: hitDef.s };
      return hitDef.kind === 'external'
        ? external
        : unresolved(`no definition of '${hit.name}' in '${nsSpec}'`);
    }
    const asClass = tsLookupName(model, f, head, 0);
    if (asClass.kind === 'def' && asClass.s.kind === 'class' && r.parts.length === 1) {
      return methodOn({ f: asClass.f, s: asClass.s }, head);
    }
    return methodOn(tsReceiverClass(model, f, scope, head), head);
  }

  if (r.kind === 'call') {
    const calleeName = r.name;
    const asClass = tsLookupName(model, f, calleeName, 0);
    if (asClass.kind === 'def' && asClass.s.kind === 'class') {
      return methodOn({ f: asClass.f, s: asClass.s }, calleeName);
    }
    return anyDefNamed(model, hit.name)
      ? unresolved('method call; receiver type unknown')
      : external;
  }

  if (r.kind === 'other') {
    return anyDefNamed(model, hit.name)
      ? unresolved('method call; receiver type unknown')
      : external;
  }

  // Bare name.
  const local = scope.locals.get(hit.name);
  if (local) {
    if (local.nested) return { kind: 'def', f, s: local.nested };
    return {
      kind: 'shadowed',
      namesake: anyDefNamed(model, hit.name),
      reason: `bound to a local in ${enclosing?.name ?? 'scope'}; target unknown`,
    };
  }
  const hitDef = tsLookupName(model, f, hit.name, 0);
  if (hitDef.kind === 'def') return { kind: 'def', f: hitDef.f, s: hitDef.s };
  if (hitDef.kind === 'external') return external;
  if (TS_GLOBALS.has(hit.name)) return external;
  return anyDefNamed(model, hit.name)
    ? unresolved(`no import links this call to a definition of '${hit.name}'`)
    : unresolved(`no definition of '${hit.name}' in repo`);
}

function tsSignatureTypes(
  model: RepoModel,
  f: IndexedFile,
  s: Symbol,
  blockOf: (f: IndexedFile, s: Symbol) => SourceBlock,
): SourceBlock[] {
  const sig = signatureLines(f, s).join('\n');
  const names = new Set(sig.match(/\b[A-Z][\w$]*\b/g) ?? []);
  const out: SourceBlock[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (name === s.name || TS_TYPE_BUILTINS.has(name)) continue;
    const hit = tsLookupName(model, f, name, 0);
    let def: { f: IndexedFile; s: Symbol } | undefined;
    if (hit.kind === 'def' && ['class', 'interface', 'type', 'enum'].includes(hit.s.kind)) {
      def = { f: hit.f, s: hit.s };
    } else if (hit.kind === 'missing') {
      const all = model.files.flatMap((x) =>
        x.symbols
          .filter((y) => y.name === name && ['class', 'interface', 'type', 'enum'].includes(y.kind))
          .map((y) => ({ f: x, s: y })),
      );
      if (all.length === 1) def = all[0];
    }
    if (!def || def.s === s) continue;
    const key = `${def.f.file}:${String(def.s.line)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(blockOf(def.f, def.s));
    if (out.length >= MAX_TYPES) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rust (legacy name resolution, masked scanning; path resolution is out of scope)
// ---------------------------------------------------------------------------

const RUST_NOT_CALLS = new Set([
  'if',
  'for',
  'while',
  'match',
  'return',
  'sizeof',
  'println',
  'print',
  'eprintln',
  'eprint',
  'format',
  'panic',
  'todo',
  'unimplemented',
  'assert',
  'assert_eq',
  'assert_ne',
  'vec',
  'Some',
  'None',
  'Ok',
  'Err',
  'Box',
]);

function resolveRustCall(model: RepoModel, f: IndexedFile, hit: CallHit): Resolution {
  if (RUST_NOT_CALLS.has(hit.name)) return external;
  const sameFile = f.symbols.filter((s) => s.name === hit.name);
  if (sameFile.length === 1 && sameFile[0]) return { kind: 'def', f, s: sameFile[0] };
  const all = model.files.flatMap((x) =>
    x.symbols.filter((s) => s.name === hit.name).map((s) => ({ f: x, s })),
  );
  if (all.length === 1 && all[0]) return { kind: 'def', f: all[0].f, s: all[0].s };
  if (all.length > 1)
    return unresolved(
      `${String(all.length)} definitions of '${hit.name}'; Rust paths not resolved`,
    );
  return unresolved(`no definition of '${hit.name}' in repo`);
}

function rustSignatureTypes(
  model: RepoModel,
  f: IndexedFile,
  s: Symbol,
  blockOf: (f: IndexedFile, s: Symbol) => SourceBlock,
): SourceBlock[] {
  const RUST_BUILTINS = new Set([
    'Option',
    'Result',
    'Vec',
    'String',
    'Self',
    'Box',
    'Cow',
    'Some',
    'None',
  ]);
  const sig = signatureLines(f, s).join('\n');
  const names = new Set(sig.match(/\b[A-Z]\w*\b/g) ?? []);
  const out: SourceBlock[] = [];
  for (const name of names) {
    if (name === s.name || RUST_BUILTINS.has(name)) continue;
    const all = model.files.flatMap((x) =>
      x.symbols.filter((y) => y.name === name && y.kind === 'item').map((y) => ({ f: x, s: y })),
    );
    if (all.length === 1 && all[0]) out.push(blockOf(all[0].f, all[0].s));
    if (out.length >= MAX_TYPES) break;
  }
  return out;
}
