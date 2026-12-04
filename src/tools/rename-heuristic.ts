import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSecretPath } from '../security/paths.js';
import { walk } from './did-you-mean.js';
import {
  bracketPairs,
  enclosingPair,
  findOccurrences,
  identBefore,
  langOf,
  lineAt,
  maskCode,
  nextSig,
  prevSig,
  type Lang,
  type MaskedText,
  type Occurrence,
  type Pair,
} from './rename-mask.js';
import {
  GO_KEYWORDS,
  PY_KEYWORDS,
  RS_KEYWORDS,
  TS_KEYWORDS,
  type FileRenamePlan,
  type RenameOutcome,
  type SkippedRef,
} from './rename-types.js';
import { SKIP_DIRS } from './search.js';
import { findHeuristicDefs } from './symbol-heuristic.js';
import type { ToolContext } from './types.js';

/**
 * The heuristic rename engine: used when the TypeScript language service is unavailable, and for
 * Python/Go/Rust. It verifies references conservatively — masked token scan, per-language
 * binding/scope analysis, and import linkage — and renames only what it can prove. Everything
 * else is reported as skipped with a reason, never renamed blindly.
 */

interface Binding {
  tokenStart: number;
  kind: string;
  scopeStart: number;
  scopeEnd: number;
  /** Resolved repo-relative module this binding imports the name from (plain named imports). */
  importFrom?: string | undefined;
  /** Python: id of the scope this binding lives in. */
  scopeId?: number | undefined;
  /** Go: visible across the whole package. */
  packageLevel?: boolean | undefined;
  /** This binding is the rename target (survives copying into a sibling file's pool). */
  isDef?: boolean | undefined;
  /** Set for bindings merged in from another file (Go package scope). */
  file?: string | undefined;
  line?: number | undefined;
}

interface SpecRef {
  tokenStart: number;
  /** Resolved repo-relative source module; undefined when external or unresolvable. */
  from?: string | undefined;
}

interface PyScope {
  id: number;
  kind: 'module' | 'function' | 'class' | 'comprehension';
  start: number;
  end: number;
  parent: number;
  /** Offset where the def/class line begins (module/comprehension: same as start). */
  defLineStart: number;
  globals: Set<string>;
  nonlocals: Set<string>;
}

interface FileAnalysis {
  rel: string;
  abs: string;
  lang: Lang;
  text: string;
  masked: MaskedText;
  occurrences: Occurrence[];
  braces: Pair[];
  parens: Pair[];
  bindings: Binding[];
  newBindings: Binding[];
  specRefs: SpecRef[];
  aliasTokens: Set<number>;
  keyTokens: Set<number>;
  methodTokens: Set<number>;
  /** Occurrence offsets inside Rust macro_rules bodies. */
  macroTokens: Set<number>;
  /** Local module-binding name -> resolved module rel (namespace imports, packages, modules). */
  moduleBindings: Map<string, string | undefined>;
  /** Module rel imported with a glob/star import, if any. */
  globFrom?: string | undefined;
  /** Brace pairs that are class/interface/enum bodies (member-level declarations live there). */
  memberBodies: Set<number>;
  pyScopes: PyScope[];
  goPackage?: string | undefined;
  goDir?: string | undefined;
}

interface RepoFiles {
  root: string;
  /** Every code file rel path (for import resolution). */
  allRels: Set<string>;
  analyses: Map<string, FileAnalysis>;
  /** Token-bearing files too large or past the file cap to analyze. */
  unverifiable: string[];
}

const MAX_FILES = 3000;
const MAX_FILE_BYTES = 1_000_000;

function keywordsFor(lang: Lang): ReadonlySet<string> {
  return lang === 'ts'
    ? TS_KEYWORDS
    : lang === 'py'
      ? PY_KEYWORDS
      : lang === 'go'
        ? GO_KEYWORDS
        : RS_KEYWORDS;
}

async function collectFiles(ctx: ToolContext, symbol: string): Promise<RepoFiles> {
  const root = ctx.jail.resolve('.', 'read');
  const all = (await walk(root))
    .filter((rel) => langOf(rel) !== undefined)
    .filter((rel) => !rel.split('/').some((seg) => SKIP_DIRS.has(seg)))
    .filter((rel) => !isSecretPath(rel));
  const rels = all.slice(0, MAX_FILES);
  const allRels = new Set(rels);
  const analyses = new Map<string, FileAnalysis>();
  const unverifiable: string[] = [];
  // Files past the analysis cap still get a token check: a reference hiding in one would
  // silently break the rename, so its presence refuses the rename instead.
  for (const rel of all.slice(MAX_FILES)) {
    const text = await readFile(join(root, rel), 'utf8').catch(() => undefined);
    if (text?.includes(symbol)) unverifiable.push(rel);
  }
  for (const rel of rels) {
    const abs = join(root, rel);
    const st = await stat(abs).catch(() => undefined);
    if (!st) continue;
    if (st.size > MAX_FILE_BYTES) {
      const text = await readFile(abs, 'utf8').catch(() => undefined);
      if (text?.includes(symbol)) unverifiable.push(rel);
      continue;
    }
    const text = await readFile(abs, 'utf8').catch(() => undefined);
    if (!text?.includes(symbol)) continue;
    const lang = langOf(rel);
    if (!lang) continue;
    const masked = maskCode(text, lang);
    analyses.set(rel, {
      rel,
      abs,
      lang,
      text,
      masked,
      occurrences: findOccurrences(text, masked, symbol),
      braces: bracketPairs(masked.masked, '{', '}'),
      parens: bracketPairs(masked.masked, '(', ')'),
      bindings: [],
      newBindings: [],
      specRefs: [],
      aliasTokens: new Set(),
      keyTokens: new Set(),
      methodTokens: new Set(),
      macroTokens: new Set(),
      moduleBindings: new Map(),
      memberBodies: new Set(),
      pyScopes: [],
    });
  }
  return { root, allRels, analyses, unverifiable };
}

/** Split [start, end) at top-level separators (depth over (), [], {}). */
function splitTopLevel(masked: string, start: number, end: number, sep = ','): [number, number][] {
  const parts: [number, number][] = [];
  let depth = 0;
  let partStart = start;
  for (let i = start; i < end; i += 1) {
    const c = masked.charAt(i);
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === sep && depth === 0) {
      parts.push([partStart, i]);
      partStart = i + 1;
    }
  }
  parts.push([partStart, end]);
  return parts.filter(([s, e]) => masked.slice(s, e).trim() !== '');
}

function skipWs(masked: string, i: number, end: number): number {
  while (i < end && /\s/.test(masked.charAt(i))) i += 1;
  return i;
}

function identAt(masked: string, i: number): { name: string; end: number } | undefined {
  const m = /^[A-Za-z_$][\w$]*/.exec(masked.slice(i));
  return m ? { name: m[0], end: i + m[0].length } : undefined;
}

/** Binding-pattern token offsets (bindings + property keys) within [start, end). */
function patternTokens(
  masked: string,
  start: number,
  end: number,
): { bindings: number[]; keys: number[] } {
  const bindings: number[] = [];
  const keys: number[] = [];
  let i = start;
  const skipExpr = (): void => {
    let depth = 0;
    while (i < end) {
      const c = masked[i];
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) return;
        depth -= 1;
      } else if (c === ',' && depth === 0) return;
      i += 1;
    }
  };
  const skipDefault = (): void => {
    i = skipWs(masked, i, end);
    if (masked[i] === '=') {
      i += 1;
      skipExpr();
    }
  };
  const parsePattern = (): void => {
    i = skipWs(masked, i, end);
    if (masked.startsWith('...', i)) i += 3;
    i = skipWs(masked, i, end);
    if (masked[i] === '{') {
      i += 1;
      while (i < end) {
        i = skipWs(masked, i, end);
        if (masked[i] === '}') {
          i += 1;
          return;
        }
        if (masked.startsWith('...', i)) {
          i += 3;
          parsePattern();
        } else {
          const id = identAt(masked, i);
          if (id) {
            const tok = i;
            i = skipWs(masked, id.end, end);
            if (masked[i] === ':') {
              keys.push(tok);
              i += 1;
              parsePattern();
            } else {
              bindings.push(tok);
              skipDefault();
            }
          } else {
            i += 1;
          }
        }
        i = skipWs(masked, i, end);
        if (masked[i] === ',') i += 1;
      }
      return;
    }
    if (masked[i] === '[') {
      i += 1;
      while (i < end) {
        i = skipWs(masked, i, end);
        if (masked[i] === ']') {
          i += 1;
          return;
        }
        if (masked[i] === ',') {
          i += 1;
          continue;
        }
        parsePattern();
        i = skipWs(masked, i, end);
        if (masked[i] === ',') i += 1;
      }
      return;
    }
    const id = identAt(masked, i);
    if (id) {
      bindings.push(i);
      i = id.end;
      skipDefault();
    }
  };
  parsePattern();
  return { bindings, keys };
}

/** The '{' opening a body after a signature, skipping return-type annotations; undefined if none. */
function findBodyBrace(masked: string, from: number): number | undefined {
  let angle = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = from; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '=' && masked[i + 1] === '>') {
      i += 1;
      continue;
    }
    if (c === '<') angle += 1;
    else if (c === '>') angle = Math.max(0, angle - 1);
    else if (c === '(') paren += 1;
    else if (c === ')') paren -= 1;
    else if (c === '[') bracket += 1;
    else if (c === ']') bracket -= 1;
    else if (c === '{') {
      if (angle === 0 && brace === 0 && paren === 0 && bracket === 0) return i;
      brace += 1;
    } else if (c === '}') {
      if (brace === 0) return undefined;
      brace -= 1;
    } else if (c === ';' && angle === 0 && brace === 0 && paren === 0 && bracket === 0) {
      return undefined;
    }
  }
  return undefined;
}

function parenClose(a: FileAnalysis, open: number): number | undefined {
  return a.parens.find((p) => p.open === open)?.close;
}

function blockScope(a: FileAnalysis, pos: number): [number, number] {
  const p = enclosingPair(a.braces, pos);
  return p ? [p.open, p.close] : [0, a.text.length];
}

interface Signature {
  paramsOpen: number;
  paramsClose: number;
  body?: Pair | undefined;
  nameToken?: number | undefined;
  isMethod: boolean;
}

const NON_METHOD = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'with',
  'function',
  'return',
  'new',
  'typeof',
  'else',
  'do',
]);

function tsSignatures(a: FileAnalysis): Signature[] {
  const masked = a.masked.masked;
  const out: Signature[] = [];
  const add = (paramsOpen: number, nameToken: number | undefined, isMethod: boolean): void => {
    const close = parenClose(a, paramsOpen);
    if (close === undefined) return;
    const bodyOpen = findBodyBrace(masked, close + 1);
    const body = bodyOpen !== undefined ? a.braces.find((p) => p.open === bodyOpen) : undefined;
    out.push({ paramsOpen, paramsClose: close, body, nameToken, isMethod });
  };
  for (const m of masked.matchAll(/\bfunction\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\(/g)) {
    add(m.index + m[0].length - 1, undefined, false);
  }
  for (const m of masked.matchAll(
    /(?<![\w$.])(?:(?:public|private|protected|static|async|abstract|override|readonly|get|set)\s+|\*\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g,
  )) {
    const methodName = m[1];
    if (!methodName || NON_METHOD.has(methodName)) continue;
    // `function name(...)` is a function declaration, not a method.
    if (/\bfunction\s*\*?\s*$/.test(masked.slice(Math.max(0, m.index - 16), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const close = parenClose(a, open);
    if (close === undefined) continue;
    // A method has a body brace (or a ';' in an interface/abstract declaration) after the params.
    const bodyOpen = findBodyBrace(masked, close + 1);
    const nameToken = m.index + m[0].indexOf(methodName);
    if (bodyOpen !== undefined) {
      out.push({
        paramsOpen: open,
        paramsClose: close,
        body: a.braces.find((p) => p.open === bodyOpen),
        nameToken,
        isMethod: true,
      });
    }
  }
  // Arrows: parenthesized params followed by =>.
  for (const p of a.parens) {
    const after = skipWs(masked, p.close + 1, masked.length);
    if (masked.startsWith('=>', after)) {
      const bodyStart = skipWs(masked, after + 2, masked.length);
      const body =
        masked[bodyStart] === '{' ? a.braces.find((b) => b.open === bodyStart) : undefined;
      out.push({ paramsOpen: p.open, paramsClose: p.close, body, isMethod: false });
    }
  }
  return out;
}

function tsParamBindings(a: FileAnalysis, sig: Signature, name: string): Binding[] {
  const masked = a.masked.masked;
  const out: Binding[] = [];
  const scopeEnd = sig.body ? sig.body.close : blockScope(a, sig.paramsOpen)[1];
  for (const [s, e] of splitTopLevel(masked, sig.paramsOpen + 1, sig.paramsClose)) {
    let start = skipWs(masked, s, e);
    // Constructor parameter properties: `private readonly x: T`.
    for (;;) {
      const id = identAt(masked, start);
      if (
        id &&
        ['public', 'private', 'protected', 'readonly', 'override'].includes(id.name) &&
        skipWs(masked, id.end, e) < e
      ) {
        start = skipWs(masked, id.end, e);
        continue;
      }
      break;
    }
    const { bindings, keys } = patternTokens(masked, start, e);
    for (const tok of bindings) {
      if (masked.slice(tok, tok + name.length) === name) {
        out.push({
          tokenStart: tok,
          kind: 'parameter',
          scopeStart: sig.paramsOpen,
          scopeEnd,
        });
      }
    }
    for (const k of keys) a.keyTokens.add(k);
  }
  return out;
}

function resolveTsSpecifier(
  fromRel: string,
  spec: string,
  allRels: Set<string>,
): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = join(dirname(fromRel), spec).split('\\').join('/');
  const exts = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
  const swapped = base
    .replace(/\.js$/, '.ts')
    .replace(/\.jsx$/, '.tsx')
    .replace(/\.mjs$/, '.mts')
    .replace(/\.cjs$/, '.cts');
  const candidates = [
    base,
    swapped,
    ...exts.map((e) => base + e),
    ...exts.map((e) => `${base}/index${e}`),
  ];
  return candidates.find((c) => allRels.has(c));
}

interface SpecifierToken {
  left: string;
  leftPos: number;
  right?: string | undefined;
  rightPos?: number | undefined;
}

/** Parse an import/export specifier list body (`a, b as c, type d`) with token offsets. */
function specifierTokens(listText: string, listOffset: number): SpecifierToken[] {
  const out: SpecifierToken[] = [];
  let cursor = 0;
  for (const part of listText.split(',')) {
    const partStart = listText.indexOf(part, cursor);
    cursor = partStart + part.length;
    const m = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
    if (!m) continue;
    const left = m[1];
    if (!left) continue;
    const right = m[2];
    const leftPos = listOffset + partStart + part.indexOf(left);
    const rightPos =
      right !== undefined ? listOffset + partStart + part.lastIndexOf(right) : undefined;
    out.push({ left, leftPos, right, rightPos });
  }
  return out;
}

function extractTs(a: FileAnalysis, name: string, allRels: Set<string>, into: Binding[]): void {
  const masked = a.masked.masked;
  const text = a.text;
  const moduleScope: [number, number] = [0, text.length];
  const push = (b: Binding): void => {
    into.push(b);
  };

  // Imports / exports read the original text (specifiers live inside string literals).
  for (const m of text.matchAll(
    /\bimport\s+(?:type\s+)?(?:([^'";]*?)\s+from\s+)?['"]([^'"]+)['"]/g,
  )) {
    const clause = m[1] ?? '';
    const spec = m[2];
    if (!spec) continue;
    const clauseOffset = m.index + m[0].indexOf(clause);
    const resolved = resolveTsSpecifier(a.rel, spec, allRels);
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (ns?.[1]) a.moduleBindings.set(ns[1], resolved);
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces?.[1] !== undefined) {
      const listOffset = clauseOffset + clause.indexOf(braces[1]);
      for (const sp of specifierTokens(braces[1], listOffset)) {
        if (sp.left === name) a.specRefs.push({ tokenStart: sp.leftPos, from: resolved });
        if (sp.right === undefined && sp.left === name) {
          push({
            tokenStart: sp.leftPos,
            kind: 'import',
            scopeStart: moduleScope[0],
            scopeEnd: moduleScope[1],
            importFrom: resolved,
          });
        } else if (sp.right === name && sp.rightPos !== undefined) {
          push({
            tokenStart: sp.rightPos,
            kind: 'import',
            scopeStart: moduleScope[0],
            scopeEnd: moduleScope[1],
          });
        }
      }
    }
    const def = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause);
    if (def?.[1] === name) {
      push({
        tokenStart: clauseOffset + clause.indexOf(def[1]),
        kind: 'import',
        scopeStart: moduleScope[0],
        scopeEnd: moduleScope[1],
      });
    }
  }
  for (const m of text.matchAll(
    /\bexport\s+(?:type\s+)?(?:\{([^}]*)\}|\*\s+as\s+([A-Za-z_$][\w$]*))\s+from\s+['"]([^'"]+)['"]/g,
  )) {
    const spec = m[3];
    if (!spec) continue;
    const resolved = resolveTsSpecifier(a.rel, spec, allRels);
    if (m[2] !== undefined && m[2] === name) {
      a.aliasTokens.add(m.index + m[0].lastIndexOf(m[2]));
    }
    if (m[1] !== undefined) {
      const listOffset = m.index + m[0].indexOf(m[1]);
      for (const sp of specifierTokens(m[1], listOffset)) {
        if (sp.left === name) a.specRefs.push({ tokenStart: sp.leftPos, from: resolved });
        if (sp.right === name && sp.rightPos !== undefined) a.aliasTokens.add(sp.rightPos);
      }
    }
  }
  for (const m of text.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/g)) {
    if (m[1] === undefined) continue;
    const listOffset = m.index + m[0].indexOf(m[1]);
    for (const sp of specifierTokens(m[1], listOffset)) {
      if (sp.right === name && sp.rightPos !== undefined) a.aliasTokens.add(sp.rightPos);
    }
  }
  // require() / dynamic import() destructuring.
  for (const m of text.matchAll(
    /\b(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:require\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*\(\s*['"]([^'"]+)['"]\s*\))/g,
  )) {
    const pattern = m[1];
    const spec = m[2] ?? m[3];
    if (!pattern || !spec) continue;
    const resolved = resolveTsSpecifier(a.rel, spec, allRels);
    if (!pattern.startsWith('{')) {
      a.moduleBindings.set(pattern, resolved);
      continue;
    }
    for (const part of pattern.slice(1, -1).split(',')) {
      const mm = /^\s*([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      const left = mm?.[1];
      if (!mm || !left) continue;
      const right = mm[2];
      const partStart = pattern.indexOf(part, 1);
      const leftPos = m.index + m[0].indexOf(pattern) + partStart + part.indexOf(left);
      if (left === name) {
        a.specRefs.push({ tokenStart: leftPos, from: resolved });
        if (right === undefined) {
          push({
            tokenStart: leftPos,
            kind: 'import',
            scopeStart: moduleScope[0],
            scopeEnd: moduleScope[1],
            importFrom: resolved,
          });
        }
      }
      if (right === name) {
        push({
          tokenStart: leftPos + part.lastIndexOf(right) - part.indexOf(left),
          kind: 'import',
          scopeStart: moduleScope[0],
          scopeEnd: moduleScope[1],
        });
      }
    }
  }

  const sigs = tsSignatures(a);
  for (const sig of sigs) {
    if (sig.isMethod && sig.nameToken !== undefined) a.methodTokens.add(sig.nameToken);
    into.push(...tsParamBindings(a, sig, name));
  }
  const bodyPairs = sigs.flatMap((s) => (s.body ? [s.body] : []));
  const varScope = (pos: number): [number, number] => {
    let best: Pair | undefined;
    for (const p of bodyPairs) {
      if (p.open < pos && pos < p.close && (!best || p.open > best.open)) best = p;
    }
    return best ? [best.open, best.close] : moduleScope;
  };

  // Declarations.
  const declRe = new RegExp(
    `(?<![\\w$])(function\\*?|class|interface|type|enum|namespace)\\s+(${name})(?![\\w$])`,
    'g',
  );
  for (const m of masked.matchAll(declRe)) {
    const tok = m.index + m[0].length - name.length;
    const [s, e] = blockScope(a, tok);
    push({
      tokenStart: tok,
      kind: (m[1] ?? 'symbol').replace('*', ''),
      scopeStart: s,
      scopeEnd: e,
    });
  }
  // Type parameters bind in the declaration's body.
  for (const m of masked.matchAll(
    /\b(?:function|class|interface|type)\s+[A-Za-z_$][\w$]*\s*<([^>]*)>/g,
  )) {
    if (m[1] === undefined) continue;
    const listOffset = m.index + m[0].indexOf(m[1]);
    for (const [s, e] of splitTopLevel(masked, listOffset, listOffset + m[1].length)) {
      const id = identAt(masked, skipWs(masked, s, e));
      if (id?.name === name) {
        const bodyOpen = findBodyBrace(masked, m.index + m[0].length);
        const body = bodyOpen !== undefined ? a.braces.find((p) => p.open === bodyOpen) : undefined;
        const [bs, be] = body ? [body.open, body.close] : blockScope(a, id.end);
        push({
          tokenStart: skipWs(masked, s, e),
          kind: 'type parameter',
          scopeStart: bs,
          scopeEnd: be,
        });
      }
    }
  }
  // Variable declarators.
  for (const m of masked.matchAll(/(?<![\w$])(const|let|var)\s+/g)) {
    const keyword = m[1];
    let i = m.index + m[0].length;
    for (;;) {
      i = skipWs(masked, i, masked.length);
      const patternStart = i;
      let patternEnd: number;
      if (masked[i] === '{' || masked[i] === '[') {
        const pairs = masked[i] === '{' ? a.braces : bracketPairs(masked, '[', ']');
        const pair = pairs.find((p) => p.open === i);
        patternEnd = pair ? pair.close + 1 : i + 1;
      } else {
        const id = identAt(masked, i);
        patternEnd = id ? id.end : i + 1;
      }
      const { bindings, keys } = patternTokens(masked, patternStart, patternEnd);
      const [s, e] = keyword === 'var' ? varScope(patternStart) : blockScope(a, patternStart);
      for (const tok of bindings) {
        if (masked.slice(tok, tok + name.length) === name) {
          push({ tokenStart: tok, kind: 'variable', scopeStart: s, scopeEnd: e });
        }
      }
      for (const k of keys) a.keyTokens.add(k);
      // Skip the initializer to the next top-level ',' / ';' / ')' / ASI newline.
      i = patternEnd;
      let depth = 0;
      let more = false;
      while (i < masked.length) {
        const c = masked[i];
        if (c === '(' || c === '[' || c === '{') depth += 1;
        else if (c === ')' || c === ']' || c === '}') {
          if (depth === 0) break;
          depth -= 1;
        } else if (depth === 0 && c === ',') {
          more = true;
          i += 1;
          break;
        } else if (depth === 0 && c === ';') break;
        else if (depth === 0 && c === '\n') {
          const prev = prevSig(masked, i);
          if (!',=([{-+*/%&|^<>?.:'.includes(prev)) break;
        } else if (depth === 0 && (masked.startsWith('of ', i) || masked.startsWith('in ', i))) {
          break;
        }
        i += 1;
      }
      if (!more) break;
    }
  }
  // catch bindings.
  for (const m of masked.matchAll(/\bcatch\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = parenClose(a, open);
    if (close === undefined) continue;
    const { bindings, keys } = patternTokens(masked, open + 1, close);
    const bodyOpen = findBodyBrace(masked, close + 1);
    const body = bodyOpen !== undefined ? a.braces.find((p) => p.open === bodyOpen) : undefined;
    const [s, e] = body ? [body.open, body.close] : blockScope(a, open);
    for (const tok of bindings) {
      if (masked.slice(tok, tok + name.length) === name) {
        push({ tokenStart: tok, kind: 'variable', scopeStart: s, scopeEnd: e });
      }
    }
    for (const k of keys) a.keyTokens.add(k);
  }
  // Single-parameter arrows: `name => ...`.
  const arrowRe = new RegExp(`(?<![\\w$.])(${name})\\s*=>`, 'g');
  for (const m of masked.matchAll(arrowRe)) {
    const [, e] = blockScope(a, m.index);
    push({ tokenStart: m.index, kind: 'parameter', scopeStart: m.index, scopeEnd: e });
  }
  // Member bodies (class/interface/enum) for member-declaration classification.
  for (const m of masked.matchAll(
    /\b(?:class|interface|enum)\s+(?:[A-Za-z_$][\w$]*)?\s*(?:<[^>]*>)?/g,
  )) {
    const bodyOpen = findBodyBrace(masked, m.index + m[0].length);
    if (bodyOpen !== undefined) a.memberBodies.add(bodyOpen);
  }
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

interface PyLine {
  start: number;
  end: number;
  indent: number;
}

function pyLogicalLines(a: FileAnalysis): PyLine[] {
  const lines = a.masked.masked.split('\n');
  const starts: number[] = [];
  let off = 0;
  for (const l of lines) {
    starts.push(off);
    off += l.length + 1;
  }
  const indentOf = (line: string): number => {
    let n = 0;
    for (const c of line) {
      if (c === ' ') n += 1;
      else if (c === '\t') n += 4;
      else break;
    }
    return n;
  };
  const out: PyLine[] = [];
  let depth = 0;
  let cur: PyLine | undefined;
  lines.forEach((line, idx) => {
    const start = starts[idx] ?? 0;
    const current = cur ?? { start, end: start + line.length, indent: indentOf(line) };
    current.end = start + line.length;
    cur = current;
    for (const c of line) {
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') depth -= 1;
    }
    if (depth <= 0 && !line.trimEnd().endsWith('\\')) {
      out.push(current);
      cur = undefined;
      depth = 0;
    }
  });
  if (cur) out.push(cur);
  return out;
}

function buildPyScopes(a: FileAnalysis): PyScope[] {
  const masked = a.masked.masked;
  const logical = pyLogicalLines(a);
  const scopes: PyScope[] = [
    {
      id: 0,
      kind: 'module',
      start: 0,
      end: a.text.length,
      parent: -1,
      defLineStart: 0,
      globals: new Set(),
      nonlocals: new Set(),
    },
  ];
  const blockEnd = (ll: PyLine): number => {
    for (const other of logical) {
      if (other.start <= ll.start) continue;
      if (masked.slice(other.start, other.end).trim() === '') continue;
      if (other.indent <= ll.indent) return other.start;
    }
    return a.text.length;
  };
  for (const ll of logical) {
    const dm = /^\s*(?:async\s+)?(def|class)\s+[A-Za-z_][\w]*/.exec(masked.slice(ll.start, ll.end));
    if (!dm) continue;
    scopes.push({
      id: scopes.length,
      kind: dm[1] === 'def' ? 'function' : 'class',
      start: ll.end,
      end: blockEnd(ll),
      parent: -1,
      defLineStart: ll.start,
      globals: new Set(),
      nonlocals: new Set(),
    });
  }
  // Comprehension scopes: bracket pairs holding a top-level `for ... in`.
  for (const pair of [...a.parens, ...bracketPairs(masked, '[', ']'), ...a.braces]) {
    const inner = masked.slice(pair.open + 1, pair.close);
    if (/(?<![\w])for\s+[\w\s,()*]+\s+in\s/.test(inner)) {
      scopes.push({
        id: scopes.length,
        kind: 'comprehension',
        start: pair.open,
        end: pair.close,
        parent: -1,
        defLineStart: pair.open,
        globals: new Set(),
        nonlocals: new Set(),
      });
    }
  }
  for (const s of scopes) {
    if (s.id === 0) continue;
    let best: PyScope | undefined;
    for (const o of scopes) {
      if (o.id === s.id) continue;
      if (
        o.start <= s.start &&
        s.end <= o.end &&
        o.end - o.start > s.end - s.start &&
        (!best || o.end - o.start < best.end - best.start)
      ) {
        best = o;
      }
    }
    s.parent = best ? best.id : 0;
  }
  return scopes;
}

/** Scope chain for a position, innermost first, with Python's class-scope invisibility rule. */
function pyChain(a: FileAnalysis, pos: number): PyScope[] {
  const containing = a.pyScopes
    .filter((s) => s.start <= pos && pos < s.end)
    .sort((x, y) => x.end - x.start - (y.end - y.start));
  const chain: PyScope[] = [];
  let crossedFunction = false;
  for (const s of containing) {
    if (s.kind === 'class' && crossedFunction) continue;
    if (s.kind === 'function' || s.kind === 'comprehension') crossedFunction = true;
    chain.push(s);
  }
  return chain;
}

function pyResolveModule(
  fromRel: string,
  dotted: string,
  dots: number,
  allRels: Set<string>,
): string | undefined {
  const candidates: string[] = [];
  if (dots === 0) {
    if (dotted) candidates.push(dotted);
  } else {
    for (const root of ['', 'src']) {
      if (root && !fromRel.startsWith(`${root}/`)) continue;
      const p = root ? fromRel.slice(root.length + 1) : fromRel;
      const segs = p.replace(/\.py$/, '').split('/');
      segs.pop(); // drop file (or __init__) -> package segments
      const base = segs.slice(0, Math.max(0, segs.length - (dots - 1)));
      candidates.push([...base, ...(dotted ? dotted.split('.') : [])].join('.'));
    }
  }
  for (const cand of candidates) {
    if (!cand) continue;
    for (const root of ['', 'src']) {
      const base = `${root ? `${root}/` : ''}${cand.split('.').join('/')}`;
      if (allRels.has(`${base}.py`)) return `${base}.py`;
      if (allRels.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
    }
  }
  return undefined;
}

function pyTargetIdents(masked: string, start: number, end: number, name: string): number[] {
  const out: number[] = [];
  for (const [s, e] of splitTopLevel(masked, start, end)) {
    let i = skipWs(masked, s, e);
    if (masked[i] === '*') i = skipWs(masked, i + 1, e);
    if (masked[i] === '(' || masked[i] === '[') {
      out.push(...pyTargetIdents(masked, i + 1, e - 1, name));
      continue;
    }
    const id = identAt(masked, i);
    if (id?.name === name) {
      const after = skipWs(masked, id.end, e);
      // `name[...]` / `name.attr` targets mutate the object; they do not bind the name.
      if (masked[after] !== '[' && masked[after] !== '.') out.push(i);
    }
  }
  return out;
}

function extractPy(
  a: FileAnalysis,
  name: string,
  allRels: Set<string>,
  into: Binding[],
  record: boolean,
): void {
  const masked = a.masked.masked;
  if (a.pyScopes.length === 0) a.pyScopes = buildPyScopes(a);
  const moduleScope: PyScope = a.pyScopes[0] ?? {
    id: 0,
    kind: 'module',
    start: 0,
    end: a.text.length,
    parent: -1,
    defLineStart: 0,
    globals: new Set(),
    nonlocals: new Set(),
  };
  const scopeAt = (pos: number): PyScope => pyChain(a, pos)[0] ?? moduleScope;
  const bind = (
    tokenStart: number,
    kind: string,
    scope: PyScope,
    span?: [number, number],
    importFrom?: string,
  ): void => {
    into.push({
      tokenStart,
      kind,
      scopeStart: span ? span[0] : scope.start,
      scopeEnd: span ? span[1] : scope.end,
      scopeId: scope.id,
      ...(importFrom ? { importFrom } : {}),
    });
  };

  // def/class name tokens bind in the parent scope.
  for (const m of masked.matchAll(/(?<![\w])(?:async\s+)?(def|class)\s+([A-Za-z_][\w]*)/g)) {
    const defName = m[2];
    if (defName !== name) continue;
    const tok = m.index + m[0].length - defName.length;
    const inner = a.pyScopes.find(
      (s) => s.kind !== 'module' && s.defLineStart <= tok && tok < s.start,
    );
    const parent =
      inner && inner.parent >= 0 ? (a.pyScopes[inner.parent] ?? scopeAt(tok)) : scopeAt(tok);
    bind(tok, m[1] === 'def' ? 'function' : 'class', parent);
  }
  // Parameters bind in the function scope.
  for (const scope of a.pyScopes) {
    if (scope.kind !== 'function') continue;
    const defLineStart = scope.defLineStart;
    const open = masked.indexOf('(', defLineStart);
    if (open === -1 || open > scope.start) continue;
    const close = parenClose(a, open);
    if (close === undefined) continue;
    for (const [s, e] of splitTopLevel(masked, open + 1, close)) {
      let i = skipWs(masked, s, e);
      while (masked[i] === '*') i = skipWs(masked, i + 1, e);
      const id = identAt(masked, i);
      if (id?.name === name) bind(i, 'parameter', scope);
    }
  }
  // Walrus bindings.
  const walrusRe = new RegExp(`(?<![\\w])(${name})\\s*:=`, 'g');
  for (const m of masked.matchAll(walrusRe)) {
    const chain = pyChain(a, m.index);
    const scope = chain.find((s) => s.kind === 'function' || s.kind === 'module') ?? moduleScope;
    bind(m.index, 'variable', scope);
  }

  const logical = pyLogicalLines(a);
  const suiteEnd = (ll: PyLine): number => {
    for (const other of logical) {
      if (other.start <= ll.start) continue;
      if (masked.slice(other.start, other.end).trim() === '') continue;
      if (other.indent <= ll.indent) return other.start;
    }
    return a.text.length;
  };
  for (const ll of logical) {
    const lineText = masked.slice(ll.start, ll.end);
    const trimmed = lineText.trimStart();
    const stmtStart = ll.start + (lineText.length - trimmed.length);
    const scope = scopeAt(stmtStart);
    // global / nonlocal
    const gn = /^(global|nonlocal)\s+(.+)$/.exec(trimmed);
    if (gn?.[2] !== undefined && record) {
      const names = gn[2].split(',').map((s) => s.trim());
      if (names.includes(name)) {
        (gn[1] === 'global' ? scope.globals : scope.nonlocals).add(name);
      }
      continue;
    }
    // imports
    const imp = /^import\s+(.+)$/.exec(trimmed);
    if (imp?.[1] !== undefined) {
      const list = imp[1];
      const listOffset = ll.start + lineText.indexOf(list);
      for (const [s, e] of splitTopLevel(masked, listOffset, listOffset + list.length)) {
        const part = masked.slice(s, e);
        const mm = /^\s*([\w.]+)(?:\s+as\s+([A-Za-z_][\w]*))?\s*$/.exec(part);
        const mod = mm?.[1];
        if (!mm || !mod) continue;
        const resolved = pyResolveModule(a.rel, mod, 0, allRels);
        const top = mod.split('.')[0] ?? mod;
        if (record) {
          if (mm[2]) a.moduleBindings.set(mm[2], mod);
          else a.moduleBindings.set(top, top);
        }
        const boundName = mm[2] ?? top;
        if (boundName === name) {
          const tok = mm[2] ? s + part.lastIndexOf(mm[2]) : s + part.indexOf(mod);
          bind(tok, 'import', scope, undefined, resolved);
        }
      }
      continue;
    }
    const from = /^from\s+(\.*)([\w.]*)\s+import\s+(.+)$/.exec(trimmed);
    if (from?.[3] !== undefined) {
      const dots = (from[1] ?? '').length;
      const modName = from[2] ?? '';
      const listRaw = from[3];
      const resolved = pyResolveModule(a.rel, modName, dots, allRels);
      const listText = listRaw.replace(/^\((.*)\)$/s, '$1');
      const listOffset = ll.start + lineText.indexOf(listRaw);
      if (listText.trim() === '*') {
        if (record && resolved) a.globFrom = resolved;
        continue;
      }
      for (const [s, e] of splitTopLevel(masked, listOffset, listOffset + listRaw.length)) {
        const part = masked.slice(s, e).replace(/[()]/g, ' ');
        const mm = /^\s*([A-Za-z_][\w]*)(?:\s+as\s+([A-Za-z_][\w]*))?\s*$/.exec(part);
        const left = mm?.[1];
        if (!mm || !left) continue;
        const leftTok = s + part.indexOf(left);
        if (record && left === name) a.specRefs.push({ tokenStart: leftTok, from: resolved });
        if (record && mm[2] === undefined) {
          const subName = `${modName ? `${modName}.` : ''}${left}`;
          const sub = pyResolveModule(a.rel, subName, dots, allRels);
          if (sub) a.moduleBindings.set(left, subName);
        }
        if (mm[2] === undefined && left === name) {
          bind(leftTok, 'import', scope, undefined, resolved);
        } else if (mm[2] === name) {
          bind(s + part.lastIndexOf(mm[2]), 'import', scope);
        }
      }
      continue;
    }
    // Statements (split on ';').
    for (const [s, e] of splitTopLevel(masked, ll.start, ll.end, ';')) {
      const stmt = masked.slice(s, e);
      const st = stmt.trimStart();
      const stStart = s + (stmt.length - st.length);
      const stScope = scopeAt(stStart);
      const forM = /^for\s+(.+?)\s+in\s/.exec(st);
      if (forM?.[1] !== undefined) {
        const tOff = stStart + st.indexOf(forM[1]);
        for (const tok of pyTargetIdents(masked, tOff, tOff + forM[1].length, name)) {
          bind(tok, 'variable', stScope);
        }
        continue;
      }
      const excM = /^except\b.*?\bas\s+([A-Za-z_][\w]*)/.exec(st);
      if (excM?.[1] === name) {
        bind(stStart + st.lastIndexOf(excM[1]), 'variable', stScope, [ll.start, suiteEnd(ll)]);
        continue;
      }
      for (const wm of st.matchAll(/\bas\s+([A-Za-z_][\w]*)/g)) {
        if (wm[1] === name)
          bind(stStart + wm.index + wm[0].length - name.length, 'variable', stScope);
      }
      // Assignment / annotation / augmented assignment.
      const assign =
        /^(.+?)(\+=|-=|\*=|\/=|%=|\*\*=|\/\/=|&=|\|=|\^=|<<=|>>=|(?<![<>=!:])=(?!=)|:(?![=]))/.exec(
          st,
        );
      if (assign) {
        const lhs = assign[1] ?? '';
        // `x: T` alone binds only in class/module scope; `x: T = v` binds everywhere.
        const annotationOnly =
          assign[2] === ':' && !/(?<![<>=!:])=(?!=)/.test(st.slice(assign[0].length));
        if (!annotationOnly || stScope.kind === 'class' || stScope.kind === 'module') {
          for (const tok of pyTargetIdents(masked, stStart, stStart + lhs.length, name)) {
            bind(tok, 'variable', stScope);
          }
        }
      }
    }
  }
  // Comprehension targets.
  for (const scope of a.pyScopes) {
    if (scope.kind !== 'comprehension') continue;
    const inner = masked.slice(scope.start, scope.end);
    for (const m of inner.matchAll(/(?<![\w])for\s+(.+?)\s+in\s/g)) {
      if (m[1] === undefined) continue;
      const tOff = scope.start + m.index + m[0].indexOf(m[1]);
      for (const tok of pyTargetIdents(masked, tOff, tOff + m[1].length, name)) {
        bind(tok, 'variable', scope);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

interface GoContext {
  defFile: string;
  defDir: string;
  defPackage: string;
  defImportPath: string;
  modulePath?: string | undefined;
}

function goParamNameTokens(a: FileAnalysis, open: number, close: number, name: string): number[] {
  const masked = a.masked.masked;
  const groups = splitTopLevel(masked, open + 1, close);
  const out: number[] = [];
  let buffered: { tok: number; ident: string }[] = [];
  const isTypeStart = (tok: string): boolean =>
    tok.startsWith('*') ||
    tok.startsWith('[') ||
    tok.startsWith('...') ||
    tok.startsWith('<-') ||
    ['map', 'chan', 'func', 'interface', 'struct'].includes(tok) ||
    tok.includes('.');
  for (const [s, e] of groups) {
    const text = masked.slice(s, e).trim();
    const words = text.split(/\s+/).filter(Boolean);
    const first = words[0];
    const second = words[1];
    if (first && second && /^[A-Za-z_][\w]*$/.test(first) && isTypeStart(second)) {
      const names = [...buffered.map((b) => b.tok), s + masked.slice(s, e).indexOf(first)];
      for (const tok of names) {
        if (masked.slice(tok, tok + name.length) === name) out.push(tok);
      }
      buffered = [];
    } else if (words.length === 1 && first && /^[A-Za-z_][\w]*$/.test(first)) {
      buffered.push({ tok: s + masked.slice(s, e).indexOf(first), ident: first });
    } else {
      buffered = [];
    }
  }
  return out;
}

function extractGo(
  a: FileAnalysis,
  name: string,
  _ctx: GoContext,
  into: Binding[],
  record: boolean,
): void {
  const masked = a.masked.masked;
  const text = a.text;
  const pkg = /^\s*package\s+(\w+)/m.exec(masked);
  a.goPackage = pkg?.[1];
  a.goDir = dirname(a.rel);
  const funcBodies: Pair[] = [];
  const inFunc = (pos: number): Pair | undefined =>
    funcBodies.find((p) => p.open < pos && pos < p.close);

  for (const m of masked.matchAll(/\bfunc\s+(?:\(([^)]*)\)\s*)?([A-Za-z_][\w]*)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = parenClose(a, open);
    if (close === undefined) continue;
    let after = skipWs(masked, close + 1, masked.length);
    let results: [number, number] | undefined;
    if (masked[after] === '(') {
      const rc = parenClose(a, after);
      if (rc !== undefined) {
        results = [after, rc];
        after = rc + 1;
      }
    }
    const bodyOpen = findBodyBrace(masked, after);
    const body = bodyOpen !== undefined ? a.braces.find((p) => p.open === bodyOpen) : undefined;
    if (body) funcBodies.push(body);
    if (m[2] !== undefined) {
      const nameTok = m.index + m[0].indexOf(m[2]);
      if (m[1] !== undefined) {
        if (record) a.methodTokens.add(nameTok);
      } else if (m[2] === name) {
        into.push({
          tokenStart: nameTok,
          kind: 'function',
          scopeStart: 0,
          scopeEnd: text.length,
          packageLevel: true,
        });
      }
    }
    if (body) {
      for (const tok of goParamNameTokens(a, open, close, name)) {
        into.push({
          tokenStart: tok,
          kind: 'parameter',
          scopeStart: body.open,
          scopeEnd: body.close,
        });
      }
      if (results) {
        for (const tok of goParamNameTokens(a, results[0], results[1], name)) {
          into.push({
            tokenStart: tok,
            kind: 'parameter',
            scopeStart: body.open,
            scopeEnd: body.close,
          });
        }
      }
    }
    // Receiver name binds in the body too.
    if (m[1] !== undefined && body) {
      const recvId = identAt(
        masked,
        skipWs(masked, m.index + m[0].indexOf('(') + 1, masked.length),
      );
      if (recvId?.name === name) {
        into.push({
          tokenStart: skipWs(masked, m.index + m[0].indexOf('(') + 1, masked.length),
          kind: 'parameter',
          scopeStart: body.open,
          scopeEnd: body.close,
        });
      }
    }
  }
  const declRe = new RegExp(`(?<![\\w])(var|const|type)\\s+(${name})(?![\\w])`, 'g');
  for (const m of masked.matchAll(declRe)) {
    const tok = m.index + m[0].length - name.length;
    const body = inFunc(tok);
    into.push({
      tokenStart: tok,
      kind: m[1] === 'type' ? 'type' : 'variable',
      scopeStart: body ? body.open : 0,
      scopeEnd: body ? body.close : text.length,
      packageLevel: !body,
    });
  }
  for (const m of masked.matchAll(/(?<![\w])(var|const|type)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = parenClose(a, open);
    if (close === undefined) continue;
    const body = inFunc(open);
    for (const [s, e] of splitTopLevel(masked, open + 1, close, '\n')) {
      const id = identAt(masked, skipWs(masked, s, e));
      if (id?.name === name) {
        into.push({
          tokenStart: skipWs(masked, s, e),
          kind: m[1] === 'type' ? 'type' : 'variable',
          scopeStart: body ? body.open : 0,
          scopeEnd: body ? body.close : text.length,
          packageLevel: !body,
        });
      }
    }
  }
  for (const m of masked.matchAll(/([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w]*)*)\s*:=/g)) {
    if (m[1] === undefined) continue;
    const [s, e] = blockScope(a, m.index);
    let cursor = m.index;
    for (const part of m[1].split(',')) {
      const id = identAt(masked, skipWs(masked, cursor, m.index + m[1].length));
      if (id?.name === name) {
        into.push({
          tokenStart: skipWs(masked, cursor, m.index + m[1].length),
          kind: 'variable',
          scopeStart: s,
          scopeEnd: e,
        });
      }
      cursor += part.length + 1;
    }
  }
  // Struct fields and interface methods are declarations, not references.
  if (record) {
    for (const m of masked.matchAll(/\b(struct|interface)\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const pair = a.braces.find((p) => p.open === open);
      if (!pair) continue;
      for (const [s, e] of splitTopLevel(masked, pair.open + 1, pair.close, '\n')) {
        const id = identAt(masked, skipWs(masked, s, e));
        if (id?.name === name) {
          if (m[1] === 'interface') a.methodTokens.add(skipWs(masked, s, e));
          else a.keyTokens.add(skipWs(masked, s, e));
        }
      }
    }
  }
  // Imports read the original text (paths are string literals).
  const importSpec = (alias: string | undefined, path: string, aliasPos: number): void => {
    const pkgName = alias ?? path.split('/').pop() ?? path;
    if (record) a.moduleBindings.set(pkgName, path);
    if (pkgName === name) {
      into.push({
        tokenStart: aliasPos,
        kind: 'import',
        scopeStart: 0,
        scopeEnd: text.length,
      });
    }
  };
  for (const m of text.matchAll(/\bimport\s+(?:(\w+)\s+)?"([^"]+)"/g)) {
    if (m[2] === undefined) continue;
    importSpec(m[1], m[2], m[1] ? m.index + m[0].indexOf(m[1]) : m.index);
  }
  for (const m of text.matchAll(/\bimport\s*\(([^)]*)\)/g)) {
    if (m[1] === undefined) continue;
    let cursor = m.index + m[0].indexOf(m[1]);
    for (const line of m[1].split('\n')) {
      const lm = /^\s*(?:(\w+)\s+)?"([^"]+)"/.exec(line);
      if (lm?.[2] !== undefined) {
        importSpec(lm[1], lm[2], lm[1] ? cursor + line.indexOf(lm[1]) : cursor);
      }
      cursor += line.length + 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------

interface RsContext {
  defFile: string;
  defModule: string[];
  crateName?: string | undefined;
}

function rsModuleSegments(rel: string): string[] {
  let p = rel.replace(/\.rs$/, '');
  if (p.startsWith('src/')) p = p.slice(4);
  const segs = p.split('/');
  const last = segs[segs.length - 1];
  if (last === 'mod' || last === 'lib' || last === 'main') segs.pop();
  return segs;
}

function rsResolveSegs(
  segs: string[],
  fileModule: string[],
  crateName: string | undefined,
): string[] {
  if (segs[0] === 'crate') return segs.slice(1);
  if (crateName && segs[0] === crateName) return segs.slice(1);
  if (segs[0] === 'self') return [...fileModule, ...segs.slice(1)];
  if (segs[0] === 'super') {
    let base = [...fileModule];
    let rest = segs;
    while (rest[0] === 'super') {
      base = base.slice(0, -1);
      rest = rest.slice(1);
    }
    return [...base, ...rest];
  }
  return segs;
}

function rsSegsEqual(x: string[], y: string[]): boolean {
  return x.length === y.length && x.every((s, i) => s === y[i]);
}

function rsPatternTokens(
  masked: string,
  start: number,
  end: number,
): { bindings: number[]; keys: number[] } {
  const bindings: number[] = [];
  const keys: number[] = [];
  const KEYWORDS = new Set(['mut', 'ref', 'move', 'box', 'in', 'if', 'else', 'match', 'as']);
  let braceDepth = 0;
  for (let i = start; i < end; i += 1) {
    const c = masked.charAt(i);
    if (c === '{') braceDepth += 1;
    else if (c === '}') braceDepth -= 1;
    if (!/[A-Za-z_]/.test(c)) continue;
    const id = identAt(masked, i);
    if (!id) continue;
    const after = skipWs(masked, id.end, end);
    const isBinding =
      !KEYWORDS.has(id.name) &&
      !/^[A-Z]/.test(id.name) &&
      masked[after] !== ':' &&
      !masked.startsWith('::', after) &&
      masked[after] !== '(';
    if (masked[after] === ':' && !masked.startsWith('::', after) && braceDepth > 0) {
      keys.push(i);
    } else if (isBinding) {
      bindings.push(i);
    }
    i = id.end - 1;
  }
  return { bindings, keys };
}

function extractRs(
  a: FileAnalysis,
  name: string,
  ctx: RsContext,
  into: Binding[],
  record: boolean,
): void {
  const masked = a.masked.masked;
  const fileModule = rsModuleSegments(a.rel);
  const resolvesToDef = (moduleSegs: string[]): boolean => {
    if (rsSegsEqual(rsResolveSegs(moduleSegs, fileModule, ctx.crateName), ctx.defModule)) {
      return true;
    }
    const kw = ['crate', 'self', 'super', ctx.crateName].includes(moduleSegs[0]);
    return !kw && rsSegsEqual([...fileModule, ...moduleSegs], ctx.defModule);
  };

  // impl/trait bodies: fn declarations there are methods.
  const methodBodies = new Set<number>();
  for (const pair of a.braces) {
    const boundary = Math.max(
      masked.lastIndexOf('}', pair.open),
      masked.lastIndexOf(';', pair.open),
      masked.lastIndexOf('{', pair.open),
    );
    const header = masked.slice(boundary + 1, pair.open);
    if (/\b(impl|trait)\b/.test(header)) methodBodies.add(pair.open);
  }
  const inMethodBody = (pos: number): boolean => {
    const p = enclosingPair(a.braces, pos);
    return p !== undefined && methodBodies.has(p.open);
  };

  const itemRe = new RegExp(
    `(?<![\\w])(fn|struct|enum|trait|type|const|static|union)\\s+(${name})(?![\\w])`,
    'g',
  );
  for (const m of masked.matchAll(itemRe)) {
    const tok = m.index + m[0].length - name.length;
    if (m[1] === 'fn' && inMethodBody(tok)) {
      if (record) a.methodTokens.add(tok);
      continue;
    }
    const [s, e] = blockScope(a, tok);
    into.push({
      tokenStart: tok,
      kind: m[1] === 'fn' ? 'function' : (m[1] ?? 'item'),
      scopeStart: s,
      scopeEnd: e,
    });
  }
  // fn parameters.
  for (const m of masked.matchAll(/\bfn\s+[A-Za-z_][\w]*\s*(?:<[^>]*>)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = parenClose(a, open);
    if (close === undefined) continue;
    const bodyOpen = findBodyBrace(masked, close + 1);
    const body = bodyOpen !== undefined ? a.braces.find((p) => p.open === bodyOpen) : undefined;
    const [bs, be] = body ? [body.open, body.close] : blockScope(a, open);
    for (const [s, e] of splitTopLevel(masked, open + 1, close)) {
      const { bindings } = rsPatternTokens(masked, s, e);
      for (const tok of bindings) {
        if (masked.slice(tok, tok + name.length) === name) {
          into.push({ tokenStart: tok, kind: 'parameter', scopeStart: bs, scopeEnd: be });
        }
      }
    }
  }
  // let patterns: scope runs from the end of the statement to the block end.
  for (const m of masked.matchAll(/\blet\s+/g)) {
    const patStart = m.index + m[0].length;
    let depth = 0;
    let patEnd = patStart;
    let stmtEnd = masked.length;
    for (let i = patStart; i < masked.length; i += 1) {
      const c = masked[i];
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) {
          stmtEnd = i;
          break;
        }
        depth -= 1;
      } else if (depth === 0 && c === '=' && masked[i + 1] !== '=' && patEnd === patStart) {
        patEnd = i;
      } else if (depth === 0 && c === ';') {
        if (patEnd === patStart) patEnd = i;
        stmtEnd = i + 1;
        break;
      }
    }
    if (patEnd === patStart) patEnd = stmtEnd;
    const { bindings, keys } = rsPatternTokens(masked, patStart, patEnd);
    const [, blockEnd] = blockScope(a, m.index);
    for (const tok of bindings) {
      if (masked.slice(tok, tok + name.length) === name) {
        into.push({ tokenStart: tok, kind: 'variable', scopeStart: stmtEnd, scopeEnd: blockEnd });
      }
    }
    if (record) for (const k of keys) a.keyTokens.add(k);
  }
  // for patterns.
  for (const m of masked.matchAll(/\bfor\s+/g)) {
    const patStart = m.index + m[0].length;
    const inMatch = /\s+in\s+/.exec(masked.slice(patStart, patStart + 200));
    if (!inMatch) continue;
    const patEnd = patStart + inMatch.index;
    const { bindings, keys } = rsPatternTokens(masked, patStart, patEnd);
    const bodyOpen = findBodyBrace(masked, patEnd + inMatch[0].length);
    const body = bodyOpen !== undefined ? a.braces.find((p) => p.open === bodyOpen) : undefined;
    const [bs, be] = body ? [body.open, body.close] : blockScope(a, m.index);
    for (const tok of bindings) {
      if (masked.slice(tok, tok + name.length) === name) {
        into.push({ tokenStart: tok, kind: 'variable', scopeStart: bs, scopeEnd: be });
      }
    }
    if (record) for (const k of keys) a.keyTokens.add(k);
  }
  // match arm patterns.
  for (const m of masked.matchAll(/=>/g)) {
    let depth = 0;
    let i = m.index - 1;
    while (i > 0) {
      const c = masked[i];
      if (c === ')' || c === ']' || c === '}') depth += 1;
      else if (c === '(' || c === '[' || c === '{') {
        if (depth === 0) break;
        depth -= 1;
      } else if (c === ',' && depth === 0) break;
      i -= 1;
    }
    const patStart = i + 1;
    let patEnd = m.index;
    const guard = /\s+if\s+/.exec(masked.slice(patStart, patEnd));
    if (guard) patEnd = patStart + guard.index;
    const { bindings, keys } = rsPatternTokens(masked, patStart, patEnd);
    const bodyStart = skipWs(masked, m.index + 2, masked.length);
    let bodyEnd: number;
    if (masked[bodyStart] === '{') {
      const pair = a.braces.find((p) => p.open === bodyStart);
      bodyEnd = pair ? pair.close : masked.length;
    } else {
      let d = 0;
      bodyEnd = masked.length;
      for (let j = bodyStart; j < masked.length; j += 1) {
        const c = masked[j];
        if (c === '(' || c === '[' || c === '{') d += 1;
        else if (c === ')' || c === ']' || c === '}') {
          if (d === 0) {
            bodyEnd = j;
            break;
          }
          d -= 1;
        } else if (c === ',' && d === 0) {
          bodyEnd = j;
          break;
        }
      }
    }
    for (const tok of bindings) {
      if (masked.slice(tok, tok + name.length) === name) {
        into.push({ tokenStart: tok, kind: 'variable', scopeStart: bodyStart, scopeEnd: bodyEnd });
      }
    }
    if (record) for (const k of keys) a.keyTokens.add(k);
  }
  // Closures.
  for (const m of masked.matchAll(/\|([^|]*)\|/g)) {
    if (m[1] === undefined) continue;
    const paramsStart = m.index + 1;
    const { bindings } = rsPatternTokens(masked, paramsStart, paramsStart + m[1].length);
    const [, blockEnd] = blockScope(a, m.index);
    for (const tok of bindings) {
      if (masked.slice(tok, tok + name.length) === name) {
        into.push({ tokenStart: tok, kind: 'parameter', scopeStart: m.index, scopeEnd: blockEnd });
      }
    }
  }
  // use trees.
  const parseUse = (text: string, offset: number, prefix: string[]): void => {
    for (const [s, e] of splitTopLevel(text, 0, text.length)) {
      const entry = text.slice(s, e);
      const braceAt = entry.indexOf('{');
      if (braceAt !== -1) {
        const head = entry
          .slice(0, braceAt)
          .split('::')
          .map((x) => x.trim())
          .filter(Boolean);
        const close = entry.lastIndexOf('}');
        parseUse(entry.slice(braceAt + 1, close), offset + s + braceAt + 1, [...prefix, ...head]);
        continue;
      }
      const aliasM = /\bas\s+([A-Za-z_][\w]*)\s*$/.exec(entry);
      const pathText = aliasM ? entry.slice(0, aliasM.index) : entry;
      const segs = pathText
        .split('::')
        .map((x) => x.trim())
        .filter(Boolean);
      if (!segs.length) continue;
      const last = segs[segs.length - 1];
      if (last === undefined) continue;
      const moduleSegs = [...prefix, ...segs.slice(0, -1)];
      const lastTok = offset + s + entry.lastIndexOf(last);
      if (last === '*') {
        if (record && resolvesToDef([...prefix, ...segs.slice(0, -1)])) a.globFrom = ctx.defFile;
        continue;
      }
      const alias = aliasM?.[1];
      const boundName = alias ?? (last === 'self' ? moduleSegs[moduleSegs.length - 1] : last);
      if (record && last === name) {
        a.specRefs.push({
          tokenStart: lastTok,
          from: resolvesToDef(moduleSegs) ? ctx.defFile : undefined,
        });
      }
      if (record && boundName) {
        a.moduleBindings.set(
          boundName,
          rsResolveSegs(
            [...moduleSegs, last === 'self' ? '' : last].filter(Boolean),
            fileModule,
            ctx.crateName,
          ).join('::'),
        );
      }
      if (boundName === name) {
        const tok = alias ? offset + s + entry.lastIndexOf(alias) : lastTok;
        into.push({
          tokenStart: tok,
          kind: 'import',
          scopeStart: 0,
          scopeEnd: a.text.length,
          ...(last === name && resolvesToDef(moduleSegs) ? { importFrom: ctx.defFile } : {}),
        });
      }
    }
  };
  for (const m of masked.matchAll(/\buse\s+([^;]+);/g)) {
    if (m[1] === undefined) continue;
    parseUse(m[1], m.index + m[0].indexOf(m[1]), []);
  }
  // macro_rules bodies are token templates, not code.
  if (record) {
    for (const m of masked.matchAll(/\bmacro_rules!\s*[A-Za-z_][\w]*\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const pair = a.braces.find((p) => p.open === open);
      if (pair) {
        for (const occ of a.occurrences) {
          if (occ.start > pair.open && occ.start < pair.close) a.macroTokens.add(occ.start);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Classification and planning
// ---------------------------------------------------------------------------

interface ClassifyCtx {
  symbol: string;
  defFile: string;
  defBinding: Binding;
  go?: GoContext | undefined;
  rs?: RsContext | undefined;
  allRels: Set<string>;
  /** Go package-level bindings merged from sibling files of the def's package. */
  packageBindings: Binding[];
}

function pyDottedChain(masked: string, pos: number): string[] {
  const segs: string[] = [];
  let i = pos;
  for (;;) {
    let j = i - 1;
    while (j >= 0 && /\s/.test(masked.charAt(j))) j -= 1;
    if (masked[j] !== '.') break;
    j -= 1;
    while (j >= 0 && /\s/.test(masked.charAt(j))) j -= 1;
    const end = j + 1;
    while (j >= 0 && /[\w]/.test(masked.charAt(j))) j -= 1;
    if (end === j + 1) break;
    segs.unshift(masked.slice(j + 1, end));
    i = j + 1;
  }
  return segs;
}

function rsPathPrefix(
  masked: string,
  pos: number,
): { segs: string[]; absolute: boolean } | undefined {
  let i = pos - 1;
  while (i >= 0 && /\s/.test(masked.charAt(i))) i -= 1;
  if (!(masked[i] === ':' && masked[i - 1] === ':')) return undefined;
  const segs: string[] = [];
  let absolute = false;
  let cur = i - 1;
  for (;;) {
    let j = cur - 1;
    while (j >= 0 && /\s/.test(masked.charAt(j))) j -= 1;
    const end = j + 1;
    while (j >= 0 && /[\w]/.test(masked.charAt(j))) j -= 1;
    if (end === j + 1) {
      absolute = true;
      break;
    }
    segs.unshift(masked.slice(j + 1, end));
    let k = j;
    while (k >= 0 && /\s/.test(masked.charAt(k))) k -= 1;
    if (masked[k] === ':' && masked[k - 1] === ':') {
      cur = k - 1;
      continue;
    }
    break;
  }
  return { segs, absolute };
}

function classifyFile(
  a: FileAnalysis,
  ctx: ClassifyCtx,
): { verified: Occurrence[]; skipped: SkippedRef[] } {
  const masked = a.masked.masked;
  const bindingByToken = new Map(a.bindings.map((b) => [b.tokenStart, b]));
  const specByToken = new Map(a.specRefs.map((s) => [s.tokenStart, s]));
  const verified: Occurrence[] = [];
  const skipped: SkippedRef[] = [];
  const skip = (occ: Occurrence, reason: string): void => {
    skipped.push({ file: a.rel, line: occ.line, reason });
  };
  const shadowReason = (b: Binding): string =>
    `shadowed by ${b.kind} at ${b.file ?? a.rel}:${b.line ?? lineAt(a.text, b.tokenStart)}`;
  const isDefBinding = (b: Binding): boolean =>
    b === ctx.defBinding ||
    b.isDef === true ||
    (a.rel === ctx.defFile && b.scopeId !== undefined && b.scopeId === ctx.defBinding.scopeId);
  const noBinding = (occ: Occurrence): void => {
    if (a.globFrom === ctx.defFile && !ctx.symbol.startsWith('_')) verified.push(occ);
    else if (a.rel === ctx.defFile) skip(occ, "outside the definition's scope");
    else skip(occ, `not imported from ${ctx.defFile}`);
  };

  const resolveBrace = (occ: Occurrence): void => {
    const pool = a.lang === 'go' ? [...a.bindings, ...ctx.packageBindings] : a.bindings;
    let best: Binding | undefined;
    for (const b of pool) {
      if (b.scopeStart <= occ.start && occ.start < b.scopeEnd) {
        if (!best || b.scopeEnd - b.scopeStart < best.scopeEnd - best.scopeStart) best = b;
      }
    }
    if (!best) {
      noBinding(occ);
      return;
    }
    if (isDefBinding(best) || best.importFrom === ctx.defFile) verified.push(occ);
    else skip(occ, shadowReason(best));
  };

  const resolvePy = (occ: Occurrence): void => {
    const chain = pyChain(a, occ.start);
    const inScope = (scopeId: number): Binding | undefined =>
      a.bindings.find(
        (b) => b.scopeId === scopeId && b.scopeStart <= occ.start && occ.start < b.scopeEnd,
      );
    for (const scope of chain) {
      if (scope.globals.has(ctx.symbol)) {
        const b = inScope(0);
        if (b && (isDefBinding(b) || b.importFrom === ctx.defFile)) verified.push(occ);
        else if (b) skip(occ, shadowReason(b));
        else noBinding(occ);
        return;
      }
      if (scope.nonlocals.has(ctx.symbol)) continue;
      const b = inScope(scope.id);
      if (b) {
        if (isDefBinding(b) || b.importFrom === ctx.defFile) verified.push(occ);
        else skip(occ, shadowReason(b));
        return;
      }
    }
    noBinding(occ);
  };

  for (const occ of a.occurrences) {
    if (occ.maskedKind) {
      skip(
        occ,
        occ.maskedKind === 'comment'
          ? 'in comment'
          : occ.maskedKind === 'regex'
            ? 'in regex literal'
            : 'in string literal',
      );
      continue;
    }
    const binding = bindingByToken.get(occ.start);
    if (binding) {
      if (isDefBinding(binding) || binding.importFrom === ctx.defFile) verified.push(occ);
      else skip(occ, 'different binding');
      continue;
    }
    const spec = specByToken.get(occ.start);
    if (spec) {
      if (spec.from === ctx.defFile) verified.push(occ);
      else skip(occ, 'different binding');
      continue;
    }
    if (a.aliasTokens.has(occ.start)) {
      skip(occ, 'export alias');
      continue;
    }
    if (a.keyTokens.has(occ.start)) {
      skip(occ, a.lang === 'go' ? 'field declaration' : 'property name');
      continue;
    }
    if (a.methodTokens.has(occ.start)) {
      skip(occ, 'method declaration');
      continue;
    }
    if (a.macroTokens.has(occ.start)) {
      skip(occ, 'inside macro definition');
      continue;
    }

    const prev = prevSig(masked, occ.start);
    const next = nextSig(masked, occ.start + ctx.symbol.length);
    const endPos = occ.start + ctx.symbol.length;

    if (a.lang === 'ts') {
      const memberBody = enclosingPair(a.braces, occ.start);
      const memberLevel = memberBody !== undefined && a.memberBodies.has(memberBody.open);
      if (memberLevel && (next === ':' || next === '=' || next === ';')) {
        skip(occ, 'property declaration');
        continue;
      }
      if (memberLevel && next === '(') {
        skip(occ, 'method declaration');
        continue;
      }
      if (prev === '.' && !masked.slice(0, occ.start).trimEnd().endsWith('...')) {
        const ns = identBefore(masked, occ.start);
        if (ns && a.moduleBindings.get(ns) === ctx.defFile) verified.push(occ);
        else skip(occ, 'property access');
        continue;
      }
      if (next === ':' && (prev === '{' || prev === ',' || prev === ';' || prev === '')) {
        skip(occ, 'property name');
        continue;
      }
      resolveBrace(occ);
      continue;
    }
    if (a.lang === 'py') {
      if (prev === '.') {
        const chain = pyDottedChain(masked, occ.start);
        const dotted = chain.join('.');
        const head = chain[0];
        const base = head ? a.moduleBindings.get(head) : undefined;
        const candidates = [dotted, ...(base ? [[base, ...chain.slice(1)].join('.')] : [])];
        const hit = candidates.some(
          (c) => pyResolveModule(a.rel, c, 0, ctx.allRels) === ctx.defFile,
        );
        if (hit) verified.push(occ);
        else skip(occ, 'property access');
        continue;
      }
      if (next === '=') {
        let eq = endPos;
        while (eq < masked.length && /\s/.test(masked.charAt(eq))) eq += 1;
        if (masked[eq + 1] !== '=' && (prev === '(' || prev === ',')) {
          skip(occ, 'keyword argument');
          continue;
        }
      }
      resolvePy(occ);
      continue;
    }
    if (a.lang === 'go') {
      if (prev === '.') {
        const pkg = identBefore(masked, occ.start);
        const path = pkg ? a.moduleBindings.get(pkg) : undefined;
        const hit =
          ctx.go !== undefined &&
          path !== undefined &&
          (path === ctx.go.defImportPath || path.endsWith(`/${ctx.go.defImportPath}`));
        if (hit) verified.push(occ);
        else skip(occ, 'property access');
        continue;
      }
      if (next === ':') {
        const lineStart = masked.slice(masked.lastIndexOf('\n', occ.start - 1) + 1, occ.start);
        if (prev === '{' || prev === ',' || lineStart.trim() === '') {
          skip(occ, 'field name');
          continue;
        }
      }
      resolveBrace(occ);
      continue;
    }
    // rs
    if (masked.startsWith('::', skipWs(masked, endPos, masked.length))) {
      skip(occ, 'path segment');
      continue;
    }
    const pathPrefix = rsPathPrefix(masked, occ.start);
    if (pathPrefix && ctx.rs) {
      const fileModule = rsModuleSegments(a.rel);
      const { segs } = pathPrefix;
      let resolved: string[] | undefined;
      const head = segs[0];
      const base = head ? a.moduleBindings.get(head) : undefined;
      if (base !== undefined) {
        resolved = [...base.split('::').filter(Boolean), ...segs.slice(1)];
      } else if (pathPrefix.absolute || segs.length) {
        resolved = rsResolveSegs(segs, fileModule, ctx.rs.crateName);
        if (!rsSegsEqual(resolved, ctx.rs.defModule)) {
          const kw = ['crate', 'self', 'super', ctx.rs.crateName].includes(segs[0]);
          if (!kw && !pathPrefix.absolute) resolved = [...fileModule, ...segs];
        }
      }
      if (resolved && rsSegsEqual(resolved, ctx.rs.defModule)) verified.push(occ);
      else skip(occ, 'path segment');
      continue;
    }
    if (prev === '.') {
      skip(occ, 'property access');
      continue;
    }
    if (next === ':') {
      let colon = endPos;
      while (colon < masked.length && /\s/.test(masked.charAt(colon))) colon += 1;
      if (masked[colon + 1] !== ':' && (prev === '{' || prev === ',')) {
        skip(occ, 'field name');
        continue;
      }
    }
    resolveBrace(occ);
  }
  return { verified, skipped };
}

function collisionDetails(
  files: RepoFiles,
  ctx: ClassifyCtx,
  verifiedByFile: Map<string, Occurrence[]>,
  packageNewBindings: Binding[],
): string[] {
  const details: string[] = [];
  const defA = files.analyses.get(ctx.defFile);
  if (!defA) return details;
  const defB = ctx.defBinding;
  const sameScope = (x: Binding, y: Binding): boolean =>
    x.scopeStart === y.scopeStart && x.scopeEnd === y.scopeEnd && x.scopeId === y.scopeId;
  const innermostNew = (a: FileAnalysis, pos: number): Binding | undefined => {
    let best: Binding | undefined;
    for (const nb of a.newBindings) {
      if (nb.scopeStart <= pos && pos < nb.scopeEnd) {
        if (!best || nb.scopeEnd - nb.scopeStart < best.scopeEnd - best.scopeStart) best = nb;
      }
    }
    return best;
  };
  for (const nb of defA.newBindings) {
    if (sameScope(nb, defB)) {
      details.push(
        `${ctx.defFile}:${lineAt(defA.text, nb.tokenStart)} already binds the new name in the definition's scope`,
      );
    }
  }
  for (const nb of packageNewBindings) {
    details.push(`${nb.file}:${nb.line} already binds the new name in the definition's package`);
  }
  for (const occ of verifiedByFile.get(ctx.defFile) ?? []) {
    const nb = innermostNew(defA, occ.start);
    if (
      nb &&
      !sameScope(nb, defB) &&
      nb.scopeStart >= defB.scopeStart &&
      nb.scopeEnd <= defB.scopeEnd
    ) {
      details.push(
        `${ctx.defFile}:${lineAt(defA.text, nb.tokenStart)} binds the new name around the reference at line ${occ.line}; renaming would capture it`,
      );
    }
  }
  for (const [rel, occs] of verifiedByFile) {
    if (rel === ctx.defFile) continue;
    const a = files.analyses.get(rel);
    if (!a) continue;
    const isModuleLevel = (nb: Binding): boolean =>
      (nb.scopeStart === 0 && nb.scopeEnd === a.text.length) || nb.scopeId === 0;
    for (const nb of a.newBindings) {
      if (isModuleLevel(nb)) {
        details.push(
          `${rel}:${lineAt(a.text, nb.tokenStart)} already binds the new name at module level`,
        );
      }
    }
    for (const occ of occs) {
      const nb = innermostNew(a, occ.start);
      if (nb && !isModuleLevel(nb)) {
        details.push(
          `${rel}:${lineAt(a.text, nb.tokenStart)} binds the new name around the reference at line ${occ.line}; renaming would capture it`,
        );
      }
    }
  }
  return [...new Set(details)].slice(0, 10);
}

const MAX_RENAME_FILES = 100;
const MAX_RENAME_REFS = 2000;

export async function planHeuristicRename(
  ctx: ToolContext,
  symbol: string,
  newName: string,
  pathScope?: string,
): Promise<RenameOutcome> {
  const root = ctx.jail.resolve('.', 'read');
  const { defs, suggestions } = await findHeuristicDefs(root, symbol, pathScope);
  if (!defs.length) return { kind: 'missing', suggestions };
  if (defs.length > 1) {
    return {
      kind: 'ambiguous',
      candidates: defs.map((d) => ({ file: d.file, line: d.line, text: d.text })),
    };
  }
  const def = defs[0];
  if (!def) return { kind: 'missing', suggestions };
  const lang = langOf(def.file);
  if (!lang) {
    return {
      kind: 'refused',
      reason: `heuristic rename does not support ${def.file}`,
      details: [],
    };
  }
  if (def.kind === 'method') {
    return {
      kind: 'refused',
      reason:
        'heuristic rename does not rename methods: overrides and interface implementations cannot be verified without a language service',
      details: [`${def.file}:${def.line}  ${def.text}`],
    };
  }
  if (keywordsFor(lang).has(newName)) {
    return { kind: 'refused', reason: `'${newName}' is a ${lang} keyword`, details: [] };
  }
  if (lang !== 'ts' && newName.includes('$')) {
    return {
      kind: 'refused',
      reason: `'${newName}' is not a valid ${lang} identifier`,
      details: [],
    };
  }

  const files = await collectFiles(ctx, symbol);
  if (files.unverifiable.length) {
    return {
      kind: 'refused',
      reason:
        'some files containing the name are too large or beyond the analysis cap to verify; renaming could silently miss a reference',
      details: files.unverifiable.slice(0, 10),
    };
  }
  const defA = files.analyses.get(def.file);
  if (!defA) {
    return {
      kind: 'refused',
      reason: `${def.file} could not be analyzed (too large or unreadable)`,
      details: [],
    };
  }

  let goCtx: GoContext | undefined;
  let rsCtx: RsContext | undefined;
  if (lang === 'go') {
    const goMod = await readFile(join(root, 'go.mod'), 'utf8').catch(() => undefined);
    const modulePath = goMod ? /^\s*module\s+(\S+)/m.exec(goMod)?.[1] : undefined;
    const defDir = dirname(def.file);
    goCtx = {
      defFile: def.file,
      defDir,
      defPackage: '',
      defImportPath: modulePath
        ? defDir === '.'
          ? modulePath
          : `${modulePath}/${defDir}`
        : defDir,
      modulePath,
    };
  }
  if (lang === 'rs') {
    const cargo = await readFile(join(root, 'Cargo.toml'), 'utf8').catch(() => undefined);
    const crateName = cargo
      ? /\[package\][\s\S]*?name\s*=\s*"([^"]+)"/.exec(cargo)?.[1]?.replace(/-/g, '_')
      : undefined;
    rsCtx = { defFile: def.file, defModule: rsModuleSegments(def.file), crateName };
  }
  const fallbackGo: GoContext = {
    defFile: def.file,
    defDir: '',
    defPackage: '',
    defImportPath: '',
  };
  const fallbackRs: RsContext = { defFile: def.file, defModule: [] };
  const extract = (a: FileAnalysis, name: string, into: Binding[], record: boolean): void => {
    if (a.lang === 'ts') extractTs(a, name, files.allRels, into);
    else if (a.lang === 'py') extractPy(a, name, files.allRels, into, record);
    else if (a.lang === 'go') extractGo(a, name, goCtx ?? fallbackGo, into, record);
    else extractRs(a, name, rsCtx ?? fallbackRs, into, record);
  };

  extract(defA, symbol, defA.bindings, true);
  const methodRefusal = {
    kind: 'refused' as const,
    reason:
      'heuristic rename does not rename methods: overrides and interface implementations cannot be verified without a language service',
    details: [`${def.file}:${def.line}  ${def.text}`],
  };
  if ([...defA.methodTokens].some((tok) => lineAt(defA.text, tok) === def.line)) {
    return methodRefusal;
  }
  const defBinding = defA.bindings
    .filter((b) => lineAt(defA.text, b.tokenStart) === def.line)
    .sort(
      (x, y) =>
        (x.kind === 'parameter' ? 1 : 0) - (y.kind === 'parameter' ? 1 : 0) ||
        x.tokenStart - y.tokenStart,
    )[0];
  if (!defBinding) {
    return {
      kind: 'refused',
      reason: `could not verify the definition site at ${def.file}:${def.line}`,
      details: [],
    };
  }
  if (lang === 'py' && defA.pyScopes[defBinding.scopeId ?? 0]?.kind === 'class') {
    return methodRefusal;
  }

  for (const a of files.analyses.values()) {
    if (a !== defA) extract(a, symbol, a.bindings, true);
    extract(a, newName, a.newBindings, false);
  }

  const packageBindings: Binding[] = [];
  const packageNewBindings: Binding[] = [];
  if (goCtx) {
    goCtx.defPackage = defA.goPackage ?? '';
    for (const a of files.analyses.values()) {
      if (a.lang === 'go' && a.goDir === goCtx.defDir && a.goPackage === goCtx.defPackage) {
        for (const b of a.bindings) {
          if (b.packageLevel) {
            packageBindings.push({
              ...b,
              scopeStart: 0,
              scopeEnd: Number.MAX_SAFE_INTEGER,
              file: a.rel,
              line: lineAt(a.text, b.tokenStart),
              isDef: b === defBinding,
            });
          }
        }
        if (a.rel === def.file) continue;
        for (const b of a.newBindings) {
          if (b.packageLevel) {
            packageNewBindings.push({ ...b, file: a.rel, line: lineAt(a.text, b.tokenStart) });
          }
        }
      }
    }
  }

  const cctx: ClassifyCtx = {
    symbol,
    defFile: def.file,
    defBinding,
    go: goCtx,
    rs: rsCtx,
    allRels: files.allRels,
    packageBindings,
  };
  const verifiedByFile = new Map<string, Occurrence[]>();
  const skipped: SkippedRef[] = [];
  for (const a of files.analyses.values()) {
    const r = classifyFile(a, cctx);
    if (r.verified.length) verifiedByFile.set(a.rel, r.verified);
    skipped.push(...r.skipped);
  }

  if (goCtx && /^[A-Z]/.test(symbol) !== /^[A-Z]/.test(newName)) {
    const external = [...verifiedByFile.keys()].some((rel) => {
      const a = files.analyses.get(rel);
      if (!a) return false;
      return !(a.goDir === goCtx.defDir && a.goPackage === goCtx.defPackage);
    });
    if (external) {
      return {
        kind: 'refused',
        reason: `renaming '${symbol}' to '${newName}' changes its exportedness while other packages reference it`,
        details: [],
      };
    }
  }

  const collisions = collisionDetails(files, cctx, verifiedByFile, packageNewBindings);
  if (collisions.length) {
    return {
      kind: 'refused',
      reason: `'${newName}' collides with an existing binding`,
      details: collisions,
    };
  }

  const planFiles: FileRenamePlan[] = [];
  let totalRefs = 0;
  for (const [rel, occs] of verifiedByFile) {
    const a = files.analyses.get(rel);
    if (!a) continue;
    let after = a.text;
    for (const occ of [...occs].sort((x, y) => y.start - x.start)) {
      after = after.slice(0, occ.start) + newName + after.slice(occ.start + symbol.length);
    }
    totalRefs += occs.length;
    planFiles.push({
      rel,
      abs: a.abs,
      before: a.text,
      after,
      refCount: occs.length,
      isDef: rel === def.file,
    });
  }
  if (!planFiles.some((f) => f.isDef)) {
    return {
      kind: 'refused',
      reason: 'the definition itself could not be verified as renameable',
      details: [],
    };
  }
  if (planFiles.length > MAX_RENAME_FILES || totalRefs > MAX_RENAME_REFS) {
    return {
      kind: 'refused',
      reason: `rename set too large (${planFiles.length} files, ${totalRefs} references); scope it with path or rename in stages`,
      details: [],
    };
  }
  planFiles.sort((x, y) => (x.isDef === y.isDef ? (x.rel < y.rel ? -1 : 1) : x.isDef ? -1 : 1));
  skipped.sort((x, y) => (x.file === y.file ? x.line - y.line : x.file < y.file ? -1 : 1));
  return {
    kind: 'plan',
    engine: 'heuristic',
    defFile: def.file,
    defLine: def.line,
    defKind: def.kind,
    files: planFiles,
    skipped,
  };
}
