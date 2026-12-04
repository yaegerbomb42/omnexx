import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileRenamePlan, RenameOutcome } from './rename-types.js';
import { TS_KEYWORDS } from './rename-types.js';
import type { SymbolRef } from './symbol-types.js';
import { REF_CHARS } from './symbol-types.js';
import type { Diag } from './ts-check.js';
import { askTsWorker, LS_PRELUDE } from './ts-worker.js';

/**
 * The worker renames with the language service: navigate-to finds the definition,
 * findRenameLocations returns every semantically-verified reference span (definition, imports,
 * call sites, overrides — never strings, comments or shadowed names), a scope walk refuses
 * renames the new name would capture, and a set-level diagnostic pass (all candidate texts
 * applied at once, diffed against the baseline) proves the rename introduces no new errors
 * before anything is written.
 */
const WORKER_SOURCE = `${LS_PRELUDE}
const path = require('node:path');
const REF_CHARS = ${String(REF_CHARS)};
const KINDS = new Set(['function', 'method', 'class', 'interface', 'type', 'enum', 'const', 'let', 'var', 'getter', 'setter', 'property']);
const rel = (f) => f.slice(root.length + 1);
const local = (f) => f.startsWith(root + '/') && !f.includes('/node_modules/');
const program = () => ls.getProgram();
function nodeAt(sf, pos) {
  let found = sf;
  const visit = (n) => {
    if (pos >= n.getStart(sf) && pos < n.getEnd()) {
      found = n;
      ts.forEachChild(n, visit);
    }
  };
  ts.forEachChild(sf, visit);
  return found;
}
const DECL_TESTS = [
  'isFunctionDeclaration', 'isMethodDeclaration', 'isClassDeclaration', 'isInterfaceDeclaration',
  'isTypeAliasDeclaration', 'isEnumDeclaration', 'isVariableStatement', 'isMethodSignature',
  'isPropertySignature', 'isPropertyDeclaration', 'isConstructorDeclaration', 'isGetAccessor',
  'isSetAccessor', 'isEnumMember',
];
const DECL = (n) => DECL_TESTS.some((t) => ts[t](n));
function declAt(sf, pos) {
  let n = nodeAt(sf, pos);
  while (n && !DECL(n)) n = n.parent;
  return n;
}
function lineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line;
}
function ref(sf, pos) {
  const l = lineOf(sf, pos);
  return { file: rel(sf.fileName), line: l + 1, text: sf.text.split('\\n')[l].trim().slice(0, REF_CHARS) };
}
function bindingNames(nameNode, out) {
  if (!nameNode) return out;
  if (ts.isIdentifier(nameNode)) { out.push(nameNode); return out; }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
  }
  return out;
}
function nameOf(decl, symbol) {
  if (ts.isVariableStatement(decl)) {
    for (const d of decl.declarationList.declarations) {
      const hit = bindingNames(d.name, []).find((n) => n.text === symbol);
      if (hit) return hit;
    }
    return decl.declarationList.declarations[0].name;
  }
  return decl.name || decl;
}
function inPath(file, p) {
  return !p || rel(file) === p || rel(file).startsWith(p + '/');
}
function find(symbol, p) {
  return ls.getNavigateToItems(symbol, 200, undefined, true).filter((it) =>
    it.name === symbol && KINDS.has(it.kind) && local(it.fileName) && inPath(it.fileName, p));
}
function isMemberDecl(decl) {
  return ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl) || ts.isPropertyDeclaration(decl)
    || ts.isPropertySignature(decl) || ts.isGetAccessor(decl) || ts.isSetAccessor(decl)
    || ts.isEnumMember(decl) || ts.isConstructorDeclaration(decl);
}
function kindLabel(decl) {
  if (ts.isFunctionDeclaration(decl)) return 'function';
  if (ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) return 'method';
  if (ts.isClassDeclaration(decl)) return 'class';
  if (ts.isInterfaceDeclaration(decl)) return 'interface';
  if (ts.isTypeAliasDeclaration(decl)) return 'type';
  if (ts.isEnumDeclaration(decl)) return 'enum';
  if (ts.isEnumMember(decl)) return 'enum member';
  if (ts.isPropertyDeclaration(decl) || ts.isPropertySignature(decl)) return 'property';
  if (ts.isGetAccessor(decl) || ts.isSetAccessor(decl)) return 'accessor';
  if (ts.isVariableStatement(decl)) return 'variable';
  return 'symbol';
}
function scopeDeclares(scope) {
  const out = new Map();
  const add = (n) => { if (n && ts.isIdentifier(n)) out.set(n.text, n); };
  const addBinding = (nameNode) => { for (const n of bindingNames(nameNode, [])) add(n); };
  const visitStmt = (stmt) => {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) addBinding(d.name);
    } else if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)
      || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)
      || ts.isEnumDeclaration(stmt) || ts.isModuleDeclaration(stmt)) {
      add(stmt.name);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const c = stmt.importClause;
      if (c.name) add(c.name);
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) add(c.namedBindings.name);
        else for (const el of c.namedBindings.elements) add(el.name);
      }
    } else if (ts.isImportEqualsDeclaration(stmt)) add(stmt.name);
  };
  if (ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isBlock(scope)) {
    for (const s of scope.statements) visitStmt(s);
  } else if (ts.isCaseBlock(scope)) {
    for (const c of scope.clauses) for (const s of c.statements) visitStmt(s);
  } else if (ts.isCatchClause(scope)) {
    if (scope.variableDeclaration) addBinding(scope.variableDeclaration.name);
  } else if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
    if (scope.initializer && ts.isVariableDeclarationList(scope.initializer))
      for (const d of scope.initializer.declarations) addBinding(d.name);
  } else if (ts.isEnumDeclaration(scope)) {
    for (const m of scope.members) add(m.name);
  } else if (ts.isClassDeclaration(scope) || ts.isClassExpression(scope)
    || ts.isInterfaceDeclaration(scope) || ts.isTypeAliasDeclaration(scope)) {
    add(scope.name);
    if (scope.typeParameters) for (const t of scope.typeParameters) add(t.name);
  } else if (scope.parameters) {
    for (const p of scope.parameters) addBinding(p.name);
    if (scope.typeParameters) for (const t of scope.typeParameters) add(t.name);
  }
  return out;
}
function isScope(n) {
  return ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n) || ts.isCaseBlock(n)
    || ts.isCatchClause(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)
    || ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)
    || ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)
    || ts.isConstructorDeclaration(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n)
    || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n);
}
/** Enclosing scopes that already bind newName would capture a renamed reference. */
function collisionsFor(locs, newName) {
  const out = [];
  const seen = new Set();
  for (const loc of locs) {
    const sf = program().getSourceFile(loc.fileName);
    if (!sf) continue;
    let n = nodeAt(sf, loc.textSpan.start);
    while (n) {
      if (isScope(n)) {
        const hit = scopeDeclares(n).get(newName);
        if (hit) {
          const key = loc.fileName + ':' + hit.getStart(sf);
          if (!seen.has(key)) {
            seen.add(key);
            const r = ref(sf, hit.getStart(sf));
            out.push(r.file + ':' + r.line + '  ' + r.text);
          }
          break;
        }
      }
      n = n.parent;
    }
  }
  return out;
}
function applySpans(text, spans, newName) {
  let out = text;
  const sorted = [...spans].sort((a, b) => b.textSpan.start - a.textSpan.start);
  for (const s of sorted) {
    const replacement = (s.prefixText || '') + newName + (s.suffixText || '');
    out = out.slice(0, s.textSpan.start) + replacement + out.slice(s.textSpan.start + s.textSpan.length);
  }
  return out;
}
function findReverseImporters(targetFiles) {
  const bases = new Set(targetFiles.map((f) => f.replace(/\\.[cm]?[jt]sx?$/, '')));
  const importers = [];
  for (const f of host.getScriptFileNames()) {
    if (targetFiles.includes(f)) continue;
    const snap = host.getScriptSnapshot(f);
    if (!snap) continue;
    const pre = ts.preProcessFile(snap.getText(0, snap.getLength()));
    const dir = path.dirname(f);
    for (const imp of pre.importedFiles) {
      const resolved = path.resolve(dir, imp.fileName).replace(/\\.[cm]?[jt]sx?$/, '');
      if (bases.has(resolved)) { importers.push(f); break; }
    }
    if (importers.length >= 30) break;
  }
  return importers;
}
function collectDiags(files, editedSet) {
  const out = [];
  for (const f of files) {
    const raw = editedSet.has(f)
      ? [...ls.getSyntacticDiagnostics(f), ...ls.getSemanticDiagnostics(f)]
      : ls.getSemanticDiagnostics(f);
    for (const d of raw) {
      out.push({
        file: rel(f),
        line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0,
        code: 'TS' + d.code,
        message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
      });
    }
  }
  return out;
}
function netNewDiags(before, after, symbol, newName) {
  const norm = (m) => m.split(newName).join(symbol);
  const key = (d, normalize) => d.file + ':' + d.code + ':' + (normalize ? norm(d.message) : d.message);
  const seen = new Map();
  for (const d of before) seen.set(key(d, false), (seen.get(key(d, false)) || 0) + 1);
  return after.filter((d) => {
    const k = key(d, true);
    const n = seen.get(k) || 0;
    if (n > 0) seen.set(k, n - 1);
    return n === 0;
  });
}
function setOverride(file, text) {
  if (text === undefined) overrides.delete(file);
  else overrides.set(file, text);
  versions.set(file, (versions.get(file) || 0) + 1);
}
function rename(symbol, newName, p, candidates) {
  // Token-bearing files outside the tsconfig program join as roots so their references count.
  const progFiles = new Set(program().getSourceFiles().map((f) => f.fileName));
  const addedRoots = new Set();
  for (const f of candidates || []) {
    if (!progFiles.has(f)) {
      const text = ts.sys.readFile(f);
      if (text !== undefined) { setOverride(f, text); addedRoots.add(f); }
    }
  }
  try {
    const decls = [];
    for (const it of find(symbol, p)) {
      const sf = program().getSourceFile(it.fileName);
      const decl = sf && declAt(sf, it.textSpan.start);
      if (decl && !decls.some((d) => d.decl === decl)) decls.push({ sf, decl });
    }
    if (!decls.length) return { kind: 'missing' };
    if (decls.length > 1) {
      return { kind: 'ambiguous', candidates: decls.map(({ sf, decl }) => ref(sf, decl.getStart(sf))) };
    }
    const { sf, decl } = decls[0];
    const nameNode = nameOf(decl, symbol);
    const pos = nameNode.getStart(sf);
    const info = ls.getRenameInfo(sf.fileName, pos, {});
    if (!info.canRename) {
      return { kind: 'refused', reason: info.localizedErrorMessage || 'the language service cannot rename this symbol', details: [] };
    }
    const locs = ls.findRenameLocations(sf.fileName, pos, false, false, { providePrefixAndSuffixTextForRename: true }) || [];
    if (!locs.length) return { kind: 'refused', reason: 'the language service found no rename locations', details: [] };
    const external = locs.filter((l) => !local(l.fileName));
    if (external.length) {
      return {
        kind: 'refused',
        reason: 'rename locations outside the repo (node_modules or linked packages) would be touched',
        details: [...new Set(external.map((l) => l.fileName))].slice(0, 10),
      };
    }
    if (!isMemberDecl(decl)) {
      const collisions = collisionsFor(locs, newName);
      if (collisions.length) {
        return {
          kind: 'refused',
          reason: "'" + newName + "' is already bound in a scope containing a reference; renaming would capture it",
          details: collisions.slice(0, 10),
        };
      }
    }
    const byFile = new Map();
    for (const l of locs) {
      const arr = byFile.get(l.fileName) || [];
      arr.push(l);
      byFile.set(l.fileName, arr);
    }
    const editedFiles = [...byFile.keys()];
    const editedSet = new Set(editedFiles);
    const newTexts = new Map();
    for (const [file, spans] of byFile) {
      const fsf = program().getSourceFile(file);
      newTexts.set(file, applySpans(fsf.text, spans, newName));
    }
    // Set-level validation: diagnostics with every candidate text applied, diffed vs baseline.
    const importers = findReverseImporters(editedFiles).filter((f) => local(f));
    const checkFiles = [...editedFiles, ...importers].slice(0, 40);
    const baseline = collectDiags(checkFiles, editedSet);
    for (const [file, text] of newTexts) setOverride(file, text);
    let netNew;
    try {
      netNew = netNewDiags(baseline, collectDiags(checkFiles, editedSet), symbol, newName);
    } finally {
      for (const file of editedFiles) {
        if (addedRoots.has(file)) setOverride(file, ts.sys.readFile(file));
        else setOverride(file, undefined);
      }
    }
    if (netNew.length) return { kind: 'invalid', diags: netNew.slice(0, 20) };
    const searchedFiles = program().getSourceFiles().map((f) => f.fileName).filter(local).map(rel);
    return {
      kind: 'ok',
      def: { file: rel(sf.fileName), line: lineOf(sf, decl.getStart(sf)) + 1, kind: kindLabel(decl) },
      locations: [...byFile.entries()].map(([file, spans]) => ({
        file: rel(file),
        spans: spans.map((s) => ({
          start: s.textSpan.start,
          length: s.textSpan.length,
          ...(s.prefixText ? { prefix: s.prefixText } : {}),
          ...(s.suffixText ? { suffix: s.suffixText } : {}),
        })),
      })),
      searchedFiles,
      checkedFiles: checkFiles.length,
    };
  } finally {
    for (const f of addedRoots) setOverride(f, undefined);
  }
}
parentPort.on('message', ({ id, symbol, newName, path, candidates }) => {
  reply(id, () => rename(symbol, newName, path, candidates));
});
`;

interface WorkerSpan {
  start: number;
  length: number;
  prefix?: string;
  suffix?: string;
}

type WorkerResult =
  | { kind: 'missing' }
  | { kind: 'ambiguous'; candidates: SymbolRef[] }
  | { kind: 'refused'; reason: string; details: string[] }
  | { kind: 'invalid'; diags: Diag[] }
  | {
      kind: 'ok';
      def: { file: string; line: number; kind: string };
      locations: { file: string; spans: WorkerSpan[] }[];
      searchedFiles: string[];
      checkedFiles: number;
    };

export interface TsRenameRequest {
  symbol: string;
  newName: string;
  path?: string;
  /** Absolute paths of TS/JS files containing a code occurrence of the symbol. */
  candidates: string[];
}

export interface TsRenamePlan {
  def: { file: string; line: number; kind: string };
  files: FileRenamePlan[];
  searchedFiles: string[];
  checkedFiles: number;
}

export type TsRenameOutcome =
  { kind: 'plan'; plan: TsRenamePlan } | Exclude<RenameOutcome, { kind: 'plan' }>;

/** The TypeScript rename worker's verdict, or null when unavailable/timed out. */
export async function renameTs(
  root: string,
  req: TsRenameRequest,
  timeoutMs: number,
): Promise<TsRenameOutcome | null> {
  const r = await askTsWorker<WorkerResult>(
    'rename',
    WORKER_SOURCE,
    root,
    { symbol: req.symbol, newName: req.newName, path: req.path, candidates: req.candidates },
    timeoutMs,
  );
  if (!r) return null;
  if (r.kind === 'missing') return { kind: 'missing', suggestions: [] };
  if (r.kind !== 'ok') return r;

  const files: FileRenamePlan[] = [];
  for (const loc of r.locations) {
    const abs = join(root, loc.file);
    const before = await readFile(abs, 'utf8').catch(() => undefined);
    if (before === undefined) {
      return {
        kind: 'refused',
        reason: `${loc.file} changed or vanished during the rename; nothing was written`,
        details: [],
      };
    }
    let after = before;
    const spans = [...loc.spans].sort((a, b) => b.start - a.start);
    for (const s of spans) {
      if (before.slice(s.start, s.start + s.length) !== req.symbol) {
        return {
          kind: 'refused',
          reason: `${loc.file} changed during the rename (a reference no longer matches); nothing was written`,
          details: [],
        };
      }
      after =
        after.slice(0, s.start) +
        `${s.prefix ?? ''}${req.newName}${s.suffix ?? ''}` +
        after.slice(s.start + s.length);
    }
    files.push({
      rel: loc.file,
      abs,
      before,
      after,
      refCount: loc.spans.length,
      isDef: loc.file === r.def.file,
      renamedStarts: loc.spans.map((s) => s.start),
    });
  }
  files.sort((a, b) => (a.isDef === b.isDef ? (a.rel < b.rel ? -1 : 1) : a.isDef ? -1 : 1));
  return {
    kind: 'plan',
    plan: { def: r.def, files, searchedFiles: r.searchedFiles, checkedFiles: r.checkedFiles },
  };
}

export function isTsKeyword(name: string): boolean {
  return TS_KEYWORDS.has(name);
}
