import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type * as Ts from 'typescript';
import { isSecretPath } from '../security/paths.js';
import { distance, walk } from './did-you-mean.js';
import { newDiags } from './post-edit.js';
import { SKIP_DIRS } from './search.js';
import { checkTsFiles } from './ts-check.js';
import { hasRepoTypescript } from './ts-worker.js';
import { refuse, type MovePlan, type MoveRequest, type PlannedFile } from './move-types.js';

/**
 * move_symbol for TS/JS, built on the TypeScript compiler AST (the repo's own typescript
 * when installed, else the bundled one). Everything is syntactic plus scope analysis:
 * definitions, dependencies, importers and cycles are computed exactly for the shapes
 * handled here, and anything outside those shapes refuses with a named reason instead of
 * guessing. When the repo has TypeScript, the finished set is also type-checked as a
 * whole (net-new diagnostics refuse the move).
 */

type TsModule = typeof Ts;

const MAX_FILES = 3_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_IMPORTERS = 100;
const DIAG_TIMEOUT_MS = 15_000;
export const TS_MOVE_EXTENSIONS = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

const tsCache = new Map<string, TsModule | null>();

function loadTs(root: string): TsModule | null {
  const cached = tsCache.get(root);
  if (cached !== undefined) return cached;
  let mod: TsModule | null;
  try {
    mod = createRequire(join(root, 'package.json'))('typescript') as TsModule;
  } catch {
    try {
      mod = createRequire(import.meta.url)('typescript') as TsModule;
    } catch {
      mod = null;
    }
  }
  tsCache.set(root, mod);
  return mod;
}

function compilerOptions(ts: TsModule, root: string): Ts.CompilerOptions {
  const cfgPath = join(root, 'tsconfig.json');
  if (existsSync(cfgPath)) {
    const read = ts.readConfigFile(cfgPath, (f) => ts.sys.readFile(f));
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
      return { ...parsed.options, allowJs: true, checkJs: false, noEmit: true };
    }
  }
  return {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    strict: true,
  };
}

const RESOLVE_EXTS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

/**
 * Whether an import/export node is type-only. TS ≥5.9 spells this `phaseModifier`;
 * older compilers only have the deprecated `isTypeOnly` — read whichever exists.
 */
function isTypePhase(
  ts: TsModule,
  node: Ts.ImportClause | Ts.ImportSpecifier | Ts.ExportSpecifier | Ts.ExportDeclaration,
): boolean {
  const n = node as { phaseModifier?: Ts.SyntaxKind; isTypeOnly?: boolean };
  return n.phaseModifier !== undefined
    ? n.phaseModifier === ts.SyntaxKind.TypeKeyword
    : n.isTypeOnly === true;
}

/** Resolve a module specifier to an absolute file path, or null when it cannot be proven. */
function resolveModule(
  ts: TsModule,
  spec: string,
  containingAbs: string,
  options: Ts.CompilerOptions,
  root: string,
): string | null {
  const host: Ts.ModuleResolutionHost = {
    fileExists: (f) => ts.sys.fileExists(f),
    readFile: (f) => ts.sys.readFile(f),
    directoryExists: (d) => ts.sys.directoryExists(d),
    getCurrentDirectory: () => root,
    getDirectories: (d) => ts.sys.getDirectories(d),
    ...(ts.sys.realpath ? { realpath: (p: string) => ts.sys.realpath?.(p) ?? p } : {}),
  };
  const r = ts.resolveModuleName(spec, containingAbs, options, host);
  if (r.resolvedModule) return resolve(r.resolvedModule.resolvedFileName);
  // Manual fallback for relative specifiers (covers shapes resolveModuleName misses,
  // e.g. extensionless imports under nodenext options).
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(containingAbs), spec);
  const candidates = [
    base,
    ...RESOLVE_EXTS.map((e) => base + e),
    base.replace(/\.(?:js|mjs|cjs)$/, '.ts'),
    base.replace(/\.(?:js|mjs|cjs)$/, '.tsx'),
    base.replace(/\.jsx$/, '.tsx'),
    ...RESOLVE_EXTS.map((e) => join(base, `index${e}`)),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

function scriptKind(ts: TsModule, abs: string): Ts.ScriptKind {
  const ext = extname(abs).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

interface ParsedFile {
  abs: string;
  rel: string;
  text: string;
  sf: Ts.SourceFile;
}

function parseFile(ts: TsModule, abs: string, rel: string, text: string): ParsedFile {
  return {
    abs,
    rel,
    text,
    sf: ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, scriptKind(ts, abs)),
  };
}

function parseError(ts: TsModule, f: ParsedFile): string | null {
  const diags = (f.sf as unknown as { parseDiagnostics?: readonly Ts.DiagnosticWithLocation[] })
    .parseDiagnostics;
  const err = diags?.[0];
  if (!err) return null;
  const line = f.sf.getLineAndCharacterOfPosition(err.start).line + 1;
  return `${f.rel} does not parse (line ${String(line)}: TS${String(err.code)} ${ts.flattenDiagnosticMessageText(err.messageText, ' ')})`;
}

const relOf = (root: string, abs: string): string => relative(root, abs).split(sep).join('/');
const stemOf = (abs: string): string => basename(abs).replace(/\.[cm]?[jt]sx?$/, '');
const isIndexFile = (abs: string): boolean => stemOf(abs) === 'index';

/** Repo TS/JS files (relative paths), capped like the symbol index. */
async function listCodeFiles(root: string): Promise<string[]> {
  return (await walk(root))
    .filter((f) => TS_MOVE_EXTENSIONS.test(f) && !f.split('/').some((s) => SKIP_DIRS.has(s)))
    .filter((f) => !isSecretPath(f))
    .slice(0, MAX_FILES);
}

/** A top-level named declaration. */
interface TopDecl {
  name: string;
  kind: string;
  node: Ts.Statement;
  /** Inline `export` modifier present. */
  exported: boolean;
  /** Inline `export default` on this declaration. */
  isDefault: boolean;
  /**
   * Primary name an importer binds to get this declaration ('default' for default
   * exports, the alias for `export { x as y }`), or null when not exported.
   */
  exportedName: string | null;
  /** Every name this declaration is exported under ('default' included when applicable). */
  exportNames: string[];
  stmtIndex: number;
  /** Variable statement that cannot move alone (several declarators, destructuring). */
  complex?: string;
  /** Type-only declaration (interface, type alias): imports of it can be `import type`. */
  typeOnly: boolean;
}

function hasModifier(ts: TsModule, node: Ts.Node, kind: Ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false)
  );
}

function declKind(ts: TsModule, node: Ts.Statement): string | null {
  if (ts.isFunctionDeclaration(node)) return 'function';
  if (ts.isClassDeclaration(node)) return 'class';
  if (ts.isInterfaceDeclaration(node)) return 'interface';
  if (ts.isTypeAliasDeclaration(node)) return 'type';
  if (ts.isEnumDeclaration(node)) return 'enum';
  if (ts.isVariableStatement(node)) {
    if (node.declarationList.flags & ts.NodeFlags.Const) return 'const';
    if (node.declarationList.flags & ts.NodeFlags.Let) return 'let';
    return 'var';
  }
  return null;
}

/** Every top-level named declaration in a file, with export information. */
function topDecls(ts: TsModule, sf: Ts.SourceFile): TopDecl[] {
  const out: TopDecl[] = [];
  // Local export lists: `export { a, b as c }` (no module specifier).
  const exportAliases = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause) {
      if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements)
          exportAliases.set((el.propertyName ?? el.name).text, el.name.text);
      }
    }
  }
  sf.statements.forEach((stmt, stmtIndex) => {
    const kind = declKind(ts, stmt);
    if (!kind) return;
    const exported = hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(ts, stmt, ts.SyntaxKind.DefaultKeyword);
    const typeOnly = kind === 'interface' || kind === 'type';
    const push = (name: string, complex?: string): void => {
      const alias = exportAliases.get(name);
      const exportNames: string[] = [];
      if (isDefault) exportNames.push('default');
      if (exported && !isDefault) exportNames.push(name);
      if (alias !== undefined && !exportNames.includes(alias)) exportNames.push(alias);
      out.push({
        name,
        kind,
        node: stmt,
        exported,
        isDefault,
        exportedName: isDefault ? 'default' : exported ? name : (alias ?? null),
        exportNames,
        stmtIndex,
        ...(complex ? { complex } : {}),
        typeOnly,
      });
    };
    if (ts.isVariableStatement(stmt)) {
      const decls = stmt.declarationList.declarations;
      for (const d of decls) {
        if (ts.isIdentifier(d.name)) {
          push(
            d.name.text,
            decls.length > 1
              ? 'declared in a multi-declarator statement'
              : hasModifier(ts, stmt, ts.SyntaxKind.DeclareKeyword)
                ? 'an ambient (declare) declaration'
                : undefined,
          );
        } else {
          // Destructuring: record bound names as complex so dependency checks see them.
          const names: string[] = [];
          const collect = (n: Ts.Node): void => {
            if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) names.push(n.name.text);
            ts.forEachChild(n, collect);
          };
          collect(d.name);
          for (const n of names) push(n, 'bound by a destructuring pattern');
        }
      }
      return;
    }
    const nameNode = (stmt as { name?: Ts.Identifier }).name;
    if (nameNode) {
      push(
        nameNode.text,
        hasModifier(ts, stmt, ts.SyntaxKind.DeclareKeyword)
          ? 'an ambient (declare) declaration'
          : undefined,
      );
    }
  });
  return out;
}

/** Names a file exports (inline, via local lists, or via re-export), mapped to how. */
function exportedNames(ts: TsModule, sf: Ts.SourceFile): Map<string, 'local' | 'reexport'> {
  const out = new Map<string, 'local' | 'reexport'>();
  for (const d of topDecls(ts, sf)) if (d.exportedName) out.set(d.exportedName, 'local');
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt) || !stmt.exportClause) continue;
    if (ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements)
        out.set(el.name.text, stmt.moduleSpecifier ? 'reexport' : 'local');
    }
  }
  return out;
}

interface ImportBinding {
  local: string;
  /** 'default', '*', or the imported name. */
  imported: string;
  specifier: string;
  typeOnly: boolean;
  stmt: Ts.ImportDeclaration;
  /** The specifier node for named bindings; the clause name for default; namespace node for '*'. */
  node: Ts.Node;
}

/** All import bindings of a file, by local name. */
function importBindings(ts: TsModule, sf: Ts.SourceFile): Map<string, ImportBinding> {
  const out = new Map<string, ImportBinding>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    const specifier = stmt.moduleSpecifier.text;
    if (clause.name)
      out.set(clause.name.text, {
        local: clause.name.text,
        imported: 'default',
        specifier,
        typeOnly: isTypePhase(ts, clause),
        stmt,
        node: clause.name,
      });
    const nb = clause.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) {
      out.set(nb.name.text, {
        local: nb.name.text,
        imported: '*',
        specifier,
        typeOnly: isTypePhase(ts, clause),
        stmt,
        node: nb,
      });
    } else if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        out.set(el.name.text, {
          local: el.name.text,
          imported: (el.propertyName ?? el.name).text,
          specifier,
          typeOnly: isTypePhase(ts, clause) || isTypePhase(ts, el),
          stmt,
          node: el,
        });
      }
    }
  }
  return out;
}

/** True when an identifier occurrence reads the binding it names (not a declaration or key). */
function isReference(ts: TsModule, id: Ts.Identifier): boolean {
  const p = id.parent;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === id)
    return false;
  if (ts.isBindingElement(p) && p.propertyName === id) return false;
  if (
    (ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isModuleDeclaration(p) ||
      ts.isTypeParameterDeclaration(p)) &&
    p.name === id
  )
    return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isPropertyAssignment(p) && p.name === id) return false;
  if (ts.isShorthandPropertyAssignment(p) && p.name === id) return true;
  if (
    (ts.isPropertySignature(p) ||
      ts.isMethodSignature(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p)) &&
    p.name === id
  )
    return false;
  if (ts.isQualifiedName(p) && p.right === id) return false;
  if (ts.isLabeledStatement(p) && p.label === id) return false;
  if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === id) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return false;
  if (ts.isJsxAttribute(p) && p.name === id) return false;
  if (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p)) {
    if (p.tagName === id) return /^[A-Z]/.test(id.text);
    return false;
  }
  if (ts.isMetaProperty(p)) return false;
  return true;
}

/** True when a reference sits in a type position (`typeof x` counts as a value reference). */
function inTypePosition(ts: TsModule, id: Ts.Identifier): boolean {
  let n: Ts.Node = id;
  for (;;) {
    const p = n.parent;
    if (ts.isTypeQueryNode(p) && p.exprName === n) return false;
    if (ts.isTypeNode(p)) return true;
    if (ts.isStatement(p) || ts.isSourceFile(p)) return false;
    n = p;
  }
}

function bindingNames(ts: TsModule, name: Ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(ts, el.name, out);
}

interface RefScan {
  /** Referenced name -> true when every reference is in a type position. */
  refs: Map<string, boolean>;
  /** Names declared anywhere inside the scanned nodes. */
  locals: Set<string>;
  /** Relative module specifiers used by import()/require()/import-types inside the nodes. */
  innerSpecifiers: { spec: string; node: Ts.StringLiteral }[];
}

/** References and local declarations inside a declaration subtree. */
function scanRefs(ts: TsModule, nodes: readonly Ts.Node[]): RefScan {
  const refs = new Map<string, boolean>();
  const locals = new Set<string>();
  const innerSpecifiers: RefScan['innerSpecifiers'] = [];
  const visit = (n: Ts.Node): void => {
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) bindingNames(ts, n.name, locals);
    if (
      (ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isClassDeclaration(n) ||
        ts.isClassExpression(n) ||
        ts.isInterfaceDeclaration(n) ||
        ts.isTypeAliasDeclaration(n) ||
        ts.isEnumDeclaration(n)) &&
      n.name
    )
      locals.add(n.name.text);
    if (ts.isCatchClause(n) && n.variableDeclaration)
      bindingNames(ts, n.variableDeclaration.name, locals);
    if (ts.isTypeParameterDeclaration(n)) locals.add(n.name.text);
    if (ts.isEnumMember(n) && ts.isIdentifier(n.name)) locals.add(n.name.text);
    if (ts.isImportEqualsDeclaration(n)) locals.add(n.name.text);
    if (ts.isIdentifier(n) && isReference(ts, n)) {
      const typeOnly = inTypePosition(ts, n);
      refs.set(n.text, (refs.get(n.text) ?? true) && typeOnly);
    }
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0])
    )
      innerSpecifiers.push({ spec: n.arguments[0].text, node: n.arguments[0] });
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'require' &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0])
    )
      innerSpecifiers.push({ spec: n.arguments[0].text, node: n.arguments[0] });
    if (
      ts.isImportTypeNode(n) &&
      ts.isLiteralTypeNode(n.argument) &&
      ts.isStringLiteral(n.argument.literal)
    )
      innerSpecifiers.push({ spec: n.argument.literal.text, node: n.argument.literal });
    ts.forEachChild(n, visit);
  };
  for (const n of nodes) visit(n);
  return { refs, locals, innerSpecifiers };
}

/**
 * Names declared by a scope-creating node, for shadowing checks: a reference binds to an
 * import only when no enclosing scope declares the name. `var` hoists to the nearest
 * function/module scope; everything else is block-scoped (ESM/strict semantics).
 */
function scopeDeclares(ts: TsModule, scope: Ts.Node, name: string): boolean {
  const names = new Set<string>();
  const collectVars = (n: Ts.Node): void => {
    if (ts.isFunctionLike(n) && n !== scope) return;
    if (
      ts.isVariableStatement(n) &&
      !(n.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
    )
      for (const d of n.declarationList.declarations) bindingNames(ts, d.name, names);
    ts.forEachChild(n, collectVars);
  };
  if (ts.isFunctionLike(scope)) {
    for (const p of scope.parameters) bindingNames(ts, p.name, names);
    for (const tp of scope.typeParameters ?? []) names.add(tp.name.text);
    if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name)
      names.add(scope.name.text);
    if ('body' in scope && scope.body) collectVars(scope.body);
  }
  if (ts.isClassLike(scope)) {
    for (const tp of scope.typeParameters ?? []) names.add(tp.name.text);
    if (scope.name) names.add(scope.name.text);
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration)
    bindingNames(ts, scope.variableDeclaration.name, names);
  if (ts.isEnumDeclaration(scope))
    for (const m of scope.members) if (ts.isIdentifier(m.name)) names.add(m.name.text);
  const block =
    ts.isBlock(scope) || ts.isModuleBlock(scope) || ts.isSourceFile(scope) ? scope : null;
  if (block) {
    for (const stmt of block.statements) {
      if (ts.isVariableStatement(stmt))
        for (const d of stmt.declarationList.declarations) bindingNames(ts, d.name, names);
      else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt) ||
          ts.isModuleDeclaration(stmt)) &&
        stmt.name
      )
        names.add(stmt.name.text);
      else if (ts.isImportEqualsDeclaration(stmt)) names.add(stmt.name.text);
    }
    if (ts.isSourceFile(scope)) collectVars(scope);
  }
  return names.has(name);
}

/** True when some reference to `name` in the file binds to the module-level import. */
function importBindingUsed(ts: TsModule, sf: Ts.SourceFile, name: string): boolean {
  // Re-exported locally: `export { name }` keeps the import alive.
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    )
      for (const el of stmt.exportClause.elements)
        if ((el.propertyName ?? el.name).text === name) return true;
    if (
      ts.isExportAssignment(stmt) &&
      ts.isIdentifier(stmt.expression) &&
      stmt.expression.text === name
    )
      return true;
  }
  let used = false;
  const visit = (n: Ts.Node): void => {
    if (used) return;
    if (ts.isIdentifier(n) && n.text === name && isReference(ts, n)) {
      let shadowed = false;
      for (let p = n.parent; !ts.isSourceFile(p); p = p.parent) {
        if (
          ts.isFunctionLike(p) ||
          ts.isBlock(p) ||
          ts.isModuleBlock(p) ||
          ts.isCatchClause(p) ||
          ts.isClassLike(p) ||
          ts.isEnumDeclaration(p)
        ) {
          if (scopeDeclares(ts, p, name)) {
            shadowed = true;
            break;
          }
        }
      }
      if (!shadowed) used = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return used;
}

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits; null when they overlap (a bug becomes a refusal, not corruption). */
function applyTextEdits(text: string, edits: readonly TextEdit[]): string | null {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  let minStart = Infinity;
  for (const e of sorted) {
    if (e.end > minStart) return null;
    minStart = e.start;
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

/** Remove a statement and one following newline (at file start, all following blank lines). */
function removeStatementEdit(text: string, stmt: Ts.Statement): TextEdit {
  const start = stmt.getStart();
  let end = stmt.getEnd();
  if (text[end] === '\n') end++;
  if (text.slice(0, start).trim() === '') {
    const parent = stmt.parent;
    const nextStart =
      'statements' in parent
        ? ((parent.statements as readonly Ts.Statement[])
            .find((s) => s.getStart() > start)
            ?.getStart() ?? text.length)
        : text.length;
    while (end < nextStart && text[end] === '\n') end++;
    return { start: 0, end, text: '' };
  }
  return { start, end, text: '' };
}

const hasComment = (text: string): boolean => text.includes('//') || text.includes('/*');

/**
 * Edit removing one named specifier from an import/export statement. Returns 'statement'
 * when the whole statement should go, 'bindings' when only the `{...}` part goes (a
 * default import remains), or the surgical edit. Null when a comment makes it unsafe.
 */
function removeSpecifier(
  ts: TsModule,
  text: string,
  stmt: Ts.ImportDeclaration | Ts.ExportDeclaration,
  spec: Ts.ImportSpecifier | Ts.ExportSpecifier,
): TextEdit | 'statement' | 'bindings' | null {
  const stmtText = text.slice(stmt.getStart(), stmt.getEnd());
  if (hasComment(stmtText)) return null;
  const elements = ts.isImportDeclaration(stmt)
    ? stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)
      ? stmt.importClause.namedBindings.elements
      : []
    : stmt.exportClause && ts.isNamedExports(stmt.exportClause)
      ? stmt.exportClause.elements
      : [];
  const idx = elements.indexOf(spec as never);
  if (idx < 0) return null;
  if (elements.length === 1) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.name) return 'bindings';
    return 'statement';
  }
  if (idx < elements.length - 1) {
    const next = elements[idx + 1];
    if (!next) return null;
    return { start: spec.getStart(), end: next.getStart(), text: '' };
  }
  const prev = elements[idx - 1];
  if (!prev) return null;
  return { start: prev.getEnd(), end: spec.getEnd(), text: '' };
}

/** Edit removing the `{...}` bindings of an import that keeps its default binding. */
function removeBindingsEdit(stmt: Ts.ImportDeclaration): TextEdit | null {
  const clause = stmt.importClause;
  if (!clause?.name || !clause.namedBindings) return null;
  return { start: clause.name.getEnd(), end: clause.namedBindings.getEnd(), text: '' };
}

/** Edit removing the default binding of an import that keeps named bindings. */
function removeDefaultEdit(stmt: Ts.ImportDeclaration): TextEdit | null {
  const clause = stmt.importClause;
  if (!clause?.name || !clause.namedBindings) return null;
  return { start: clause.name.getStart(), end: clause.namedBindings.getStart(), text: '' };
}

/** Specifier text for a named import/export binding. */
function specifierText(imported: string, local: string, typeOnly: boolean): string {
  const name = imported === local ? local : `${imported} as ${local}`;
  return typeOnly ? `type ${name}` : name;
}

/** Edit inserting a named specifier into an import/export statement's braces. */
function addSpecifierEdit(
  ts: TsModule,
  stmt: Ts.ImportDeclaration | Ts.ExportDeclaration,
  specText: string,
): TextEdit | null {
  if (ts.isImportDeclaration(stmt)) {
    const clause = stmt.importClause;
    if (!clause) return null;
    const nb = clause.namedBindings;
    if (nb && ts.isNamedImports(nb))
      return {
        start: nb.getEnd() - 1,
        end: nb.getEnd() - 1,
        text: nb.elements.length ? `, ${specText}` : specText,
      };
    if (nb) return null; // namespace import: cannot merge
    if (clause.name)
      return { start: clause.name.getEnd(), end: clause.name.getEnd(), text: `, { ${specText} }` };
    return null;
  }
  const clause = stmt.exportClause;
  if (clause && ts.isNamedExports(clause))
    return {
      start: clause.getEnd() - 1,
      end: clause.getEnd() - 1,
      text: clause.elements.length ? `, ${specText}` : specText,
    };
  return null;
}

/** Where a new import statement goes: after the last import, else before the first statement. */
function importInsertEdit(
  ts: TsModule,
  sf: Ts.SourceFile,
  text: string,
  stmtText: string,
): TextEdit {
  let lastImport: Ts.ImportDeclaration | undefined;
  for (const stmt of sf.statements) if (ts.isImportDeclaration(stmt)) lastImport = stmt;
  if (lastImport) {
    const at = lastImport.getEnd();
    return { start: at, end: at, text: `\n${stmtText}` };
  }
  const first = sf.statements[0];
  if (first) {
    const at = first.getStart();
    return { start: at, end: at, text: `${stmtText}\n\n` };
  }
  return { start: 0, end: 0, text: text ? `${stmtText}\n` : `${stmtText}\n` };
}

/**
 * Insert new import statements, folding into the removal edit when the last import
 * itself is being removed (an insert at its end would overlap the removal).
 */
function insertImportsEdit(
  ts: TsModule,
  sf: Ts.SourceFile,
  text: string,
  stmtText: string,
  removals: ReadonlyMap<Ts.Statement, TextEdit>,
): TextEdit | null {
  let lastImport: Ts.ImportDeclaration | undefined;
  for (const stmt of sf.statements) if (ts.isImportDeclaration(stmt)) lastImport = stmt;
  if (lastImport) {
    const removal = removals.get(lastImport);
    if (removal) {
      removal.start = lastImport.getStart();
      removal.end = lastImport.getEnd();
      removal.text = stmtText;
      return null;
    }
  }
  return importInsertEdit(ts, sf, text, stmtText);
}

/** Quote and semicolon style of a file's imports. */
function fileStyle(ts: TsModule, f: ParsedFile): { quote: string; semi: boolean } {
  for (const stmt of f.sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const raw = f.text.slice(stmt.moduleSpecifier.getStart(), stmt.moduleSpecifier.getEnd());
      return { quote: raw.startsWith('"') ? '"' : "'", semi: f.text[stmt.getEnd() - 1] === ';' };
    }
  }
  return { quote: "'", semi: true };
}

type SpecStyle = 'ext' | 'bare';

function styleOfSpecifier(spec: string): SpecStyle {
  return /\.(?:[cm]?[jt]sx?)$/.test(spec) ? 'ext' : 'bare';
}

/** A relative specifier from one file to another, in the given extension style. */
function specifierFor(fromAbs: string, toAbs: string, style: SpecStyle): string {
  let rel = relative(dirname(fromAbs), toAbs).split(sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  if (style === 'bare') return rel.replace(/\.(?:[cm]?[jt]sx?)$/, '');
  return rel
    .replace(/\.tsx$/, '.js')
    .replace(/\.ts$/, '.js')
    .replace(/\.mts$/, '.mjs')
    .replace(/\.cts$/, '.cjs')
    .replace(/\.jsx$/, '.js');
}

/** Extension style for new imports in a file: its own relative imports, else tsconfig, else ext. */
function newImportStyle(ts: TsModule, f: ParsedFile, options: Ts.CompilerOptions): SpecStyle {
  for (const stmt of f.sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text.startsWith('.')
    )
      return styleOfSpecifier(stmt.moduleSpecifier.text);
  }
  const mr = options.moduleResolution;
  if (mr === ts.ModuleResolutionKind.Node16 || mr === ts.ModuleResolutionKind.NodeNext)
    return 'ext';
  return 'ext';
}

function importStatementText(
  style: { quote: string; semi: boolean },
  spec: string,
  bindings: string,
  typeOnly: boolean,
): string {
  return `import ${typeOnly ? 'type ' : ''}${bindings} from ${style.quote}${spec}${style.quote}${style.semi ? ';' : ''}`;
}

function exportFromText(
  style: { quote: string; semi: boolean },
  spec: string,
  bindings: string,
): string {
  return `export { ${bindings} } from ${style.quote}${spec}${style.quote}${style.semi ? ';' : ''}`;
}

interface Dep {
  /** Local name the moved code references. */
  name: string;
  /** Every reference is in a type position, so `import type` suffices. */
  typeOnly: boolean;
  /** Defined in the source file: target imports `importedName` from source. */
  fromSource?: { importedName: string };
  /** Imported by the source file: target imports it from the same module. */
  fromModule?: { specifier: string; imported: string; resolved: string | null };
}

interface MoveContext {
  ts: TsModule;
  root: string;
  options: Ts.CompilerOptions;
  req: MoveRequest;
  source: ParsedFile;
  target: ParsedFile | null; // null: target file does not exist yet
  decl: TopDecl;
  declNodes: Ts.Statement[];
  spanStart: number;
  spanEnd: number;
  movedText: string;
  /** Extra export lines the target needs (alias exports the moved text cannot carry inline). */
  targetExportLines: string[];
  deps: Dep[];
}

const lineOf = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** Span of a declaration unit, extended over directly attached leading comments. */
function declSpan(ts: TsModule, f: ParsedFile, nodes: readonly Ts.Statement[]): [number, number] {
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (!first || !last) return [0, 0];
  let start = first.getStart();
  const ranges = ts.getLeadingCommentRanges(f.text, first.getFullStart()) ?? [];
  for (let i = ranges.length - 1; i >= 0; i--) {
    const r = ranges[i];
    if (!r) break;
    const between = f.text.slice(r.end, start);
    if ((between.match(/\n/g) ?? []).length <= 1) start = r.pos;
    else break;
  }
  return [start, last.getEnd()];
}

/** Where an `export` keyword goes: after any decorators, else at the declaration start. */
function exportInsertAt(ts: TsModule, node: Ts.Statement): number {
  const decs = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  const last = decs?.[decs.length - 1];
  return last ? last.getEnd() + 1 : node.getStart();
}

/** The moved text: verbatim span, with export keywords adjusted to keep the public surface. */
function buildMovedText(
  ts: TsModule,
  f: ParsedFile,
  decl: TopDecl,
  spanStart: number,
  spanEnd: number,
  innerEdits: readonly TextEdit[],
): { text: string; exportLines: string[] } | null {
  const span = f.text.slice(spanStart, spanEnd);
  const exportLines: string[] = [];
  const edits: TextEdit[] = [...innerEdits];
  const insertKeyword = (kw: string): void => {
    const at = exportInsertAt(ts, decl.node) - spanStart;
    edits.push({ start: at, end: at, text: `${kw} ` });
  };
  if (decl.isDefault) {
    // Verbatim keeps `export default`; a list export under another name needs its own line.
    for (const n of decl.exportNames)
      if (n !== 'default')
        exportLines.push(
          n === decl.name ? `export { ${decl.name} };` : `export { ${decl.name} as ${n} };`,
        );
  } else if (!decl.exported) {
    const alias = decl.exportNames[0];
    if (alias === 'default') insertKeyword('export default');
    else if (alias === decl.name) insertKeyword('export');
    else if (alias !== undefined) exportLines.push(`export { ${decl.name} as ${alias} };`);
  }
  const text = applyTextEdits(span, edits);
  return text === null ? null : { text, exportLines };
}

/** Nested (non-top-level) declaration of `name` in a file, for refusal messages. */
function nestedDeclLine(ts: TsModule, sf: Ts.SourceFile, name: string): number | null {
  let found: number | null = null;
  const visit = (n: Ts.Node): void => {
    if (found !== null) return;
    const isDecl =
      ts.isFunctionDeclaration(n) ||
      ts.isClassDeclaration(n) ||
      ts.isMethodDeclaration(n) ||
      ts.isGetAccessorDeclaration(n) ||
      ts.isSetAccessorDeclaration(n) ||
      ts.isVariableDeclaration(n);
    if (isDecl && n.name && ts.isIdentifier(n.name) && n.name.text === name) {
      found = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
      return;
    }
    ts.forEachChild(n, visit);
  };
  for (const stmt of sf.statements) ts.forEachChild(stmt, visit);
  return found;
}

function closeNames(names: readonly string[], want: string): string[] {
  const limit = Math.max(2, Math.floor(want.length / 3));
  return names
    .map((n) => ({ n, d: distance(want.toLowerCase(), n.toLowerCase()) }))
    .filter(({ d }) => d <= limit)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map(({ n }) => n);
}

/** Find and vet the declaration to move; returns the context or a refusal. */
function findDecl(
  ts: TsModule,
  req: MoveRequest,
  source: ParsedFile,
  target: ParsedFile | null,
  otherFiles: readonly ParsedFile[],
): { decl: TopDecl; nodes: Ts.Statement[] } | { refusal: string } {
  const { symbol } = req;
  for (const stmt of source.sf.statements) {
    if (ts.isExportAssignment(stmt) && stmt.isExportEquals)
      return {
        refusal: `${req.from} uses \`export =\`; move_symbol cannot rewrite that module shape`,
      };
    if (
      ts.isExportAssignment(stmt) &&
      ts.isIdentifier(stmt.expression) &&
      stmt.expression.text === symbol
    )
      return {
        refusal: `${symbol} is exported via a separate \`export default ${symbol}\` statement in ${req.from}; inline it (\`export default function ${symbol}...\`) and retry`,
      };
  }
  const decls = topDecls(ts, source.sf).filter((d) => d.name === symbol);
  if (!decls.length) {
    const nested = nestedDeclLine(ts, source.sf, symbol);
    if (nested !== null)
      return {
        refusal: `only top-level symbols can move; ${symbol} is nested in ${req.from} (line ${String(nested)})`,
      };
    const elsewhere = otherFiles
      .filter((f) => f.abs !== source.abs && topDecls(ts, f.sf).some((d) => d.name === symbol))
      .map((f) => f.rel)
      .slice(0, 5);
    const near = closeNames(
      topDecls(ts, source.sf).map((d) => d.name),
      symbol,
    );
    const hints = [
      elsewhere.length ? `defined in: ${elsewhere.join(', ')}` : '',
      near.length ? `close names in ${req.from}: ${near.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    return {
      refusal: `no top-level definition of ${symbol} in ${req.from}${hints ? ` (${hints})` : ''}`,
    };
  }
  const first = decls[0];
  if (!first) return { refusal: `no top-level definition of ${symbol} in ${req.from}` };
  if (first.complex)
    return { refusal: `${symbol} is ${first.complex} in ${req.from}; it cannot move on its own` };
  let nodes: Ts.Statement[] = [first.node];
  if (decls.length > 1) {
    const bodies = decls.filter(
      (d) => ts.isFunctionDeclaration(d.node) && d.node.body !== undefined,
    ).length;
    const overloads =
      decls.every((d) => ts.isFunctionDeclaration(d.node)) &&
      bodies <= 1 &&
      decls.every((d, i) => i === 0 || d.stmtIndex === (decls[i - 1]?.stmtIndex ?? -1) + 1);
    if (!overloads) {
      const lines = decls.map((d) => String(lineOf(source.text, d.node.getStart()))).join(', ');
      return {
        refusal: `${symbol} is defined ${String(decls.length)} times in ${req.from} (lines ${lines}); move_symbol needs exactly one definition (consecutive function overloads move together)`,
      };
    }
    nodes = decls.map((d) => d.node);
  }
  if (target) {
    const targetDecls = topDecls(ts, target.sf);
    if (targetDecls.some((d) => d.name === symbol))
      return { refusal: `${req.to} already declares ${symbol}` };
    if (importBindings(ts, target.sf).has(symbol))
      return { refusal: `${req.to} already imports a binding named ${symbol}` };
    const targetExports = exportedNames(ts, target.sf);
    for (const n of first.exportNames)
      if (targetExports.get(n) === 'reexport')
        return { refusal: `${req.to} already re-exports ${n} from another module` };
    if (first.isDefault) {
      const targetDefault =
        targetDecls.some((d) => d.isDefault) ||
        target.sf.statements.some((s) => ts.isExportAssignment(s));
      if (targetDefault) return { refusal: `${req.to} already has a default export` };
    }
  }
  return { decl: first, nodes };
}

/** Classify everything the moved code references; unprovable references refuse. */
function analyzeDeps(ctx: MoveContext, scan: RefScan): Dep[] | { refusal: string } {
  const { ts, req, source, target } = ctx;
  const sourceByName = new Map(topDecls(ts, source.sf).map((d) => [d.name, d]));
  const sourceImports = importBindings(ts, source.sf);
  const targetByName = new Map(target ? topDecls(ts, target.sf).map((d) => [d.name, d]) : []);
  const targetImports = target ? importBindings(ts, target.sf) : new Map();
  const deps: Dep[] = [];
  for (const [name, allTypeOnly] of scan.refs) {
    if (name === req.symbol) continue;
    if (scan.locals.has(name)) {
      if (sourceByName.has(name) || sourceImports.has(name))
        return {
          refusal: `${req.symbol} both declares and references ${name}, which also exists at ${req.from} top level; rename the local one first so the binding is unambiguous`,
        };
      continue;
    }
    const srcDecl = sourceByName.get(name);
    if (srcDecl) {
      if (!srcDecl.exportedName)
        return {
          refusal: `${req.symbol} depends on ${name}, which ${req.from} does not export; export ${name} or move it too`,
        };
      if (targetByName.has(name) || targetImports.has(name))
        return {
          refusal: `${req.to} already declares or imports ${name}, which ${req.symbol} needs from ${req.from}`,
        };
      deps.push({
        name,
        typeOnly: allTypeOnly,
        fromSource: { importedName: srcDecl.exportedName },
      });
      continue;
    }
    const binding = sourceImports.get(name);
    if (binding) {
      const resolved = resolveModule(ts, binding.specifier, source.abs, ctx.options, ctx.root);
      if (resolved === req.toAbs) {
        if (binding.imported === '*')
          return {
            refusal: `${req.symbol} uses the namespace import ${name} of ${req.to} itself; inline those uses first`,
          };
        const targetDecl =
          binding.imported === 'default'
            ? [...targetByName.values()].find((d) => d.isDefault)
            : targetByName.get(binding.imported);
        if (targetDecl?.name === name) continue; // already local in target
        if (targetDecl)
          return {
            refusal: `${req.symbol} depends on ${name}, defined in ${req.to} as ${targetDecl.name}; rename one so the names match`,
          };
        // Target re-exports it from elsewhere: depend on that module directly.
        const reexport = target ? findReexport(ts, target, binding.imported) : null;
        if (reexport && target) {
          deps.push({
            name,
            typeOnly: allTypeOnly || binding.typeOnly,
            fromModule: {
              specifier: reexport.specifier,
              imported: reexport.imported,
              resolved: resolveModule(ts, reexport.specifier, target.abs, ctx.options, ctx.root),
            },
          });
          continue;
        }
        return {
          refusal: `${req.symbol} depends on ${name} from ${req.to}, but ${req.to} does not define ${binding.imported}`,
        };
      }
      if (!resolved && binding.specifier.startsWith('.'))
        return {
          refusal: `${req.symbol} depends on ${name} from '${binding.specifier}', which does not resolve`,
        };
      deps.push({
        name,
        typeOnly: allTypeOnly || binding.typeOnly,
        fromModule: { specifier: binding.specifier, imported: binding.imported, resolved },
      });
      continue;
    }
    if (targetByName.has(name) || targetImports.has(name))
      return {
        refusal: `${req.symbol} references ${name}, undeclared in ${req.from} but declared in ${req.to}; moving would silently rebind it`,
      };
    // Otherwise a global (console, Promise, ...): behaves the same in the target.
  }
  return deps;
}

/** When `file` re-exports `imported` from another module, where it comes from. */
function findReexport(
  ts: TsModule,
  file: ParsedFile,
  imported: string,
): { specifier: string; imported: string } | null {
  for (const stmt of file.sf.statements) {
    if (
      !ts.isExportDeclaration(stmt) ||
      !stmt.moduleSpecifier ||
      !ts.isStringLiteral(stmt.moduleSpecifier)
    )
      continue;
    if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue;
    for (const el of stmt.exportClause.elements) {
      if (el.name.text === imported)
        return {
          specifier: stmt.moduleSpecifier.text,
          imported: (el.propertyName ?? el.name).text,
        };
    }
  }
  return null;
}

interface FileWork {
  edits: TextEdit[];
  notes: string[];
  /** An import-from-source statement that survives specifier removal (target dep merging). */
  survivingSourceImport: Ts.ImportDeclaration | null;
  /** Whole-statement removal edits by statement, so inserts can fold into them. */
  removals: Map<Ts.Statement, TextEdit>;
}

const specStem = (spec: string): string => basename(spec).replace(/\.(?:[cm]?[jt]sx?)$/, '');

/** Rewrite one file's imports/re-exports of the moved symbol from source to target. */
function processImporter(
  ctx: MoveContext,
  f: ParsedFile,
  isTarget: boolean,
): FileWork | { refusal: string } {
  const { ts, req } = ctx;
  const style = fileStyle(ts, f);
  const exportNames = new Set(ctx.decl.exportNames);
  const edits: TextEdit[] = [];
  const removals = new Map<Ts.Statement, TextEdit>();
  const notes: string[] = [];
  const newStmts: string[] = [];
  let survivingSourceImport: Ts.ImportDeclaration | null = null;

  const removeStatement = (stmt: Ts.Statement): void => {
    const e = removeStatementEdit(f.text, stmt);
    removals.set(stmt, e);
    edits.push(e);
  };

  const resolvedOf = (spec: string): string | null =>
    resolveModule(ts, spec, f.abs, ctx.options, ctx.root);
  const targetSpec = (oldSpec: string): string =>
    specifierFor(f.abs, req.toAbs, styleOfSpecifier(oldSpec));

  const targetImports = f.sf.statements.filter(
    (s): s is Ts.ImportDeclaration =>
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      resolvedOf(s.moduleSpecifier.text) === req.toAbs,
  );
  const targetExports = f.sf.statements.filter(
    (s): s is Ts.ExportDeclaration =>
      ts.isExportDeclaration(s) &&
      !!s.moduleSpecifier &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      resolvedOf(s.moduleSpecifier.text) === req.toAbs,
  );
  const addedSpecs = new Set<string>();

  const addToTargetImport = (
    imported: string,
    local: string,
    typeOnly: boolean,
    oldSpec: string,
  ): void => {
    const key = `import:${imported}:${local}`;
    if (addedSpecs.has(key)) return;
    addedSpecs.add(key);
    if (imported === 'default') {
      const host = targetImports.find(
        (s) =>
          s.importClause &&
          !s.importClause.name &&
          s.importClause.namedBindings &&
          ts.isNamedImports(s.importClause.namedBindings) &&
          isTypePhase(ts, s.importClause) === typeOnly,
      );
      if (host?.importClause?.namedBindings) {
        const at = host.importClause.namedBindings.getStart();
        edits.push({ start: at, end: at, text: `${local}, ` });
        return;
      }
      newStmts.push(importStatementText(style, targetSpec(oldSpec), local, typeOnly));
      return;
    }
    const host = targetImports.find((s) => {
      const c = s.importClause;
      if (!c || (isTypePhase(ts, c) && !typeOnly)) return false;
      if (!c.namedBindings) return !!c.name;
      return ts.isNamedImports(c.namedBindings);
    });
    if (host) {
      const specText = specifierText(
        imported,
        local,
        typeOnly && !(host.importClause && isTypePhase(ts, host.importClause)),
      );
      const edit = addSpecifierEdit(ts, host, specText);
      if (edit) {
        edits.push(edit);
        return;
      }
    }
    newStmts.push(
      importStatementText(
        style,
        targetSpec(oldSpec),
        `{ ${specifierText(imported, local, false)} }`,
        typeOnly,
      ),
    );
  };

  const addToTargetExport = (
    imported: string,
    local: string,
    typeOnly: boolean,
    oldSpec: string,
    afterStmt: Ts.Statement,
  ): void => {
    const key = `export:${imported}:${local}`;
    if (addedSpecs.has(key)) return;
    addedSpecs.add(key);
    const host = targetExports.find(
      (s) =>
        s.exportClause && ts.isNamedExports(s.exportClause) && (!isTypePhase(ts, s) || typeOnly),
    );
    if (host) {
      const specText = specifierText(imported, local, typeOnly && !isTypePhase(ts, host));
      const edit = addSpecifierEdit(ts, host, specText);
      if (edit) {
        edits.push(edit);
        return;
      }
    }
    const exportText = `${typeOnly ? 'export type' : 'export'} { ${specifierText(imported, local, false)} } from ${style.quote}${targetSpec(oldSpec)}${style.quote}${style.semi ? ';' : ''}`;
    const removal = removals.get(afterStmt);
    if (removal?.text === '') {
      removal.start = afterStmt.getStart();
      removal.end = afterStmt.getEnd();
      removal.text = exportText;
      return;
    }
    const at = afterStmt.getEnd();
    edits.push({ start: at, end: at, text: `\n${exportText}` });
  };

  const possibleAlias = (spec: string, resolved: string | null, touchesSymbol: boolean): boolean =>
    !spec.startsWith('.') && !resolved && touchesSymbol && specStem(spec) === stemOf(req.fromAbs);

  const removeSpec = (
    stmt: Ts.ImportDeclaration | Ts.ExportDeclaration,
    spec: Ts.ImportSpecifier | Ts.ExportSpecifier,
  ): string | null => {
    const r = removeSpecifier(ts, f.text, stmt, spec);
    if (r === null)
      return `an import/export of ${req.symbol} in ${f.rel} contains a comment; rewrite it by hand first`;
    if (r === 'statement') removeStatement(stmt);
    else if (r === 'bindings') {
      const e = ts.isImportDeclaration(stmt) ? removeBindingsEdit(stmt) : null;
      if (!e) return `cannot rewrite an import of ${req.symbol} in ${f.rel}`;
      edits.push(e);
    } else edits.push(r);
    return null;
  };

  /** Whole-statement removal when every specifier moves; comments block it. */
  const removeWhole = (stmt: Ts.ImportDeclaration | Ts.ExportDeclaration): string | null => {
    if (hasComment(f.text.slice(stmt.getStart(), stmt.getEnd())))
      return `an import/export of ${req.symbol} in ${f.rel} contains a comment; rewrite it by hand first`;
    removeStatement(stmt);
    return null;
  };

  for (const stmt of f.sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const resolved = resolvedOf(spec);
      const clause = stmt.importClause;
      const namedTouches =
        clause?.namedBindings !== undefined &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.some((el) =>
          exportNames.has((el.propertyName ?? el.name).text),
        );
      const touches = namedTouches || (ctx.decl.isDefault && clause?.name !== undefined);
      if (resolved !== req.fromAbs) {
        if (possibleAlias(spec, resolved, touches))
          return {
            refusal: `${f.rel} imports ${req.symbol} via '${spec}', which may be a path alias for ${req.from}; move_symbol cannot prove where it resolves`,
          };
        continue;
      }
      if (!clause) continue; // side-effect import: source still exists
      const nb = clause.namedBindings;
      const namedMatching =
        nb && ts.isNamedImports(nb)
          ? nb.elements.filter((el) => exportNames.has((el.propertyName ?? el.name).text))
          : [];
      const namedAll =
        !!nb &&
        ts.isNamedImports(nb) &&
        nb.elements.length > 0 &&
        namedMatching.length === nb.elements.length;
      const defaultMoves = !!clause.name && ctx.decl.isDefault;
      let statementGone = false;
      let removedHere = false;
      if (defaultMoves && (!nb || namedAll)) {
        const err = removeWhole(stmt);
        if (err) return { refusal: err };
        statementGone = true;
        removedHere = true;
        if (!isTarget) {
          addToTargetImport('default', clause.name.text, isTypePhase(ts, clause), spec);
          notes.push(`default import now from ${req.to}`);
        }
        for (const el of namedMatching) {
          if (!isTarget) {
            addToTargetImport(
              (el.propertyName ?? el.name).text,
              el.name.text,
              isTypePhase(ts, clause) || isTypePhase(ts, el),
              spec,
            );
            notes.push(`import of ${(el.propertyName ?? el.name).text} now from ${req.to}`);
          }
        }
      } else {
        if (defaultMoves) {
          const e = removeDefaultEdit(stmt);
          if (!e) return { refusal: `cannot rewrite the default import in ${f.rel}` };
          edits.push(e);
          removedHere = true;
          if (!isTarget) {
            addToTargetImport('default', clause.name.text, isTypePhase(ts, clause), spec);
            notes.push(`default import now from ${req.to}`);
          }
        }
        if (nb && ts.isNamespaceImport(nb)) {
          const usage = namespaceUsage(ts, f.sf, nb.name.text, exportNames);
          if (usage === 'symbol')
            return {
              refusal: `${f.rel} accesses ${req.symbol} through a namespace import of ${req.from}; import it by name first`,
            };
          if (usage === 'value')
            return {
              refusal: `${f.rel} uses the namespace import of ${req.from} as a value; move_symbol cannot prove ${req.symbol} is untouched`,
            };
        } else if (nb && ts.isNamedImports(nb) && namedMatching.length > 0) {
          if (namedAll && !clause.name) {
            const err = removeWhole(stmt);
            if (err) return { refusal: err };
            statementGone = true;
          } else if (namedAll && clause.name) {
            const e = removeBindingsEdit(stmt);
            if (!e) return { refusal: `cannot rewrite an import of ${req.symbol} in ${f.rel}` };
            edits.push(e);
          } else {
            for (const el of namedMatching) {
              const err = removeSpec(stmt, el);
              if (err) return { refusal: err };
            }
          }
          removedHere = true;
          for (const el of namedMatching) {
            if (!isTarget) {
              addToTargetImport(
                (el.propertyName ?? el.name).text,
                el.name.text,
                isTypePhase(ts, clause) || isTypePhase(ts, el),
                spec,
              );
              notes.push(`import of ${(el.propertyName ?? el.name).text} now from ${req.to}`);
            }
          }
        }
      }
      if (!statementGone) {
        const namedLeft =
          nb && ts.isNamedImports(nb)
            ? nb.elements.some((el) => !exportNames.has((el.propertyName ?? el.name).text))
            : false;
        const defaultLeft = !!clause.name && !defaultMoves;
        if (!removedHere || namedLeft || defaultLeft) survivingSourceImport = stmt;
      }
      continue;
    }
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text;
      const resolved = resolvedOf(spec);
      const clause = stmt.exportClause;
      const touches =
        !clause ||
        (ts.isNamedExports(clause) &&
          clause.elements.some((el) => exportNames.has((el.propertyName ?? el.name).text)));
      if (resolved !== req.fromAbs) {
        if (possibleAlias(spec, resolved, touches))
          return {
            refusal: `${f.rel} re-exports via '${spec}', which may be a path alias for ${req.from}; move_symbol cannot prove where it resolves`,
          };
        continue;
      }
      if (!clause) {
        // `export * from source`: preserve the surface with an explicit re-export.
        if (isTarget) continue;
        const fileExports = exportedNames(ts, f.sf);
        for (const n of exportNames) {
          if (n === 'default' || fileExports.has(n)) continue;
          const at = stmt.getEnd();
          edits.push({
            start: at,
            end: at,
            text: `\n${exportFromText(style, targetSpec(spec), n)}`,
          });
          notes.push(`re-export of ${n} preserved from ${req.to}`);
        }
        continue;
      }
      if (ts.isNamespaceExport(clause))
        return {
          refusal: `${f.rel} re-exports ${req.from} as a namespace; move_symbol cannot split it`,
        };
      const matching = clause.elements.filter((el) =>
        exportNames.has((el.propertyName ?? el.name).text),
      );
      if (matching.length === clause.elements.length && matching.length > 0) {
        const err = removeWhole(stmt);
        if (err) return { refusal: err };
      } else {
        for (const el of matching) {
          const err = removeSpec(stmt, el);
          if (err) return { refusal: err };
        }
      }
      for (const el of matching) {
        if (!isTarget) {
          addToTargetExport(
            (el.propertyName ?? el.name).text,
            el.name.text,
            isTypePhase(ts, stmt),
            spec,
            stmt,
          );
          notes.push(`re-export of ${(el.propertyName ?? el.name).text} now from ${req.to}`);
        }
      }
    }
  }

  if (
    dynamicImportOfSource(ts, f, resolvedOf, req.fromAbs) &&
    mentionsSymbol(ts, f, req.symbol, exportNames)
  )
    return {
      refusal: `${f.rel} loads ${req.from} dynamically and mentions ${req.symbol}; move_symbol cannot prove the dynamic use`,
    };

  if (newStmts.length) {
    const e = insertImportsEdit(ts, f.sf, f.text, newStmts.join('\n'), removals);
    if (e) edits.push(e);
  }
  return { edits, notes, survivingSourceImport, removals };
}

/** How a namespace binding is used: accesses the moved symbol, used as a value, or safe. */
function namespaceUsage(
  ts: TsModule,
  sf: Ts.SourceFile,
  local: string,
  exportNames: ReadonlySet<string>,
): 'symbol' | 'value' | 'safe' {
  const usage = { kind: 'safe' as 'symbol' | 'value' | 'safe' };
  const visit = (n: Ts.Node): void => {
    if (usage.kind === 'symbol') return;
    if (ts.isIdentifier(n) && n.text === local && isReference(ts, n)) {
      const p = n.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === n) {
        if (exportNames.has(p.name.text)) usage.kind = 'symbol';
      } else if (ts.isQualifiedName(p) && p.left === n) {
        if (exportNames.has(p.right.text)) usage.kind = 'symbol';
      } else {
        usage.kind = 'value';
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (usage.kind === 'safe') {
    for (const stmt of sf.statements) {
      if (
        ts.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      )
        for (const el of stmt.exportClause.elements)
          if ((el.propertyName ?? el.name).text === local) return 'value';
    }
  }
  return usage.kind;
}

function dynamicImportOfSource(
  ts: TsModule,
  f: ParsedFile,
  resolvedOf: (spec: string) => string | null,
  fromAbs: string,
): boolean {
  let hit = false;
  const visit = (n: Ts.Node): void => {
    if (hit) return;
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === 'require')) &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0]) &&
      resolvedOf(n.arguments[0].text) === fromAbs
    )
      hit = true;
    if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference) &&
      ts.isStringLiteral(n.moduleReference.expression) &&
      resolvedOf(n.moduleReference.expression.text) === fromAbs
    )
      hit = true;
    ts.forEachChild(n, visit);
  };
  visit(f.sf);
  return hit;
}

function mentionsSymbol(
  ts: TsModule,
  f: ParsedFile,
  symbol: string,
  exportNames: ReadonlySet<string>,
): boolean {
  let hit = false;
  const visit = (n: Ts.Node): void => {
    if (hit) return;
    if (ts.isIdentifier(n) && (n.text === symbol || exportNames.has(n.text))) hit = true;
    if (ts.isStringLiteral(n) && (n.text === symbol || exportNames.has(n.text))) hit = true;
    ts.forEachChild(n, visit);
  };
  visit(f.sf);
  return hit;
}

/** Import statements the target needs for the moved code's dependencies. */
function depImportEdits(
  ctx: MoveContext,
  work: FileWork | null,
): { edits: TextEdit[]; added: string[]; newStmts: string[] } {
  const { ts, req, target } = ctx;
  const edits: TextEdit[] = [];
  const added: string[] = [];
  const newStmts: string[] = [];
  const style = target ? fileStyle(ts, target) : { quote: "'", semi: true };
  const targetImports = target
    ? target.sf.statements.filter(
        (s): s is Ts.ImportDeclaration =>
          ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier),
      )
    : [];
  const resolvedOf = (spec: string, fromAbs: string): string | null =>
    resolveModule(ts, spec, fromAbs, ctx.options, ctx.root);
  const specFor = (resolvedAbs: string): string => {
    const existing = targetImports.find(
      (s) =>
        ts.isStringLiteral(s.moduleSpecifier) &&
        resolvedOf(s.moduleSpecifier.text, req.toAbs) === resolvedAbs,
    );
    const st =
      existing && ts.isStringLiteral(existing.moduleSpecifier)
        ? styleOfSpecifier(existing.moduleSpecifier.text)
        : target
          ? newImportStyle(ts, target, ctx.options)
          : 'ext';
    return specifierFor(req.toAbs, resolvedAbs, st);
  };

  const addNamed = (
    host: Ts.ImportDeclaration | null,
    spec: string,
    named: { imported: string; local: string; typeOnly: boolean }[],
    def: { local: string; typeOnly: boolean } | null,
  ): void => {
    if (host) {
      let merged = true;
      if (def) {
        const clause = host.importClause;
        if (
          clause &&
          !clause.name &&
          clause.namedBindings &&
          isTypePhase(ts, clause) === def.typeOnly
        ) {
          const at = clause.namedBindings.getStart();
          edits.push({ start: at, end: at, text: `${def.local}, ` });
        } else merged = false;
      }
      if (merged) {
        for (const n of named) {
          const e = addSpecifierEdit(
            ts,
            host,
            specifierText(
              n.imported,
              n.local,
              n.typeOnly && !(host.importClause && isTypePhase(ts, host.importClause)),
            ),
          );
          if (e) edits.push(e);
          else merged = false;
        }
      }
      if (merged) return;
    }
    const allType = named.every((n) => n.typeOnly) && (!def || def.typeOnly);
    const parts: string[] = [];
    if (def) parts.push(def.local);
    if (named.length)
      parts.push(
        `{ ${named.map((n) => specifierText(n.imported, n.local, n.typeOnly && !allType)).join(', ')} }`,
      );
    newStmts.push(importStatementText(style, spec, parts.join(', '), allType));
  };

  // Dependencies defined in the source file.
  const sourceDeps = ctx.deps.filter((d) => d.fromSource);
  if (sourceDeps.length) {
    const named = sourceDeps
      .filter((d) => d.fromSource?.importedName !== 'default')
      .map((d) => ({
        imported: d.fromSource?.importedName ?? d.name,
        local: d.name,
        typeOnly: d.typeOnly,
      }));
    const defDep = sourceDeps.find((d) => d.fromSource?.importedName === 'default');
    addNamed(
      work?.survivingSourceImport ?? null,
      specFor(req.fromAbs),
      named,
      defDep ? { local: defDep.name, typeOnly: defDep.typeOnly } : null,
    );
    added.push(...sourceDeps.map((d) => d.name));
  }

  // Dependencies the source imported from other modules, grouped by module.
  const groups = new Map<string, Dep[]>();
  for (const d of ctx.deps) {
    if (!d.fromModule) continue;
    const key = d.fromModule.resolved ?? d.fromModule.specifier;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first?.fromModule) continue;
    const spec = first.fromModule.resolved
      ? specFor(first.fromModule.resolved)
      : first.fromModule.specifier;
    const host =
      targetImports.find(
        (s) =>
          ts.isStringLiteral(s.moduleSpecifier) &&
          resolvedOf(s.moduleSpecifier.text, req.toAbs) === key,
      ) ?? null;
    for (const d of group.filter((g) => g.fromModule?.imported === '*')) {
      const existing = host?.importClause?.namedBindings;
      if (!(existing && ts.isNamespaceImport(existing) && existing.name.text === d.name))
        newStmts.push(importStatementText(style, spec, `* as ${d.name}`, d.typeOnly));
      added.push(d.name);
    }
    const named = group
      .filter((g) => g.fromModule?.imported !== '*' && g.fromModule?.imported !== 'default')
      .map((d) => ({
        imported: d.fromModule?.imported ?? d.name,
        local: d.name,
        typeOnly: d.typeOnly,
      }));
    const defDep = group.find((g) => g.fromModule?.imported === 'default');
    if (named.length || defDep) {
      const usableHost =
        host?.importClause &&
        (!isTypePhase(ts, host.importClause) || named.every((n) => n.typeOnly))
          ? host
          : null;
      addNamed(
        usableHost,
        spec,
        named,
        defDep ? { local: defDep.name, typeOnly: defDep.typeOnly } : null,
      );
      added.push(...named.map((n) => n.local), ...(defDep ? [defDep.name] : []));
    }
  }

  if (newStmts.length && target) {
    const e = insertImportsEdit(
      ts,
      target.sf,
      target.text,
      newStmts.join('\n'),
      work?.removals ?? new Map(),
    );
    if (e) edits.push(e);
  }
  return { edits, added, newStmts };
}

/** The target file's new text: importer edits + dependency imports + the moved declaration. */
function processTarget(
  ctx: MoveContext,
  work: FileWork | null,
): { after: string; notes: string[] } | { refusal: string } {
  const { req, target } = ctx;
  const dep = depImportEdits(ctx, work);
  const notes: string[] = [...(work?.notes ?? [])];
  const movedBlock = [ctx.movedText, ...ctx.targetExportLines].join('\n');
  let after: string;
  if (!target) {
    const imports = dep.newStmts.join('\n');
    after = `${imports ? `${imports}\n\n` : ''}${movedBlock}\n`;
    notes.push(`created with ${ctx.decl.kind} ${req.symbol}`);
  } else {
    const text1 = applyTextEdits(target.text, [...(work?.edits ?? []), ...dep.edits]);
    if (text1 === null) return { refusal: `internal edit overlap while rewriting ${req.to}` };
    after =
      text1.trim() === '' ? `${movedBlock}\n` : `${text1.replace(/\n*$/, '\n')}\n${movedBlock}\n`;
    const startLine = lineOf(after, after.indexOf(ctx.movedText));
    const endLine = startLine + ctx.movedText.split('\n').length - 1;
    notes.push(
      `added ${ctx.decl.kind} ${req.symbol} (lines ${String(startLine)}-${String(endLine)})`,
    );
  }
  if (dep.added.length) notes.push(`imports added: ${dep.added.join(', ')}`);
  return { after, notes };
}

/** The source file's new text: declaration removed, imports pruned, shim/use handled. */
function processSource(ctx: MoveContext): { after: string; notes: string[] } | { refusal: string } {
  const { ts, req, source } = ctx;
  const text = source.text;
  const notes: string[] = [];

  // Phase 1: remove the declaration span and its local export-list entries.
  const s = ctx.spanStart;
  let e = ctx.spanEnd;
  if (text[e] === '\n') e++;
  let beforeNl = 0;
  while (s - beforeNl - 1 >= 0 && text[s - beforeNl - 1] === '\n') beforeNl++;
  let afterNl = 0;
  while (text[e + afterNl] === '\n') afterNl++;
  const hasBefore = text.slice(0, s - beforeNl).trim() !== '';
  const hasAfter = text.slice(e + afterNl).trim() !== '';
  const junction = hasBefore && hasAfter ? '\n\n' : hasBefore ? '\n' : '';
  const phase1Edits: TextEdit[] = [{ start: s - beforeNl, end: e + afterNl, text: junction }];
  for (const stmt of source.sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      const matching = stmt.exportClause.elements.filter(
        (el) => (el.propertyName ?? el.name).text === req.symbol,
      );
      if (matching.length === 0) continue;
      if (matching.length === stmt.exportClause.elements.length) {
        if (hasComment(text.slice(stmt.getStart(), stmt.getEnd())))
          return {
            refusal: `the export list in ${req.from} contains a comment; rewrite it by hand first`,
          };
        phase1Edits.push(removeStatementEdit(text, stmt));
        continue;
      }
      for (const el of matching) {
        const r = removeSpecifier(ts, text, stmt, el);
        if (r === null)
          return {
            refusal: `the export list in ${req.from} contains a comment; rewrite it by hand first`,
          };
        phase1Edits.push(r === 'statement' ? removeStatementEdit(text, stmt) : (r as TextEdit));
      }
    }
  }
  const phase1 = applyTextEdits(text, phase1Edits);
  if (phase1 === null) return { refusal: `internal edit overlap while rewriting ${req.from}` };
  notes.push(
    `removed ${ctx.decl.kind} ${req.symbol} (was lines ${String(lineOf(text, ctx.spanStart))}-${String(lineOf(text, ctx.spanEnd))})`,
  );

  // Phase 2: re-import the symbol if still used, add the shim, prune unused imports.
  const sf2 = parseFile(ts, source.abs, source.rel, phase1);
  const scan = scanRefs(ts, sf2.sf.statements);
  const stillUses = scan.refs.has(req.symbol);
  const symbolTypeOnly = scan.refs.get(req.symbol) ?? false;
  const style = fileStyle(ts, sf2);
  const resolvedOf = (spec: string): string | null =>
    resolveModule(ts, spec, source.abs, ctx.options, ctx.root);
  const targetImports = sf2.sf.statements.filter(
    (st): st is Ts.ImportDeclaration =>
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      resolvedOf(st.moduleSpecifier.text) === req.toAbs,
  );
  const targetSpec = (): string => {
    const existing = targetImports[0];
    return specifierFor(
      source.abs,
      req.toAbs,
      existing && ts.isStringLiteral(existing.moduleSpecifier)
        ? styleOfSpecifier(existing.moduleSpecifier.text)
        : newImportStyle(ts, sf2, ctx.options),
    );
  };
  const edits: TextEdit[] = [];
  const removals = new Map<Ts.Statement, TextEdit>();
  const newStmts: string[] = [];
  const primary = ctx.decl.exportedName ?? req.symbol;

  if (stillUses) {
    const host = targetImports.find((st) => {
      const c = st.importClause;
      if (!c || (isTypePhase(ts, c) && !symbolTypeOnly)) return false;
      return !c.namedBindings || ts.isNamedImports(c.namedBindings) || primary === 'default';
    });
    let merged = false;
    if (host) {
      if (primary === 'default') {
        const c = host.importClause;
        if (c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings)) {
          const at = c.namedBindings.getStart();
          edits.push({ start: at, end: at, text: `${req.symbol}, ` });
          merged = true;
        }
      } else {
        const e2 = addSpecifierEdit(
          ts,
          host,
          specifierText(
            primary,
            req.symbol,
            symbolTypeOnly && !(host.importClause && isTypePhase(ts, host.importClause)),
          ),
        );
        if (e2) {
          edits.push(e2);
          merged = true;
        }
      }
    }
    if (!merged)
      newStmts.push(
        importStatementText(
          style,
          targetSpec(),
          primary === 'default' ? req.symbol : `{ ${specifierText(primary, req.symbol, false)} }`,
          symbolTypeOnly,
        ),
      );
    notes.push(`still uses ${req.symbol}: imports it from ${req.to}`);
  }

  if (req.shim) {
    if (stillUses) {
      const list = sf2.sf.statements.find(
        (st): st is Ts.ExportDeclaration =>
          ts.isExportDeclaration(st) &&
          !st.moduleSpecifier &&
          !!st.exportClause &&
          ts.isNamedExports(st.exportClause),
      );
      const specs = ctx.decl.exportNames.map((n) => specifierText(req.symbol, n, false));
      if (list) {
        for (const sp of specs) {
          const e2 = addSpecifierEdit(ts, list, sp);
          if (e2) edits.push(e2);
        }
      } else {
        newStmts.push(`export { ${specs.join(', ')} }${style.semi ? ';' : ''}`);
      }
      notes.push(`re-exports ${req.symbol} (shim)`);
    } else {
      const host = sf2.sf.statements.find(
        (st): st is Ts.ExportDeclaration =>
          ts.isExportDeclaration(st) &&
          !!st.moduleSpecifier &&
          ts.isStringLiteral(st.moduleSpecifier) &&
          resolvedOf(st.moduleSpecifier.text) === req.toAbs &&
          !!st.exportClause &&
          ts.isNamedExports(st.exportClause),
      );
      const specs = ctx.decl.exportNames.map((n) => specifierText(n, n, false));
      if (host) {
        for (const sp of specs) {
          const e2 = addSpecifierEdit(ts, host, sp);
          if (e2) edits.push(e2);
        }
      } else {
        newStmts.push(exportFromText(style, targetSpec(), specs.join(', ')));
      }
      notes.push(`re-exports ${req.symbol} from ${req.to} (shim)`);
    }
  }

  const hasWith = ((): boolean => {
    let hit = false;
    const visit = (n: Ts.Node): void => {
      if (ts.isWithStatement(n)) hit = true;
      ts.forEachChild(n, visit);
    };
    visit(sf2.sf);
    return hit;
  })();
  if (!hasWith) {
    const removed: string[] = [];
    const byStmt = new Map<Ts.ImportDeclaration, ImportBinding[]>();
    for (const binding of importBindings(ts, sf2.sf).values())
      byStmt.set(binding.stmt, [...(byStmt.get(binding.stmt) ?? []), binding]);
    for (const [stmt, bindings] of byStmt) {
      const unused = bindings.filter((b) => !importBindingUsed(ts, sf2.sf, b.local));
      if (unused.length === 0) continue;
      if (hasComment(phase1.slice(stmt.getStart(), stmt.getEnd()))) continue; // keep: comment inside
      if (unused.length === bindings.length) {
        const e2 = removeStatementEdit(phase1, stmt);
        removals.set(stmt, e2);
        edits.push(e2);
        removed.push(...unused.map((b) => b.local));
        continue;
      }
      for (const binding of unused) {
        if (binding.imported === 'default') {
          const e2 = removeDefaultEdit(stmt);
          if (e2) edits.push(e2);
        } else {
          const r = removeSpecifier(ts, phase1, stmt, binding.node as Ts.ImportSpecifier);
          if (r === 'bindings') {
            const e2 = removeBindingsEdit(stmt);
            if (e2) edits.push(e2);
          } else if (r !== 'statement' && r !== null) edits.push(r);
        }
        removed.push(binding.local);
      }
    }
    if (removed.length) notes.push(`removed unused imports: ${removed.join(', ')}`);
  }

  if (newStmts.length) {
    const e = insertImportsEdit(ts, sf2.sf, phase1, newStmts.join('\n'), removals);
    if (e) edits.push(e);
  }
  const after = applyTextEdits(phase1, edits);
  if (after === null) return { refusal: `internal edit overlap while rewriting ${req.from}` };
  return { after, notes };
}

/** Static import edges of a file (import + export-from declarations only). */
function staticEdges(
  ts: TsModule,
  f: ParsedFile,
  ctx: MoveContext,
  codeSet: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const stmt of f.sf.statements) {
    const spec =
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : null;
    if (!spec) continue;
    const r = resolveModule(ts, spec, f.abs, ctx.options, ctx.root);
    if (r && codeSet.has(r)) out.add(r);
  }
  return out;
}

function preProcessEdges(
  ts: TsModule,
  abs: string,
  text: string,
  ctx: MoveContext,
  codeSet: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const imp of ts.preProcessFile(text).importedFiles) {
    const r = resolveModule(ts, imp.fileName, abs, ctx.options, ctx.root);
    if (r && codeSet.has(r)) out.add(r);
  }
  return out;
}

/** Path from `from` to `to` in the graph (skipping one edge), or null. */
function reachPath(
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

/** Compute the full move plan for a TS/JS symbol, or refuse with a reason. */
export async function planMoveTs(
  root: string,
  req: MoveRequest,
  sourceText: string,
  targetText: string | null,
): Promise<MovePlan> {
  const ts = loadTs(root);
  if (!ts)
    return refuse('the TypeScript compiler is unavailable; move_symbol cannot analyze TS/JS');
  if (req.from.endsWith('.d.ts') || req.to.endsWith('.d.ts'))
    return refuse('move_symbol does not move declarations into or out of .d.ts files');
  const options = compilerOptions(ts, root);
  const source = parseFile(ts, req.fromAbs, req.from, sourceText);
  const sourceErr = parseError(ts, source);
  if (sourceErr) return refuse(sourceErr);
  const target = targetText === null ? null : parseFile(ts, req.toAbs, req.to, targetText);
  if (target) {
    const e = parseError(ts, target);
    if (e) return refuse(e);
  }

  const relFiles = await listCodeFiles(root);
  const texts = new Map<string, string>();
  await Promise.all(
    relFiles.map(async (rel) => {
      const abs = join(root, rel);
      const text = await readFile(abs, 'utf8').catch(() => null);
      if (text !== null) texts.set(abs, text);
    }),
  );
  texts.set(req.fromAbs, sourceText);
  if (targetText !== null) texts.set(req.toAbs, targetText);
  const codeSet = new Set(texts.keys());

  const sourceStem = stemOf(req.fromAbs);
  const parentDir = basename(dirname(req.fromAbs));
  const candidates: ParsedFile[] = [];
  for (const [abs, text] of texts) {
    if (abs === req.fromAbs || abs === req.toAbs) continue;
    const candidate =
      text.includes(req.symbol) ||
      text.includes(sourceStem) ||
      (isIndexFile(req.fromAbs) && text.includes(parentDir));
    if (!candidate) continue;
    if (text.length > MAX_FILE_BYTES)
      return refuse(`${relOf(root, abs)} is too large to analyze safely`);
    const parsed = parseFile(ts, abs, relOf(root, abs), text);
    const e = parseError(ts, parsed);
    if (e) return refuse(e);
    candidates.push(parsed);
  }

  const found = findDecl(ts, req, source, target, candidates);
  if ('refusal' in found) return refuse(found.refusal);
  const { decl, nodes } = found;
  const [spanStart, spanEnd] = declSpan(ts, source, nodes);

  const scan = scanRefs(ts, nodes);
  const innerEdits: TextEdit[] = [];
  for (const inner of scan.innerSpecifiers) {
    if (!inner.spec.startsWith('.')) continue;
    const resolved = resolveModule(ts, inner.spec, req.fromAbs, options, root);
    if (!resolved)
      return refuse(`${req.symbol} loads '${inner.spec}' dynamically, which does not resolve`);
    innerEdits.push({
      start: inner.node.getStart() + 1 - spanStart,
      end: inner.node.getEnd() - 1 - spanStart,
      text: specifierFor(req.toAbs, resolved, styleOfSpecifier(inner.spec)),
    });
  }
  const built = buildMovedText(ts, source, decl, spanStart, spanEnd, innerEdits);
  if (!built) return refuse(`internal edit overlap while extracting ${req.symbol}`);

  const ctx: MoveContext = {
    ts,
    root,
    options,
    req,
    source,
    target,
    decl,
    declNodes: nodes,
    spanStart,
    spanEnd,
    movedText: built.text,
    targetExportLines: built.exportLines,
    deps: [],
  };
  const deps = analyzeDeps(ctx, scan);
  if ('refusal' in deps) return refuse(deps.refusal);
  ctx.deps = deps;

  const planned: PlannedFile[] = [];
  // With a shim the source keeps re-exporting the symbol, so importers (including
  // namespace and dynamic uses) keep working untouched — only source and target change.
  let importerCount = 0;
  for (const f of req.shim ? [] : candidates) {
    const work = processImporter(ctx, f, false);
    if ('refusal' in work) return refuse(work.refusal);
    if (!work.edits.length) continue;
    importerCount++;
    if (importerCount > MAX_IMPORTERS)
      return refuse(`moving ${req.symbol} would rewrite more than ${String(MAX_IMPORTERS)} files`);
    const after = applyTextEdits(f.text, work.edits);
    if (after === null) return refuse(`internal edit overlap while rewriting ${f.rel}`);
    if (after !== f.text)
      planned.push({ path: f.rel, abs: f.abs, before: f.text, after, notes: work.notes });
  }

  let targetWork: FileWork | null = null;
  if (target) {
    const work = processImporter(ctx, target, true);
    if ('refusal' in work) return refuse(work.refusal);
    targetWork = work;
  }
  const targetResult = processTarget(ctx, targetWork);
  if ('refusal' in targetResult) return refuse(targetResult.refusal);
  planned.push({
    path: req.to,
    abs: req.toAbs,
    before: targetText ?? '',
    after: targetResult.after,
    ...(target ? {} : { created: true }),
    notes: targetResult.notes,
  });

  const sourceResult = processSource(ctx);
  if ('refusal' in sourceResult) return refuse(sourceResult.refusal);
  planned.push({
    path: req.from,
    abs: req.fromAbs,
    before: sourceText,
    after: sourceResult.after,
    notes: sourceResult.notes,
  });

  // Cycle check on the post-move import graph: refuse only cycles the move creates.
  const parsedByAbs = new Map<string, ParsedFile>([
    [source.abs, source],
    ...(target ? [[target.abs, target] as [string, ParsedFile]] : []),
    ...candidates.map((c): [string, ParsedFile] => [c.abs, c]),
  ]);
  const beforeGraph = new Map<string, Set<string>>();
  for (const [abs, text] of texts) {
    const parsed = parsedByAbs.get(abs);
    beforeGraph.set(
      abs,
      parsed ? staticEdges(ts, parsed, ctx, codeSet) : preProcessEdges(ts, abs, text, ctx, codeSet),
    );
  }
  const afterGraph = new Map(beforeGraph);
  const newEdges: [string, string][] = [];
  for (const pf of planned) {
    const parsedAfter = parseFile(ts, pf.abs, pf.path, pf.after);
    const edgesAfter = staticEdges(ts, parsedAfter, ctx, new Set([...codeSet, req.toAbs]));
    const edgesBefore = beforeGraph.get(pf.abs) ?? new Set<string>();
    for (const b of edgesAfter) if (!edgesBefore.has(b)) newEdges.push([pf.abs, b]);
    afterGraph.set(pf.abs, edgesAfter);
  }
  // A requested shim re-export edge (source → target) is exempt from the cycle refusal
  // when every binding crossing the cycle is a function declaration: ESM initializes
  // function declarations across the whole cycle before evaluating any module, so the
  // re-export cycle cannot observe an uninitialized binding. Const/class deps stay refused.
  if (req.shim && decl.kind === 'function') {
    const sourceKinds = new Map(topDecls(ts, source.sf).map((d) => [d.name, d.kind]));
    const safe = ctx.deps
      .filter((d) => d.fromSource)
      .every((d) => sourceKinds.get(d.name) === 'function');
    if (safe) {
      afterGraph.get(req.fromAbs)?.delete(req.toAbs);
      for (let i = newEdges.length - 1; i >= 0; i--)
        if (newEdges[i]?.[0] === req.fromAbs && newEdges[i]?.[1] === req.toAbs)
          newEdges.splice(i, 1);
    }
  }
  for (const [a, b] of newEdges) {
    const path = reachPath(afterGraph, b, a, [a, b]);
    if (path)
      return refuse(
        `moving ${req.symbol} would create an import cycle: ${[a, ...path].map((p) => relOf(root, p)).join(' → ')}`,
      );
  }

  // Set-level type check when the repo has TypeScript: net-new diagnostics refuse.
  let validation = 'syntax validated only (no TypeScript in repo)';
  if (hasRepoTypescript(root)) {
    const pairs = planned.map((pf) => ({ file: pf.abs, before: pf.before, after: pf.after }));
    let pair = await checkTsFiles(root, pairs, DIAG_TIMEOUT_MS);
    pair ??= await checkTsFiles(root, pairs, DIAG_TIMEOUT_MS);
    if (pair) {
      const net = newDiags(pair.before, pair.after);
      if (net.length) {
        const shown = net
          .slice(0, 6)
          .map((d) => `${d.file ?? ''}:${String(d.line)} ${d.code} ${d.message}`)
          .join('; ');
        return refuse(
          `the moved set does not type-check (${String(net.length)} new diagnostic${net.length > 1 ? 's' : ''}: ${shown})`,
        );
      }
      validation = 'type-checked as a set: 0 new diagnostics';
    } else {
      validation = 'syntax validated only (type checker unavailable)';
    }
  }

  return { ok: true, files: planned, kind: decl.kind, validation };
}
