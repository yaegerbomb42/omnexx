import { readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { isSecretPath } from '../security/paths.js';
import { walk } from './did-you-mean.js';
import { SKIP_DIRS } from './search.js';
import { refuse, type MovePlan, type MoveRequest, type PlannedFile } from './move-types.js';

/**
 * move_symbol for Python: line/indent analysis over a string-and-comment-masked copy of
 * each file (f-string interpolations stay visible). Only provable shapes are rewritten —
 * star imports, module-attribute access and computed `__all__` refuse with reasons.
 * Validation is syntax-level (the orchestrator runs the Python AST gate per file).
 */

const MAX_FILES = 3_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_IMPORTERS = 100;

const KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
  'match',
  'case',
]);

const BUILTINS = new Set([
  'abs',
  'all',
  'any',
  'ascii',
  'bin',
  'bool',
  'breakpoint',
  'bytearray',
  'bytes',
  'callable',
  'chr',
  'classmethod',
  'compile',
  'complex',
  'delattr',
  'dict',
  'dir',
  'divmod',
  'enumerate',
  'eval',
  'exec',
  'filter',
  'float',
  'format',
  'frozenset',
  'getattr',
  'globals',
  'hasattr',
  'hash',
  'help',
  'hex',
  'id',
  'input',
  'int',
  'isinstance',
  'issubclass',
  'iter',
  'len',
  'list',
  'locals',
  'map',
  'max',
  'memoryview',
  'min',
  'next',
  'object',
  'oct',
  'open',
  'ord',
  'pow',
  'print',
  'property',
  'range',
  'repr',
  'reversed',
  'round',
  'set',
  'setattr',
  'slice',
  'sorted',
  'staticmethod',
  'str',
  'sum',
  'super',
  'tuple',
  'type',
  'vars',
  'zip',
  'ArithmeticError',
  'AssertionError',
  'AttributeError',
  'BaseException',
  'BufferError',
  'BytesWarning',
  'DeprecationWarning',
  'EOFError',
  'Exception',
  'FileNotFoundError',
  'FloatingPointError',
  'FutureWarning',
  'GeneratorExit',
  'IOError',
  'ImportError',
  'IndentationError',
  'IndexError',
  'KeyError',
  'KeyboardInterrupt',
  'LookupError',
  'MemoryError',
  'NameError',
  'NotImplementedError',
  'OSError',
  'OverflowError',
  'PendingDeprecationWarning',
  'RecursionError',
  'ReferenceError',
  'ResourceWarning',
  'RuntimeError',
  'RuntimeWarning',
  'StopAsyncIteration',
  'StopIteration',
  'SyntaxError',
  'SyntaxWarning',
  'SystemError',
  'SystemExit',
  'TabError',
  'TimeoutError',
  'TypeError',
  'UnicodeDecodeError',
  'UnicodeEncodeError',
  'UnicodeError',
  'UnicodeTranslateError',
  'UserWarning',
  'ValueError',
  'Warning',
  'ZeroDivisionError',
]);

/**
 * Blank out string contents and comments (same length, newlines kept) so identifier
 * scans see code only. F-string interpolations stay visible as code.
 */
export function maskPython(text: string): string {
  const out = text.split('');
  const n = text.length;
  const blank = (a: number, b: number): void => {
    for (let k = a; k < b && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const ch = text[i] ?? '';
    if (ch === '#') {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let p = i - 1;
      let prefix = '';
      while (p >= 0 && /[rbfuRBFU]/.test(text[p] ?? '') && prefix.length < 2) {
        prefix = (text[p] ?? '') + prefix;
        p--;
      }
      const wordBefore = p >= 0 && /[A-Za-z0-9_]/.test(text[p] ?? '');
      if (!wordBefore) {
        const raw = /[rR]/.test(prefix);
        const fstring = /[fF]/.test(prefix);
        const triple = text.startsWith(ch.repeat(3), i);
        const quote = triple ? ch.repeat(3) : ch;
        const start = i - prefix.length;
        let j = i + quote.length;
        if (!fstring) {
          while (j < n) {
            if (!raw && text[j] === '\\') {
              j += 2;
              continue;
            }
            if (text.startsWith(quote, j)) {
              j += quote.length;
              break;
            }
            if (!triple && text[j] === '\n') break;
            j++;
          }
          blank(start, j);
          i = j;
          continue;
        }
        let segStart = start;
        let depth = 0;
        while (j < n) {
          const c = text[j] ?? '';
          if (depth === 0) {
            if (!raw && c === '\\') {
              j += 2;
              continue;
            }
            if (text.startsWith(quote, j)) {
              j += quote.length;
              break;
            }
            if (c === '{' && text[j + 1] === '{') {
              j += 2;
              continue;
            }
            if (c === '}') {
              j += text[j + 1] === '}' ? 2 : 1;
              continue;
            }
            if (c === '{') {
              blank(segStart, j);
              depth = 1;
              j++;
              segStart = j;
              continue;
            }
            if (!triple && c === '\n') break;
            j++;
          } else {
            if (c === '"' || c === "'") {
              const q2 = text.startsWith(c.repeat(3), j) ? c.repeat(3) : c;
              let k = j + q2.length;
              while (k < n) {
                if (text[k] === '\\') {
                  k += 2;
                  continue;
                }
                if (text.startsWith(q2, k)) {
                  k += q2.length;
                  break;
                }
                if (q2.length === 1 && text[k] === '\n') break;
                k++;
              }
              blank(j, k);
              j = k;
              continue;
            }
            if (c === '{') depth++;
            else if (c === '}') {
              depth--;
              if (depth === 0) segStart = j + 1;
            }
            j++;
          }
        }
        blank(segStart, Math.min(j, n));
        i = j;
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

/** Bracket depth change of a masked line. */
function depthDelta(line: string): number {
  let d = 0;
  for (const ch of line) {
    if (ch === '(' || ch === '[' || ch === '{') d++;
    else if (ch === ')' || ch === ']' || ch === '}') d--;
  }
  return d;
}

/** Last line index (0-based) of the logical line starting at `start`. */
function logicalEnd(lines: readonly string[], masked: readonly string[], start: number): number {
  let depth = 0;
  let i = start;
  for (;;) {
    depth += depthDelta(masked[i] ?? '');
    const cont = (lines[i] ?? '').trimEnd().endsWith('\\');
    if (depth <= 0 && !cont) return i;
    i++;
    if (i >= lines.length) return lines.length - 1;
  }
}

/** Last line of an indentation block whose header is at `start` (0-based). */
function indentEnd(lines: readonly string[], start: number): number {
  const base = indentOf(lines[start] ?? '');
  let end = start;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (!l.trim()) continue;
    if (indentOf(l) <= base) break;
    end = i;
  }
  return end;
}

interface PyStatement {
  start: number; // 0-based first line (decorators included)
  end: number; // 0-based last line
  kind: 'def' | 'class' | 'assign' | 'import' | 'from' | 'other';
  name?: string;
  /** Assignment that cannot move alone (tuple unpacking, bare annotation). */
  complex?: string;
}

interface PyFile {
  abs: string;
  rel: string;
  text: string;
  masked: string;
  lines: string[];
  maskedLines: string[];
  statements: PyStatement[];
  /** Dotted module name, e.g. 'pkg.util'; '' for a root __init__.py. */
  module: string;
  /** Package parts of the directory containing the file. */
  packageParts: string[];
}

function moduleParts(rel: string): string[] {
  const parts = rel.replace(/\.py$/, '').split('/');
  if (parts[parts.length - 1] === '__init__') parts.pop();
  return parts;
}

function parsePyFile(abs: string, rel: string, text: string): PyFile {
  const masked = maskPython(text);
  const lines = text.split('\n');
  const maskedLines = masked.split('\n');
  const statements: PyStatement[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim() || indentOf(line) > 0) {
      i++;
      continue;
    }
    const start = i;
    // Decorators belong to the def/class that follows.
    let head = i;
    while ((maskedLines[head] ?? '').trimStart().startsWith('@')) {
      head = logicalEnd(lines, maskedLines, head) + 1;
      if (head >= lines.length) break;
    }
    const headLine = maskedLines[head] ?? '';
    const defM = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(headLine);
    const classM = /^class\s+([A-Za-z_]\w*)/.exec(headLine);
    if (defM || classM) {
      const end = indentEnd(lines, head);
      statements.push({
        start,
        end,
        kind: defM ? 'def' : 'class',
        name: (defM ?? classM)?.[1] ?? '',
      });
      i = end + 1;
      continue;
    }
    const end = logicalEnd(lines, maskedLines, head);
    const logical = maskedLines.slice(head, end + 1).join('\n');
    if (/^import\s/.test(headLine)) statements.push({ start, end, kind: 'import' });
    else if (/^from\s/.test(headLine)) statements.push({ start, end, kind: 'from' });
    else {
      const assignM = /^([A-Za-z_]\w*)\s*(?::[^=]*)?=(?!=)/.exec(logical);
      const bareAnnot = /^([A-Za-z_]\w*)\s*:[^=]*$/.exec(logical.trim());
      if (assignM) {
        const eqAt = logical.indexOf('=');
        const lhs = logical.slice(0, eqAt);
        const complex =
          depthDelta(lhs) === 0 && lhs.includes(',') ? 'bound by a tuple assignment' : undefined;
        statements.push({
          start,
          end,
          kind: 'assign',
          name: assignM[1] ?? '',
          ...(complex ? { complex } : {}),
        });
      } else if (bareAnnot) {
        statements.push({
          start,
          end,
          kind: 'assign',
          name: bareAnnot[1] ?? '',
          complex: 'a bare annotation with no value',
        });
      } else {
        statements.push({ start, end, kind: 'other' });
      }
    }
    i = end + 1;
  }
  const parts = moduleParts(rel);
  return {
    abs,
    rel,
    text,
    masked,
    lines,
    maskedLines,
    statements,
    module: parts.join('.'),
    packageParts: rel.endsWith('__init__.py') ? parts : parts.slice(0, -1),
  };
}

interface PyImportEntry {
  imported: string; // name or '*'
  local: string;
}

interface PyImport {
  stmt: PyStatement;
  kind: 'import' | 'from';
  /** Resolved absolute dotted module ('' when unresolvable). */
  module: string;
  /** Module expression as written ('.util', 'pkg.util', '.'). */
  rawExpr: string;
  /** Original relative-import level (0 = absolute). */
  level: number;
  entries: PyImportEntry[];
  /** For `import a.b.c`: the bound chain ('a.b.c' or the alias). */
  chain?: string;
}

function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Resolve a from-import's module against the importing file's package. */
function resolveFromModule(file: PyFile, level: number, mod: string): string {
  if (level === 0) return mod;
  const pkg = file.packageParts;
  if (level - 1 > pkg.length) return '';
  const base = pkg.slice(0, pkg.length - (level - 1));
  return [...base, ...(mod ? mod.split('.') : [])].join('.');
}

function parseImports(file: PyFile): PyImport[] {
  const out: PyImport[] = [];
  for (const stmt of file.statements) {
    if (stmt.kind !== 'import' && stmt.kind !== 'from') continue;
    const logical = file.maskedLines.slice(stmt.start, stmt.end + 1).join(' ');
    if (stmt.kind === 'import') {
      const body = logical.replace(/^import\s+/, '');
      for (const part of splitTopLevel(body)) {
        const m = /^([\w.]+)(?:\s+as\s+(\w+))?$/.exec(part);
        if (!m) continue;
        const mod = m[1] ?? '';
        const alias = m[2];
        out.push({
          stmt,
          kind: 'import',
          module: mod,
          rawExpr: mod,
          level: 0,
          entries: [{ imported: mod, local: alias ?? mod.split('.')[0] ?? mod }],
          chain: alias ?? mod,
        });
      }
    } else {
      const m = /^from\s+(\.*)([\w.]*)\s+import\s+(.+)$/.exec(logical);
      if (!m) continue;
      const level = (m[1] ?? '').length;
      const mod = m[2] ?? '';
      const body = (m[3] ?? '').replace(/^\((.*)\)$/, '$1');
      const entries: PyImportEntry[] = [];
      for (const part of splitTopLevel(body)) {
        if (part === '*') {
          entries.push({ imported: '*', local: '*' });
          continue;
        }
        const em = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(part);
        if (em) entries.push({ imported: em[1] ?? '', local: em[2] ?? em[1] ?? '' });
      }
      out.push({
        stmt,
        kind: 'from',
        module: resolveFromModule(file, level, mod),
        rawExpr: (m[1] ?? '') + mod,
        level,
        entries,
      });
    }
  }
  return out;
}

/** Import bindings of a file by local name. */
function importBindingsPy(file: PyFile): Map<string, { imp: PyImport; entry: PyImportEntry }> {
  const out = new Map<string, { imp: PyImport; entry: PyImportEntry }>();
  for (const imp of parseImports(file))
    for (const entry of imp.entries)
      if (entry.imported !== '*') out.set(entry.local, { imp, entry });
  return out;
}

/** Relative module expression from a package to a module, preserving relative style. */
function relativeExpr(packageParts: readonly string[], module: string): string {
  const modParts = module ? module.split('.') : [];
  let common = 0;
  while (
    common < packageParts.length &&
    common < modParts.length &&
    packageParts[common] === modParts[common]
  )
    common++;
  const level = packageParts.length - common + 1;
  return '.'.repeat(level) + modParts.slice(common).join('.');
}

interface PyScan {
  refs: Set<string>;
  locals: Set<string>;
  globalsDeclared: Set<string>;
}

/** Referenced names and locally declared names inside a masked span of Python. */
function scanPySpan(maskedSpan: string, defParams: readonly string[]): PyScan {
  const locals = new Set<string>(defParams);
  const globalsDeclared = new Set<string>();
  const addIdents = (text: string): void => {
    for (const m of text.matchAll(/[A-Za-z_]\w*/g)) locals.add(m[0]);
  };
  for (const m of maskedSpan.matchAll(/^[ \t]*([A-Za-z_]\w*)\s*(?::[^=\n]*)?=(?!=)/gm))
    locals.add(m[1] ?? '');
  for (const m of maskedSpan.matchAll(
    /^[ \t]*([A-Za-z_]\w*)\s*(?:\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<=|>>=|\*\*=|\/\/=)/gm,
  ))
    locals.add(m[1] ?? '');
  for (const m of maskedSpan.matchAll(/^[ \t]*([\w,\s()]+?)\s*=(?!=)/gm)) {
    const lhs = m[1] ?? '';
    if (/^[\w,\s()]+$/.test(lhs) && lhs.includes(',')) addIdents(lhs);
  }
  for (const m of maskedSpan.matchAll(/\bfor\s+([\w,\s()]+?)\s+in\b/g)) addIdents(m[1] ?? '');
  for (const m of maskedSpan.matchAll(/\bas\s+([A-Za-z_]\w*)/g)) locals.add(m[1] ?? '');
  for (const m of maskedSpan.matchAll(/([A-Za-z_]\w*)\s*:=/g)) locals.add(m[1] ?? '');
  for (const m of maskedSpan.matchAll(/^[ \t]*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm))
    locals.add(m[1] ?? '');
  for (const m of maskedSpan.matchAll(/^[ \t]*class\s+([A-Za-z_]\w*)/gm)) locals.add(m[1] ?? '');
  for (const m of maskedSpan.matchAll(/\blambda\s*([^:\n]*):/g)) {
    for (const part of splitTopLevel(m[1] ?? '')) {
      const name = /^\s*\*{0,2}\s*([A-Za-z_]\w*)/.exec(part)?.[1];
      if (name) locals.add(name);
    }
  }
  for (const m of maskedSpan.matchAll(/\b(?:global|nonlocal)\s+([\w,\s]+)/g)) {
    for (const n of (m[1] ?? '').split(',')) {
      const name = n.trim();
      if (name) globalsDeclared.add(name);
    }
  }
  // Imports inside the span bind locals too.
  for (const m of maskedSpan.matchAll(/^[ \t]*import\s+(.+)$/gm)) {
    for (const part of splitTopLevel(m[1] ?? '')) {
      const im = /^([\w.]+)(?:\s+as\s+(\w+))?$/.exec(part);
      if (im) locals.add(im[2] ?? (im[1] ?? '').split('.')[0] ?? '');
    }
  }
  for (const m of maskedSpan.matchAll(/^[ \t]*from\s+\.*[\w.]*\s+import\s+(.+)$/gm)) {
    const body = (m[1] ?? '').replace(/^\((.*)\)$/, '$1');
    for (const part of splitTopLevel(body)) {
      const em = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(part);
      if (em) locals.add(em[2] ?? em[1] ?? '');
    }
  }

  const refs = new Set<string>();
  for (const m of maskedSpan.matchAll(/[A-Za-z_]\w*/g)) {
    const name = m[0];
    if (KEYWORDS.has(name)) continue;
    const at = m.index;
    // Attribute name: previous non-space char is '.'
    let b = at - 1;
    while (b >= 0 && maskedSpan[b] === ' ') b--;
    if (maskedSpan[b] === '.') continue;
    // Keyword-argument name: followed by '=' (not '==') after '(' or ','
    let a = at + name.length;
    while (a < maskedSpan.length && maskedSpan[a] === ' ') a++;
    if (
      maskedSpan[a] === '=' &&
      maskedSpan[a + 1] !== '=' &&
      (maskedSpan[b] === '(' || maskedSpan[b] === ',')
    )
      continue;
    refs.add(name);
  }
  return { refs, locals, globalsDeclared };
}

/** Parameter names of a def whose masked logical lines start at `head`. */
function defParams(file: PyFile, head: number): string[] {
  const logical = file.maskedLines
    .slice(head, logicalEnd(file.lines, file.maskedLines, head) + 1)
    .join('\n');
  const open = logical.indexOf('(');
  if (open < 0) return [];
  let depth = 0;
  let close = -1;
  for (let i = open; i < logical.length; i++) {
    if (logical[i] === '(') depth++;
    else if (logical[i] === ')') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [];
  const out: string[] = [];
  for (const part of splitTopLevel(logical.slice(open + 1, close))) {
    const name = /^\s*\*{0,2}\s*([A-Za-z_]\w*)/.exec(part)?.[1];
    if (name) out.push(name);
  }
  return out;
}

/** True when `name` is referenced (not merely an attribute/kwarg) in masked text. */
function pyNameUsed(masked: string, name: string): boolean {
  const re = new RegExp(`\\b${name}\\b`, 'g');
  for (const m of masked.matchAll(re)) {
    let b = m.index - 1;
    while (b >= 0 && masked[b] === ' ') b--;
    if (masked[b] === '.') continue;
    let a = m.index + name.length;
    while (a < masked.length && masked[a] === ' ') a++;
    if (masked[a] === '=' && masked[a + 1] !== '=' && (masked[b] === '(' || masked[b] === ','))
      continue;
    return true;
  }
  return false;
}

interface LineEdit {
  start: number; // 0-based first line replaced
  end: number; // 0-based last line replaced (inclusive); end < start = pure insertion at start
  lines: string[];
}

function applyLineEdits(lines: readonly string[], edits: readonly LineEdit[]): string[] | null {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  const out = [...lines];
  let minStart = Infinity;
  for (const e of sorted) {
    if (e.end >= minStart) return null;
    minStart = e.start;
    out.splice(e.start, Math.max(0, e.end - e.start + 1), ...e.lines);
  }
  return out;
}

const entryText = (e: PyImportEntry): string =>
  e.imported === e.local ? e.local : `${e.imported} as ${e.local}`;

function fromImportLines(expr: string, entries: readonly PyImportEntry[]): string[] {
  const body = entries.map(entryText).join(', ');
  const single = `from ${expr} import ${body}`;
  if (single.length <= 100) return [single];
  return [`from ${expr} import (`, ...entries.map((e) => `    ${entryText(e)},`), ')'];
}

/** Line index after which new import lines go (last import, else docstring/future, else 0). */
function importInsertLine(file: PyFile): number {
  let at = 0;
  for (const stmt of file.statements) {
    if (stmt.kind === 'import' || stmt.kind === 'from') at = stmt.end + 1;
  }
  if (at > 0) return at;
  // No imports: skip a module docstring.
  const first = file.lines.findIndex((l) => l.trim() !== '');
  if (first >= 0) {
    const t = (file.lines[first] ?? '').trimStart();
    const q = t.startsWith('"""') ? '"""' : t.startsWith("'''") ? "'''" : null;
    if (q) {
      for (let i = first; i < file.lines.length; i++) {
        const l = file.lines[i] ?? '';
        if (i > first && l.includes(q)) return i + 1;
        if (i === first && l.includes(q, 3)) return i + 1;
      }
    }
    if (/^["']/.test(t)) return first + 1;
  }
  return 0;
}

interface PyDep {
  name: string;
  fromSource?: boolean;
  fromModule?: { imp: PyImport; entry: PyImportEntry };
}

interface PyContext {
  root: string;
  req: MoveRequest;
  source: PyFile;
  target: PyFile | null;
  stmt: PyStatement;
  spanStart: number;
  movedLines: string[];
  deps: PyDep[];
  moduleFiles: Map<string, string[]>; // dotted module -> abs paths
}

function analyzePyDeps(ctx: PyContext, scan: PyScan): PyDep[] | { refusal: string } {
  const { req, source, target } = ctx;
  const sourceTop = new Map<string, PyStatement>();
  for (const s of source.statements)
    if (s.name && (s.kind === 'def' || s.kind === 'class' || s.kind === 'assign'))
      sourceTop.set(s.name, s);
  const sourceImports = importBindingsPy(source);
  const targetTop = new Set<string>();
  if (target) for (const s of target.statements) if (s.name) targetTop.add(s.name);
  const targetImports = target ? importBindingsPy(target) : new Map();
  const hasStar = parseImports(source).some((i) => i.entries.some((e) => e.imported === '*'));
  const deps: PyDep[] = [];
  for (const name of scan.refs) {
    if (name === req.symbol) continue;
    if (scan.globalsDeclared.has(name))
      return {
        refusal: `${req.symbol} declares ${name} global/nonlocal; move_symbol cannot prove the move`,
      };
    if (scan.locals.has(name)) {
      if (sourceTop.has(name) || sourceImports.has(name))
        return {
          refusal: `${req.symbol} both assigns and references ${name}, which also exists at ${req.from} top level; rename the local one first`,
        };
      continue;
    }
    if (sourceTop.has(name)) {
      if (targetTop.has(name) || targetImports.has(name))
        return {
          refusal: `${req.to} already defines or imports ${name}, which ${req.symbol} needs from ${req.from}`,
        };
      deps.push({ name, fromSource: true });
      continue;
    }
    const binding = sourceImports.get(name);
    if (binding) {
      deps.push({ name, fromModule: binding });
      continue;
    }
    if (targetTop.has(name) || targetImports.has(name))
      return {
        refusal: `${req.symbol} references ${name}, undeclared in ${req.from} but defined in ${req.to}; moving would silently rebind it`,
      };
    if (hasStar && !BUILTINS.has(name))
      return {
        refusal: `${req.symbol} references ${name}, which may come from a star import in ${req.from}; import it by name first`,
      };
  }
  return deps;
}

/** Import edits the target needs for the moved code's dependencies. */
function pyDepImports(ctx: PyContext): { edits: LineEdit[]; added: string[]; newLines: string[] } {
  const { req, target } = ctx;
  const targetPkg = target ? target.packageParts : moduleParts(req.to).slice(0, -1);
  const edits: LineEdit[] = [];
  const newLines: string[] = [];
  const added: string[] = [];
  const targetImports = target ? parseImports(target) : [];
  const satisfied = (module: string, imported: string, local: string): boolean =>
    targetImports.some(
      (i) =>
        i.module === module && i.entries.some((e) => e.imported === imported && e.local === local),
    );
  const addFromImport = (module: string, expr: string, entries: PyImportEntry[]): void => {
    const missing = entries.filter((e) => !satisfied(module, e.imported, e.local));
    if (!missing.length) return;
    const host = targetImports.find((i) => i.kind === 'from' && i.module === module);
    if (host && target) {
      const merged = [...host.entries, ...missing];
      edits.push({
        start: host.stmt.start,
        end: host.stmt.end,
        lines: fromImportLines(host.rawExpr, merged),
      });
    } else {
      newLines.push(...fromImportLines(expr, missing));
    }
    added.push(...missing.map((e) => e.local));
  };

  const fromSource = ctx.deps.filter((d) => d.fromSource);
  if (fromSource.length)
    addFromImport(
      ctx.source.module,
      ctx.source.module,
      fromSource.map((d) => ({ imported: d.name, local: d.name })),
    );

  const groups = new Map<string, PyDep[]>();
  for (const d of ctx.deps) {
    if (!d.fromModule) continue;
    const key = `${d.fromModule.imp.kind}:${d.fromModule.imp.module}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  for (const group of groups.values()) {
    const first = group[0];
    if (!first?.fromModule) continue;
    const { imp } = first.fromModule;
    if (imp.kind === 'import') {
      for (const d of group) {
        if (!d.fromModule) continue;
        const e = d.fromModule.entry;
        if (satisfied(imp.module, e.imported, e.local)) continue;
        newLines.push(
          e.local === (imp.module.split('.')[0] ?? '')
            ? `import ${imp.module}`
            : `import ${imp.module} as ${e.local}`,
        );
        added.push(d.name);
      }
    } else {
      const expr =
        imp.level > 0 && targetPkg.length ? relativeExpr(targetPkg, imp.module) : imp.module;
      addFromImport(
        imp.module,
        expr,
        group.map((d) => d.fromModule?.entry ?? { imported: d.name, local: d.name }),
      );
    }
  }
  if (newLines.length && target) {
    const at = importInsertLine(target);
    edits.push({ start: at, end: at - 1, lines: newLines });
  }
  return { edits, added, newLines };
}

/** Rewrite one Python file's imports of the moved symbol from source to target. */
function processPyImporter(
  ctx: PyContext,
  f: PyFile,
): { edits: LineEdit[]; notes: string[] } | { refusal: string } {
  const { req } = ctx;
  const edits: LineEdit[] = [];
  const notes: string[] = [];
  const sourceModule = ctx.source.module;
  const targetModule = moduleParts(req.to).join('.');
  const imports = parseImports(f);

  // Function-level imports of the source module that touch the symbol cannot be proven.
  for (let i = 0; i < f.maskedLines.length; i++) {
    const line = f.maskedLines[i] ?? '';
    if (indentOf(line) === 0) continue;
    const fm = /^\s*from\s+(\.*)([\w.]*)\s+import\s+(.+)$/.exec(line);
    if (fm) {
      const mod = resolveFromModule(f, (fm[1] ?? '').length, fm[2] ?? '');
      if (mod === sourceModule) {
        const entries = splitTopLevel((fm[3] ?? '').replace(/^\((.*)\)$/, '$1'));
        if (entries.some((e) => e.split(/\s+as\s+/)[0] === req.symbol || e === '*'))
          return {
            refusal: `${f.rel} imports ${req.symbol} inside a function (line ${String(i + 1)}); move_symbol only rewrites top-level imports`,
          };
      }
      continue;
    }
    const im = /^\s*import\s+([\w.]+)/.exec(line);
    if (im && (im[1] ?? '') === sourceModule && pyNameUsed(f.masked, req.symbol))
      return {
        refusal: `${f.rel} imports ${sourceModule} inside a function and mentions ${req.symbol}; move_symbol cannot prove the use`,
      };
  }

  const targetExprFor = (imp: PyImport): string =>
    imp.level > 0 && f.packageParts.length
      ? relativeExpr(f.packageParts, targetModule)
      : targetModule;

  for (const imp of imports) {
    if (imp.kind === 'from' && imp.module === sourceModule) {
      if (imp.entries.some((e) => e.imported === '*'))
        return {
          refusal: `${f.rel} star-imports ${sourceModule}; move_symbol cannot prove ${req.symbol} is unused (or keep a shim)`,
        };
      const hit = imp.entries.filter((e) => e.imported === req.symbol);
      if (!hit.length) continue;
      const stmtText = f.lines.slice(imp.stmt.start, imp.stmt.end + 1).join('\n');
      if (stmtText.includes('#'))
        return {
          refusal: `the import of ${req.symbol} in ${f.rel} contains a comment; rewrite it by hand first`,
        };
      const remaining = imp.entries.filter((e) => e.imported !== req.symbol);
      const moved = hit.map((e) => ({ imported: req.symbol, local: e.local }));
      const host = imports.find((i) => i.kind === 'from' && i.module === targetModule);
      const newLines: string[] = [];
      if (remaining.length) newLines.push(...fromImportLines(imp.rawExpr, remaining));
      if (host) {
        edits.push({
          start: host.stmt.start,
          end: host.stmt.end,
          lines: fromImportLines(host.rawExpr, [...host.entries, ...moved]),
        });
      } else {
        newLines.push(...fromImportLines(targetExprFor(imp), moved));
      }
      edits.push({ start: imp.stmt.start, end: imp.stmt.end, lines: newLines });
      notes.push(`import of ${req.symbol} now from ${req.to}`);
      continue;
    }
    // Module-attribute access: `import srcmod` / `from pkg import srcstem`, then `<chain>.symbol`.
    const chains: string[] = [];
    if (imp.kind === 'import' && imp.module === sourceModule && imp.chain) chains.push(imp.chain);
    if (imp.kind === 'from') {
      for (const e of imp.entries) {
        const sub = imp.module ? `${imp.module}.${e.imported}` : e.imported;
        if (sub === sourceModule) chains.push(e.local);
      }
    }
    for (const chain of chains) {
      const re = new RegExp(`\\b${chain.replace(/\./g, '\\.')}\\s*\\.\\s*${req.symbol}\\b`);
      if (re.test(f.masked))
        return {
          refusal: `${f.rel} accesses ${chain}.${req.symbol}; import ${req.symbol} by name first`,
        };
    }
  }
  return { edits, notes };
}

/** The target file's new text. */
function processPyTarget(ctx: PyContext): { after: string; notes: string[] } | { refusal: string } {
  const { req, target } = ctx;
  const dep = pyDepImports(ctx);
  const notes: string[] = [];
  const movedText = ctx.movedLines.join('\n');
  let after: string;
  if (!target) {
    const imports = dep.newLines.join('\n');
    after = `${imports ? `${imports}\n\n\n` : ''}${movedText}\n`;
    notes.push(`created with ${ctx.stmt.kind} ${req.symbol}`);
  } else {
    const lines1 = applyLineEdits(target.lines, dep.edits);
    if (!lines1) return { refusal: `internal edit overlap while rewriting ${req.to}` };
    const text1 = lines1.join('\n');
    after =
      text1.trim() === '' ? `${movedText}\n` : `${text1.replace(/\n*$/, '\n')}\n\n${movedText}\n`;
    const startLine = after.split('\n').findIndex((l) => l === ctx.movedLines[0]) + 1;
    notes.push(
      `added ${ctx.stmt.kind} ${req.symbol} (lines ${String(startLine)}-${String(startLine + ctx.movedLines.length - 1)})`,
    );
  }
  if (dep.added.length) notes.push(`imports added: ${dep.added.join(', ')}`);
  return { after, notes };
}

/** The source file's new text. */
function processPySource(
  ctx: PyContext,
): { after: string; notes: string[]; allHadSymbol: boolean } | { refusal: string } {
  const { req, source } = ctx;
  const notes: string[] = [];
  const lines = source.lines;
  const spanEnd = ctx.stmt.end;

  // Remove the span, normalizing the blank-line junction.
  let prev = ctx.spanStart - 1;
  while (prev >= 0 && !(lines[prev] ?? '').trim()) prev--;
  let next = spanEnd + 1;
  while (next < lines.length && !(lines[next] ?? '').trim()) next++;
  const prevStmt = source.statements.find((s) => s.end === prev);
  const nextStmt = source.statements.find((s) => s.start === next);
  const blankCount =
    prev < 0 || next >= lines.length
      ? 0
      : prevStmt?.kind === 'def' ||
          prevStmt?.kind === 'class' ||
          nextStmt?.kind === 'def' ||
          nextStmt?.kind === 'class'
        ? 2
        : 1;
  const phase1Lines = [
    ...lines.slice(0, prev + 1),
    ...Array.from({ length: blankCount }, () => ''),
    ...lines.slice(next),
  ];
  notes.push(
    `removed ${ctx.stmt.kind} ${req.symbol} (was lines ${String(ctx.spanStart + 1)}-${String(spanEnd + 1)})`,
  );

  const phase1 = parsePyFile(source.abs, source.rel, phase1Lines.join('\n'));
  const edits: LineEdit[] = [];

  // __all__: drop the symbol unless a shim keeps it importable from here.
  let allHadSymbol = false;
  const allStmt = phase1.statements.find((s) => s.kind === 'assign' && s.name === '__all__');
  if (allStmt) {
    const original = phase1.lines.slice(allStmt.start, allStmt.end + 1).join('\n');
    const maskedStmt = phase1.maskedLines.slice(allStmt.start, allStmt.end + 1).join('\n');
    const names = [...original.matchAll(/['"]([A-Za-z_]\w*)['"]/g)].map((m) => m[1] ?? '');
    const simple = /^__all__\s*=\s*\[[\s,]*\]$/.test(maskedStmt.replace(/\n/g, ' '));
    if (names.includes(req.symbol)) {
      allHadSymbol = true;
      if (!req.shim) {
        if (!simple)
          return {
            refusal: `${req.from} computes __all__ dynamically and it mentions ${req.symbol}; update it by hand first`,
          };
        const rest = names.filter((n) => n !== req.symbol);
        const quote = original.includes('"') ? '"' : "'";
        edits.push({
          start: allStmt.start,
          end: allStmt.end,
          lines: [`__all__ = [${rest.map((n) => `${quote}${n}${quote}`).join(', ')}]`],
        });
        notes.push(`removed ${req.symbol} from __all__`);
      }
    }
  }

  // References outside import statements decide still-uses and unused imports.
  const maskedNoImports = phase1.maskedLines
    .map((l, i) =>
      phase1.statements.some(
        (s) => (s.kind === 'import' || s.kind === 'from') && i >= s.start && i <= s.end,
      )
        ? ''
        : l,
    )
    .join('\n');
  const stillUses = pyNameUsed(maskedNoImports, req.symbol);
  const targetModule = moduleParts(req.to).join('.');
  if (stillUses || req.shim) {
    const host = parseImports(phase1).find((i) => i.kind === 'from' && i.module === targetModule);
    if (host) {
      edits.push({
        start: host.stmt.start,
        end: host.stmt.end,
        lines: fromImportLines(host.rawExpr, [
          ...host.entries,
          { imported: req.symbol, local: req.symbol },
        ]),
      });
    } else {
      const at = importInsertLine(phase1);
      edits.push({ start: at, end: at - 1, lines: [`from ${targetModule} import ${req.symbol}`] });
    }
    notes.push(
      stillUses
        ? `still uses ${req.symbol}: imports it from ${req.to}`
        : `re-exports ${req.symbol} from ${req.to} (shim)`,
    );
  }

  const removed: string[] = [];
  const byStmt = new Map<number, PyImport[]>();
  for (const imp of parseImports(phase1))
    byStmt.set(imp.stmt.start, [...(byStmt.get(imp.stmt.start) ?? []), imp]);
  for (const imps of byStmt.values()) {
    const first = imps[0];
    if (!first) continue;
    const stmtText = phase1.lines.slice(first.stmt.start, first.stmt.end + 1).join('\n');
    if (stmtText.includes('#')) continue;
    if (first.kind === 'from') {
      const keep = first.entries.filter(
        (e) =>
          e.imported === '*' ||
          pyNameUsed(maskedNoImports, e.local) ||
          (req.shim && e.local === req.symbol),
      );
      if (keep.length === first.entries.length) continue;
      removed.push(...first.entries.filter((e) => !keep.includes(e)).map((e) => e.local));
      edits.push({
        start: first.stmt.start,
        end: first.stmt.end,
        lines: keep.length ? fromImportLines(first.rawExpr, keep) : [],
      });
    } else {
      const keep = imps.filter((i) => pyNameUsed(maskedNoImports, i.entries[0]?.local ?? ''));
      if (keep.length === imps.length) continue;
      removed.push(...imps.filter((i) => !keep.includes(i)).map((i) => i.entries[0]?.local ?? ''));
      edits.push({
        start: first.stmt.start,
        end: first.stmt.end,
        lines: keep.map((i) => {
          const e = i.entries[0];
          return e && e.local !== (i.module.split('.')[0] ?? '')
            ? `import ${i.module} as ${e.local}`
            : `import ${i.module}`;
        }),
      });
    }
  }
  if (removed.length) notes.push(`removed unused imports: ${removed.join(', ')}`);

  const afterLines = applyLineEdits(phase1Lines, edits);
  if (!afterLines) return { refusal: `internal edit overlap while rewriting ${req.from}` };
  let after = afterLines.join('\n');
  if (after.trim() !== '' && !after.endsWith('\n')) after += '\n';
  return { after, notes, allHadSymbol };
}

function pyEdges(file: PyFile, moduleFiles: ReadonlyMap<string, string[]>): Set<string> {
  const out = new Set<string>();
  for (const imp of parseImports(file)) {
    const targets = moduleFiles.get(imp.module) ?? [];
    for (const t of targets) if (t !== file.abs) out.add(t);
    if (imp.kind === 'from') {
      for (const e of imp.entries) {
        const sub = imp.module ? `${imp.module}.${e.imported}` : e.imported;
        for (const t of moduleFiles.get(sub) ?? []) if (t !== file.abs) out.add(t);
      }
    }
  }
  return out;
}

function pyReach(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  from: string,
  to: string,
  skip: readonly [string, string],
): string[] | null {
  const parent = new Map<string, string>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length) {
    const cur = queue.shift();
    if (cur === undefined) break;
    if (cur === to) {
      const path = [cur];
      let p = parent.get(cur);
      while (p !== undefined) {
        path.unshift(p);
        p = parent.get(p);
      }
      return path;
    }
    for (const next of graph.get(cur) ?? []) {
      if (cur === skip[0] && next === skip[1]) continue;
      if (seen.has(next)) continue;
      seen.add(next);
      parent.set(next, cur);
      queue.push(next);
    }
  }
  return null;
}

/** Compute the full move plan for a Python symbol, or refuse with a reason. */
export async function planMovePy(
  root: string,
  req: MoveRequest,
  sourceText: string,
  targetText: string | null,
): Promise<MovePlan> {
  const source = parsePyFile(req.fromAbs, req.from, sourceText);
  const target = targetText === null ? null : parsePyFile(req.toAbs, req.to, targetText);

  const relFiles = (await walk(root))
    .filter((f) => f.endsWith('.py') && !f.split('/').some((s) => SKIP_DIRS.has(s)))
    .filter((f) => !isSecretPath(f))
    .slice(0, MAX_FILES);
  const files = new Map<string, PyFile>();
  await Promise.all(
    relFiles.map(async (rel) => {
      const abs = join(root, rel);
      const text = await readFile(abs, 'utf8').catch(() => null);
      if (text !== null) files.set(abs, parsePyFile(abs, rel, text));
    }),
  );
  files.set(req.fromAbs, source);
  if (target) files.set(req.toAbs, target);
  const moduleFiles = new Map<string, string[]>();
  for (const f of files.values())
    moduleFiles.set(f.module, [...(moduleFiles.get(f.module) ?? []), f.abs]);

  const decls = source.statements.filter(
    (s) => s.name === req.symbol && (s.kind === 'def' || s.kind === 'class' || s.kind === 'assign'),
  );
  const decl = decls[0];
  if (!decl) {
    const nested = source.lines.findIndex(
      (l, i) =>
        indentOf(l) > 0 &&
        new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${req.symbol}\\b`).test(
          source.maskedLines[i] ?? '',
        ),
    );
    if (nested >= 0)
      return refuse(
        `only top-level symbols can move; ${req.symbol} is nested in ${req.from} (line ${String(nested + 1)})`,
      );
    const elsewhere = [...files.values()]
      .filter((f) => f.abs !== req.fromAbs && f.statements.some((s) => s.name === req.symbol))
      .map((f) => f.rel)
      .slice(0, 5);
    return refuse(
      `no top-level definition of ${req.symbol} in ${req.from}${elsewhere.length ? ` (defined in: ${elsewhere.join(', ')})` : ''}`,
    );
  }
  if (decls.length > 1)
    return refuse(
      `${req.symbol} is defined ${String(decls.length)} times in ${req.from} (lines ${decls.map((d) => String(d.start + 1)).join(', ')}); move_symbol needs exactly one definition`,
    );
  if (decl.complex)
    return refuse(`${req.symbol} is ${decl.complex} in ${req.from}; it cannot move on its own`);
  if (target) {
    if (target.statements.some((s) => s.name === req.symbol))
      return refuse(`${req.to} already defines ${req.symbol}`);
    if (importBindingsPy(target).has(req.symbol))
      return refuse(`${req.to} already imports a binding named ${req.symbol}`);
  }

  // Span: the statement plus directly attached comment lines above it.
  let spanStart = decl.start;
  while (spanStart > 0) {
    const above = source.lines[spanStart - 1] ?? '';
    if (/^\s*#/.test(above)) spanStart--;
    else break;
  }
  const movedLines = source.lines.slice(spanStart, decl.end + 1);
  const headLine = ((): number => {
    if (decl.kind !== 'def') return decl.start;
    let h = decl.start;
    while ((source.maskedLines[h] ?? '').trimStart().startsWith('@'))
      h = logicalEnd(source.lines, source.maskedLines, h) + 1;
    return h;
  })();
  const params = decl.kind === 'def' ? defParams(source, headLine) : [];
  const maskedSpan = source.maskedLines.slice(spanStart, decl.end + 1).join('\n');
  const scan = scanPySpan(maskedSpan, params);

  const ctx: PyContext = {
    root,
    req,
    source,
    target,
    stmt: decl,
    spanStart,
    movedLines,
    deps: [],
    moduleFiles,
  };
  const deps = analyzePyDeps(ctx, scan);
  if ('refusal' in deps) return refuse(deps.refusal);
  ctx.deps = deps;

  const planned: PlannedFile[] = [];
  if (!req.shim) {
    let importerCount = 0;
    const sourceStem = basename(req.from).replace(/\.py$/, '');
    for (const f of files.values()) {
      if (f.abs === req.fromAbs || f.abs === req.toAbs) continue;
      const candidate =
        f.text.includes(req.symbol) ||
        f.text.includes(sourceStem) ||
        f.text.includes(source.module);
      if (!candidate) continue;
      if (f.text.length > MAX_FILE_BYTES) return refuse(`${f.rel} is too large to analyze safely`);
      const work = processPyImporter(ctx, f);
      if ('refusal' in work) return refuse(work.refusal);
      if (!work.edits.length) continue;
      importerCount++;
      if (importerCount > MAX_IMPORTERS)
        return refuse(
          `moving ${req.symbol} would rewrite more than ${String(MAX_IMPORTERS)} files`,
        );
      const afterLines = applyLineEdits(f.lines, work.edits);
      if (!afterLines) return refuse(`internal edit overlap while rewriting ${f.rel}`);
      const after = afterLines.join('\n');
      if (after !== f.text)
        planned.push({ path: f.rel, abs: f.abs, before: f.text, after, notes: work.notes });
    }
  }

  const targetResult = processPyTarget(ctx);
  if ('refusal' in targetResult) return refuse(targetResult.refusal);
  const sourceResult = processPySource(ctx);
  if ('refusal' in sourceResult) return refuse(sourceResult.refusal);

  let targetAfter = targetResult.after;
  const targetNotes = [...targetResult.notes];
  if (sourceResult.allHadSymbol && !req.shim && target) {
    const t2 = parsePyFile(target.abs, target.rel, targetAfter);
    const allStmt = t2.statements.find((s) => s.kind === 'assign' && s.name === '__all__');
    if (allStmt) {
      const original = t2.lines.slice(allStmt.start, allStmt.end + 1).join('\n');
      const maskedStmt = t2.maskedLines.slice(allStmt.start, allStmt.end + 1).join('\n');
      if (/^__all__\s*=\s*\[[\s,]*\]$/.test(maskedStmt.replace(/\n/g, ' '))) {
        const names = [...original.matchAll(/['"]([A-Za-z_]\w*)['"]/g)].map((m) => m[1] ?? '');
        if (!names.includes(req.symbol)) {
          const quote = original.includes('"') ? '"' : "'";
          const lines2 = applyLineEdits(t2.lines, [
            {
              start: allStmt.start,
              end: allStmt.end,
              lines: [
                `__all__ = [${[...names, req.symbol].map((n) => `${quote}${n}${quote}`).join(', ')}]`,
              ],
            },
          ]);
          if (lines2) {
            targetAfter = lines2.join('\n');
            targetNotes.push(`added ${req.symbol} to __all__`);
          }
        }
      } else {
        targetNotes.push(
          `${req.to} __all__ is computed; add ${req.symbol} to it by hand if needed`,
        );
      }
    }
  }

  planned.push({
    path: req.to,
    abs: req.toAbs,
    before: targetText ?? '',
    after: targetAfter,
    ...(target ? {} : { created: true }),
    notes: targetNotes,
  });
  planned.push({
    path: req.from,
    abs: req.fromAbs,
    before: sourceText,
    after: sourceResult.after,
    notes: sourceResult.notes,
  });

  // Cycle check on the post-move module graph.
  const beforeGraph = new Map<string, Set<string>>();
  for (const f of files.values()) beforeGraph.set(f.abs, pyEdges(f, moduleFiles));
  const afterGraph = new Map(beforeGraph);
  const newEdges: [string, string][] = [];
  for (const pf of planned) {
    const parsedAfter = parsePyFile(pf.abs, pf.path, pf.after);
    const edgesAfter = pyEdges(parsedAfter, moduleFiles);
    const edgesBefore = beforeGraph.get(pf.abs) ?? new Set<string>();
    for (const b of edgesAfter) if (!edgesBefore.has(b)) newEdges.push([pf.abs, b]);
    afterGraph.set(pf.abs, edgesAfter);
  }
  for (const [a, b] of newEdges) {
    const path = pyReach(afterGraph, b, a, [a, b]);
    if (path)
      return refuse(
        `moving ${req.symbol} would create an import cycle: ${[a, ...path].map((p) => relative(root, p).split(sep).join('/')).join(' → ')}`,
      );
  }

  return {
    ok: true,
    files: planned,
    kind: decl.kind === 'def' ? 'function' : decl.kind,
    validation: 'syntax validated (Python has no set-level type check)',
  };
}
