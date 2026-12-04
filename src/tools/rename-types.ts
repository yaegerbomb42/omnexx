import type { Diag } from './ts-check.js';
import type { SymbolRef } from './symbol-types.js';

/** One file's rename: the texts before and after, computed in memory before any write. */
export interface FileRenamePlan {
  /** Repo-relative path. */
  rel: string;
  abs: string;
  before: string;
  after: string;
  /** Rename locations applied in this file (the definition counts as one). */
  refCount: number;
  isDef: boolean;
  /** Offsets of the renamed occurrences in `before` (TypeScript path; for decoy reporting). */
  renamedStarts?: number[];
}

/** An occurrence of the old name that was deliberately not renamed, and why. */
export interface SkippedRef {
  file: string;
  line: number;
  reason: string;
}

/** A validated rename set, ready for the all-or-nothing commit. */
export interface RenamePlan {
  kind: 'plan';
  engine: 'typescript' | 'heuristic';
  defFile: string;
  defLine: number;
  defKind: string;
  files: FileRenamePlan[];
  skipped: SkippedRef[];
  /** Files the validation type-checked (TypeScript path only). */
  checkedFiles?: number;
}

export type RenameOutcome =
  | RenamePlan
  | { kind: 'missing'; suggestions: string[] }
  | { kind: 'ambiguous'; candidates: SymbolRef[] }
  | { kind: 'refused'; reason: string; details: string[] }
  | { kind: 'invalid'; diags: Diag[] };

/** Identifier shape shared by every supported language (JS also allows `$`, checked separately). */
export const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const IDENT_RE_NO_DOLLAR = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Hard reserved words only; contextual keywords (type, async, of…) stay legal identifiers. */
export const TS_KEYWORDS: ReadonlySet<string> = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

export const PY_KEYWORDS: ReadonlySet<string> = new Set([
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
]);

export const GO_KEYWORDS: ReadonlySet<string> = new Set([
  'break',
  'case',
  'chan',
  'const',
  'continue',
  'default',
  'defer',
  'else',
  'fallthrough',
  'for',
  'func',
  'go',
  'goto',
  'if',
  'import',
  'interface',
  'map',
  'package',
  'range',
  'return',
  'select',
  'struct',
  'switch',
  'type',
  'var',
]);

export const RS_KEYWORDS: ReadonlySet<string> = new Set([
  'as',
  'async',
  'await',
  'break',
  'const',
  'continue',
  'crate',
  'dyn',
  'else',
  'enum',
  'extern',
  'false',
  'fn',
  'for',
  'if',
  'impl',
  'in',
  'let',
  'loop',
  'match',
  'mod',
  'move',
  'mut',
  'pub',
  'ref',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'super',
  'trait',
  'true',
  'try',
  'type',
  'unsafe',
  'use',
  'where',
  'while',
]);
