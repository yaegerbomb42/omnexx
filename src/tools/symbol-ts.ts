import type { SymbolQuery, SymbolResult } from './symbol-types.js';
import { MAX_CALL_SITES, MAX_REFS, MAX_TYPES, MAX_UNRESOLVED, REF_CHARS } from './symbol-types.js';
import { askTsWorker, LS_PRELUDE } from './ts-worker.js';

/**
 * The worker answers read_symbol with the language service: navigate-to finds the definition,
 * go-to-definition resolves the types in its signature and the functions it calls, and
 * find-references lists its callers. Only definitions inside the repo count (no node_modules, no
 * lib .d.ts).
 */
const WORKER_SOURCE = `${LS_PRELUDE}
const MAX_REFS = ${String(MAX_REFS)};
const MAX_CALL_SITES = ${String(MAX_CALL_SITES)};
const MAX_UNRESOLVED = ${String(MAX_UNRESOLVED)};
const MAX_TYPES = ${String(MAX_TYPES)};
const REF_CHARS = ${String(REF_CHARS)};
// Callee bodies travel capped; the renderer cuts further and notes the true end line.
const MAX_BODY_LINES = 120;
const SITE_CONTEXT = 2;
const KINDS = new Set(['function', 'method', 'class', 'interface', 'type', 'enum', 'const', 'let', 'var', 'getter', 'setter']);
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
  'isSetAccessor',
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
function block(sf, node) {
  const s = lineOf(sf, node.getStart(sf));
  const e = lineOf(sf, node.getEnd());
  return { file: rel(sf.fileName), start: s + 1, end: e + 1, lines: sf.text.split('\\n').slice(s, e + 1) };
}
function cappedBlock(sf, node) {
  const b = block(sf, node);
  return b.lines.length > MAX_BODY_LINES ? { ...b, lines: b.lines.slice(0, MAX_BODY_LINES) } : b;
}
function ref(sf, pos) {
  const l = lineOf(sf, pos);
  return { file: rel(sf.fileName), line: l + 1, text: sf.text.split('\\n')[l].trim().slice(0, REF_CHARS) };
}
function nameOf(decl) {
  if (ts.isVariableStatement(decl)) return decl.declarationList.declarations[0].name;
  return decl.name || decl;
}
function fnOf(decl) {
  if (!ts.isVariableStatement(decl)) return decl;
  const init = decl.declarationList.declarations[0].initializer;
  return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : decl;
}
function defsAt(file, pos) {
  return (ls.getDefinitionAtPosition(file, pos) || []).filter((d) => local(d.fileName));
}
function inPath(file, path) {
  return !path || rel(file) === path || rel(file).startsWith(path + '/');
}
function find(symbol, path) {
  return ls.getNavigateToItems(symbol, 200, undefined, true).filter((it) =>
    it.name === symbol && KINDS.has(it.kind) && local(it.fileName) && inPath(it.fileName, path));
}
function typeNames(node, out) {
  if (!node) return out;
  if (ts.isTypeReferenceNode(node)) out.push(node.typeName);
  if (ts.isExpressionWithTypeArguments(node)) out.push(node.expression);
  ts.forEachChild(node, (c) => { typeNames(c, out); });
  return out;
}
function signatureTypeNodes(decl, fn) {
  if (ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl)) return decl.heritageClauses || [];
  if (!fn.parameters) return [];
  return [...fn.parameters.map((p) => p.type), fn.type];
}
function defBlock(d) {
  const dsf = program().getSourceFile(d.fileName);
  const dd = dsf && declAt(dsf, d.textSpan.start);
  return dd ? { dsf, dd } : undefined;
}
function types(sf, decl, fn) {
  const out = new Map();
  for (const t of signatureTypeNodes(decl, fn)) {
    for (const name of typeNames(t, [])) {
      for (const d of defsAt(sf.fileName, name.getEnd() - 1)) {
        const hit = defBlock(d);
        if (!hit || hit.dd === decl) continue;
        out.set(d.fileName + ':' + hit.dd.getStart(hit.dsf), block(hit.dsf, hit.dd));
      }
    }
  }
  return [...out.values()].slice(0, MAX_TYPES);
}
function isImportish(n) {
  for (let p = n; p; p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
  }
  return false;
}
function enclosing(n) {
  for (let p = n.parent; p; p = p.parent) {
    if (DECL(p) && !ts.isPropertySignature(p) && !(ts.isVariableStatement(p) && !ts.isSourceFile(p.parent))) return p;
  }
  return undefined;
}
function callers(sf, decl) {
  const out = new Map();
  const sites = [];
  const defStart = decl.getStart(sf);
  const defEnd = decl.getEnd();
  for (const group of ls.findReferences(sf.fileName, nameOf(decl).getStart(sf)) || []) {
    for (const r of group.references) {
      if (r.isDefinition || !local(r.fileName)) continue;
      const rsf = program().getSourceFile(r.fileName);
      const n = rsf && nodeAt(rsf, r.textSpan.start);
      if (!n || isImportish(n)) continue;
      const enc = enclosing(n);
      const hit = ref(rsf, enc ? enc.getStart(rsf) : r.textSpan.start);
      out.set(hit.file + ':' + hit.line, hit);
      // A call site: the reference itself, outside the definition (no recursion noise).
      if (rsf === sf && r.textSpan.start >= defStart && r.textSpan.start < defEnd) continue;
      const l = lineOf(rsf, r.textSpan.start);
      const lines = rsf.text.split('\\n');
      const from = Math.max(0, l - SITE_CONTEXT);
      const to = Math.min(lines.length - 1, l + SITE_CONTEXT);
      sites.push({ line: l + 1, context: { file: rel(rsf.fileName), start: from + 1, end: to + 1, lines: lines.slice(from, to + 1) } });
    }
  }
  sites.sort((a, b) => (a.context.file < b.context.file ? -1 : a.context.file > b.context.file ? 1 : a.line - b.line));
  return { refs: [...out.values()], sites: sites.slice(0, MAX_CALL_SITES), siteTotal: sites.length };
}
function callees(sf, decl, fn) {
  const refs = new Map();
  const bodies = new Map();
  const unresolved = new Map();
  const noteUnresolved = (name, reason, pos) => {
    const key = name + ':' + reason;
    if (!unresolved.has(key)) {
      unresolved.set(key, { name, reason, file: rel(sf.fileName), line: lineOf(sf, pos) + 1, site: false });
    }
  };
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const e = n.expression;
      const isProp = ts.isPropertyAccessExpression(e);
      const target = isProp ? e.name : e;
      const name = target.getText(sf);
      const defs = defsAt(sf.fileName, target.getStart(sf));
      let resolved = false;
      let sawLocal = false;
      for (const d of defs) {
        const hit = defBlock(d);
        if (!hit) continue;
        if (hit.dd === decl) {
          if (d.kind === 'parameter' || d.kind === 'local var' || d.kind === 'local function') sawLocal = true;
          continue;
        }
        resolved = true;
        const r = ref(hit.dsf, hit.dd.getStart(hit.dsf));
        const key = r.file + ':' + r.line;
        if (!refs.has(key)) {
          refs.set(key, r);
          bodies.set(key, cappedBlock(hit.dsf, hit.dd));
        }
      }
      if (!resolved) {
        if (sawLocal) {
          const namesake = find(name, undefined).some((it) => {
            const isf = program().getSourceFile(it.fileName);
            const idecl = isf && declAt(isf, it.textSpan.start);
            return idecl && idecl !== decl;
          });
          if (namesake) noteUnresolved(name, 'bound to a local; target unknown', target.getStart(sf));
        } else if (!isProp) {
          noteUnresolved(name, 'no definition in repo', target.getStart(sf));
        } else if (find(name, undefined).length) {
          noteUnresolved(name, 'method call; receiver type unknown', target.getStart(sf));
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(fn.body || fn, visit);
  return { refs: [...refs.values()], bodies: [...bodies.values()], unresolved: [...unresolved.values()] };
}
function isDirectCall(n) {
  let node = n;
  if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) node = node.parent;
  const p = node.parent;
  if (!p) return false;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === node) return true;
  if (ts.isTaggedTemplateExpression(p) && p.tag === node) return true;
  return false;
}
function callSites(sf, decl) {
  const out = [];
  for (const group of ls.findReferences(sf.fileName, nameOf(decl).getStart(sf)) || []) {
    for (const r of group.references) {
      if (r.isDefinition || !local(r.fileName)) continue;
      const rsf = program().getSourceFile(r.fileName);
      const n = rsf && nodeAt(rsf, r.textSpan.start);
      if (!n || isImportish(n) || !isDirectCall(n)) continue;
      const line = lineOf(rsf, r.textSpan.start) + 1;
      const all = rsf.text.split('\\n');
      const from = Math.max(1, line - 2);
      const to = Math.min(all.length, line + 2);
      out.push({
        line,
        context: { file: rel(r.fileName), start: from, end: to, lines: all.slice(from - 1, to) },
      });
    }
  }
  out.sort((a, b) => (a.context.file < b.context.file ? -1 : a.context.file > b.context.file ? 1 : a.line - b.line));
  return { sites: out.slice(0, MAX_CALL_SITES), total: out.length };
}
function readSymbol(symbol, path, depth) {
  const decls = [];
  for (const it of find(symbol, path)) {
    const sf = program().getSourceFile(it.fileName);
    const decl = sf && declAt(sf, it.textSpan.start);
    if (decl && !decls.some((d) => d.decl === decl)) decls.push({ sf, decl });
  }
  if (!decls.length) return { kind: 'missing', suggestions: [] };
  if (decls.length > 1) {
    return { kind: 'ambiguous', candidates: decls.map(({ sf, decl }) => ref(sf, decl.getStart(sf))) };
  }
  const { sf, decl } = decls[0];
  const fn = fnOf(decl);
  const up = depth ? callers(sf, decl) : { refs: [], sites: [], siteTotal: 0 };
  const down = depth ? callees(sf, decl, fn) : { refs: [], bodies: [], unresolved: [] };
  return {
    kind: 'found', engine: 'typescript', def: block(sf, decl), types: types(sf, decl, fn),
    callers: up.refs.slice(0, MAX_REFS), callees: down.refs.slice(0, MAX_REFS),
    callerTotal: up.refs.length, calleeTotal: down.refs.length,
    calleeBodies: depth === 2 ? down.bodies.slice(0, MAX_REFS) : [],
    callSites: depth === 2 ? up.sites : [],
    callSiteTotal: depth === 2 ? up.siteTotal : 0,
    unresolved: depth === 2 ? down.unresolved.slice(0, MAX_UNRESOLVED) : [],
    unresolvedTotal: depth === 2 ? down.unresolved.length : 0,
  };
}
parentPort.on('message', ({ id, symbol, path, depth }) => {
  reply(id, () => readSymbol(symbol, path, depth));
});
`;

/** read_symbol through the repo's TypeScript language service, or null when unavailable. */
export function readSymbolTs(
  root: string,
  query: SymbolQuery,
  timeoutMs: number,
): Promise<SymbolResult | null> {
  return askTsWorker<SymbolResult>('symbol', WORKER_SOURCE, root, { ...query }, timeoutMs);
}
