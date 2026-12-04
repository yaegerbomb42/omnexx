/** A block of source: a definition with its line range. */
export interface SourceBlock {
  file: string;
  start: number;
  end: number;
  lines: string[];
}

/** One line pointing somewhere: a caller's or callee's signature, or a candidate definition. */
export interface SymbolRef {
  file: string;
  line: number;
  text: string;
}

export interface SymbolFound {
  kind: 'found';
  engine: 'typescript' | 'heuristic';
  def: SourceBlock;
  types: SourceBlock[];
  callers: SymbolRef[];
  callees: SymbolRef[];
  /** How many callers/callees there were before the cap. */
  callerTotal: number;
  calleeTotal: number;
  /** Depth 2 only: callee definition bodies in call order (empty below depth 2). */
  calleeBodies: SourceBlock[];
  /** Depth 2 only: direct call sites with surrounding lines (empty below depth 2). */
  callSites: CallSite[];
  /** How many call sites there were before the cap. */
  callSiteTotal: number;
  /** Depth 2 only: calls near the symbol that could not be proven (empty below depth 2). */
  unresolved: UnresolvedCall[];
  /** How many unresolved calls there were before the cap. */
  unresolvedTotal: number;
}

/** One direct call of the symbol, with the lines around it. */
export interface CallSite {
  /** The line the call is on (1-based). */
  line: number;
  /** Lines around the call; `context.start <= line <= context.end`. */
  context: SourceBlock;
}

/**
 * A call in the symbol's neighborhood whose target could not be proven: a callee of the
 * symbol, or a candidate call site of it (`site`). Labeled with the reason instead of
 * being silently dropped or guessed.
 */
export interface UnresolvedCall {
  /** Callee name, or the symbol's name for a call-site candidate. */
  name: string;
  /** Why the target could not be proven. */
  reason: string;
  file: string;
  line: number;
  /** True when this is a candidate call site of the symbol, not a callee of it. */
  site: boolean;
}

export type SymbolResult =
  | SymbolFound
  | { kind: 'ambiguous'; candidates: SymbolRef[] }
  | { kind: 'missing'; suggestions: string[] };

export interface SymbolQuery {
  symbol: string;
  /** File or folder, relative to the repo root, the definition must be in. */
  path?: string;
  /** 0: definition + signature types. 1: + caller/callee signature lines. 2: packed 1-hop slice. */
  depth: 0 | 1 | 2;
}

/** Callers and callees kept at depth 1. */
export const MAX_REFS = 10;
/** Call sites kept at depth 2. */
export const MAX_CALL_SITES = 10;
/** Unresolved calls kept at depth 2. */
export const MAX_UNRESOLVED = 10;
/** Signature types expanded. */
export const MAX_TYPES = 6;
/** A ref line is cut to this many characters. */
export const REF_CHARS = 160;
