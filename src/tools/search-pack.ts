/**
 * Symbol-grouped search packing: matches grouped under their enclosing symbol (signature +
 * line range) instead of raw context windows. The model learns which function a match lives
 * in — and its exact span — from the search result itself, so the next turn can read or edit
 * precisely instead of burning a turn on a follow-up read. Context lines are dropped (the
 * symbol header carries more signal per token), dense matches collapse under per-symbol and
 * per-file caps, and a global token budget elides lowest-ranked groups first. Elided matches
 * are always counted, never silently dropped; every shown match keeps its `path:line` anchor
 * (path on the group header, line on the match row).
 *
 * Ranking, highest first: files containing a definition of the searched term, then files by
 * match count. Within a file, the group holding the term's definition leads. Exact-name
 * definitions are therefore the last thing the budget can elide.
 */
import { estimateTokens } from '../core/tokens.js';
import { parseHits, type Hit } from './search-format.js';

export interface PackedSymbol {
  name: string;
  kind: string;
  line: number;
  endLine?: number;
  /** One-line signature (already collapsed), '' when unavailable. */
  signature: string;
}

/** Symbols for one file, or undefined when the file is unreadable / not extractable. */
export type SymbolSource = (file: string) => Promise<readonly PackedSymbol[] | undefined>;

export interface PackOptions {
  /** The effective search pattern; a plain identifier enables definition-first ranking. */
  pattern: string;
  symbolsFor: SymbolSource;
  /** Global budget for the packed result. Default 2500 tokens. */
  tokenBudget?: number;
  /** Files (by rank) that get symbol extraction; the rest group at file level. Default 40. */
  maxSymbolFiles?: number;
  /** Match lines shown per symbol group. Default 8. */
  perSymbol?: number;
  /** Symbol groups shown per file. Default 5. */
  perFileSymbols?: number;
}

export const PACK_TOKEN_BUDGET = 2500;
const MAX_SYMBOL_FILES = 40;
const PER_SYMBOL = 8;
const PER_FILE_SYMBOLS = 5;
/** Match lines for a code file past the extraction cap (low rank; budget protection). */
const UNEXTRACTED_LINES = 3;
const LINE_CHARS = 160;

const CODE_FILE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|scala|sh)$/i;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

interface Group {
  file: string;
  kind: 'symbol' | 'toplevel' | 'file' | 'dropped';
  symbol?: PackedSymbol;
  matches: Hit[];
  /** True when this group holds the searched term's definition. */
  termDef: boolean;
  /** Line cap for this group (symbol groups and non-code files differ from unextracted code). */
  lineCap: number;
}

function byFile(matches: readonly Hit[]): Map<string, Hit[]> {
  const groups = new Map<string, Hit[]>();
  for (const m of matches) groups.set(m.file, [...(groups.get(m.file) ?? []), m]);
  return groups;
}

/** Innermost symbol whose span contains `line` (smallest span wins; ties go to the later start). */
function enclosing(symbols: readonly PackedSymbol[], line: number): PackedSymbol | undefined {
  let best: PackedSymbol | undefined;
  let bestSpan = Infinity;
  for (const s of symbols) {
    const end = s.endLine ?? s.line;
    if (line < s.line || line > end) continue;
    const span = end - s.line;
    if (span < bestSpan || (span === bestSpan && best !== undefined && s.line > best.line)) {
      best = s;
      bestSpan = span;
    }
  }
  return best;
}

/** Definition-looking text for `term`, used to pre-rank files before any extraction. */
function defTextRe(term: string): RegExp {
  return new RegExp(
    `\\b(?:function|class|interface|type|enum|const|let|var|def|fn|func|struct|trait)\\s+${term}\\b|\\b${term}\\s*\\([^)]*\\)\\s*\\{`,
  );
}

function rangeOf(s: PackedSymbol): string {
  const end = s.endLine ?? s.line;
  return end > s.line ? `${String(s.line)}-${String(end)}` : String(s.line);
}

function headerOf(g: Group): string {
  if (g.kind === 'file') return `${g.file} (${String(g.matches.length)} matches)`;
  if (g.kind === 'toplevel' || !g.symbol) return `${g.file} — (top level)`;
  const sig = g.symbol.signature ? ` (${g.symbol.signature})` : '';
  return `${g.file} — ${g.symbol.kind} ${g.symbol.name} ${rangeOf(g.symbol)}${sig}`;
}

function renderGroup(g: Group, width: number): { text: string; shown: number } {
  const shown = g.matches.slice(0, g.lineCap);
  const rows = shown.map(
    (m) => `  ${String(m.line).padStart(width)}: ${m.text.trim().slice(0, LINE_CHARS)}`,
  );
  const elided = g.matches.length - shown.length;
  if (elided > 0) {
    rows.push(
      g.symbol
        ? `  … +${String(elided)} more in this symbol`
        : `  … +${String(elided)} more in this file`,
    );
  }
  return { text: [headerOf(g), ...rows].join('\n'), shown: shown.length };
}

/**
 * Pack rg output lines into the symbol-grouped form. Pure given `symbolsFor`: all ranking,
 * grouping, caps and budget elision happen here; file reading lives in the caller's source.
 */
export async function packSearchResults(
  lines: readonly string[],
  opts: PackOptions,
): Promise<string> {
  const matches = parseHits(lines).filter((h) => h.match);
  if (!matches.length) return 'no matches';
  const files = byFile(matches);
  const term = IDENTIFIER.test(opts.pattern) ? opts.pattern : undefined;
  const defRe = term ? defTextRe(term) : undefined;
  const budget = opts.tokenBudget ?? PACK_TOKEN_BUDGET;
  const perSymbol = opts.perSymbol ?? PER_SYMBOL;
  const perFileSymbols = opts.perFileSymbols ?? PER_FILE_SYMBOLS;

  // Rank files before extraction: term-definition text first, then match count, then path.
  const ranked = [...files.entries()]
    .map(([file, ms]) => ({
      file,
      ms,
      hasDef: defRe !== undefined && ms.some((m) => defRe.test(m.text)),
    }))
    .sort(
      (a, b) =>
        Number(b.hasDef) - Number(a.hasDef) ||
        b.ms.length - a.ms.length ||
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
    );

  // Extract symbols for the top code files only; extraction cost is bounded by this cap.
  const extractable = ranked.filter((r) => CODE_FILE.test(r.file));
  const toExtract = extractable.slice(0, opts.maxSymbolFiles ?? MAX_SYMBOL_FILES);
  const symbolMap = new Map<string, readonly PackedSymbol[]>();
  await Promise.all(
    toExtract.map(async (r) => {
      const syms = await opts.symbolsFor(r.file).catch(() => undefined);
      if (syms) symbolMap.set(r.file, syms);
    }),
  );

  // Build groups per file in rank order.
  const ordered: Group[] = [];
  for (const r of ranked) {
    const syms = symbolMap.get(r.file);
    if (!syms || syms.length === 0) {
      ordered.push({
        file: r.file,
        kind: 'file',
        matches: r.ms,
        termDef: false,
        lineCap: CODE_FILE.test(r.file) ? UNEXTRACTED_LINES : perSymbol,
      });
      continue;
    }
    const bySymbol = new Map<string, Group>();
    const topLevel: Hit[] = [];
    for (const m of r.ms) {
      const s = enclosing(syms, m.line);
      if (!s) {
        topLevel.push(m);
        continue;
      }
      const key = `${s.name}@${String(s.line)}`;
      const g = bySymbol.get(key) ?? {
        file: r.file,
        kind: 'symbol' as const,
        symbol: s,
        matches: [],
        termDef: false,
        lineCap: perSymbol,
      };
      g.matches.push(m);
      if (term !== undefined && s.name === term && m.line === s.line) g.termDef = true;
      bySymbol.set(key, g);
    }
    const groups = [...bySymbol.values()].sort(
      (a, b) =>
        Number(b.termDef) - Number(a.termDef) ||
        (a.matches[0]?.line ?? 0) - (b.matches[0]?.line ?? 0),
    );
    if (topLevel.length)
      groups.push({
        file: r.file,
        kind: 'toplevel',
        matches: topLevel,
        termDef: false,
        lineCap: perSymbol,
      });
    ordered.push(...groups.slice(0, perFileSymbols));
    // Groups past the per-file cap are elided wholesale; count them via a marker group below.
    const dropped = groups.slice(perFileSymbols);
    if (dropped.length) {
      ordered.push({
        file: r.file,
        kind: 'dropped',
        matches: dropped.flatMap((g) => g.matches),
        termDef: false,
        lineCap: 0,
      });
    }
  }

  // Assemble under the token budget; the top-ranked group is always included.
  const width = String(Math.max(...matches.map((m) => m.line))).length;
  const blocks: string[] = [];
  let shown = 0;
  let used = 0;
  const reserve = 24; // counts line + elision footer
  for (const g of ordered) {
    if (g.kind === 'dropped') {
      const marker = `${g.file} — … +${String(g.matches.length)} more matches in other symbols of this file`;
      if (used + estimateTokens(marker) + reserve > budget) break;
      blocks.push(marker);
      used += estimateTokens(marker) + 1;
      continue;
    }
    const { text, shown: n } = renderGroup(g, width);
    const cost = estimateTokens(text) + 1;
    if (blocks.length > 0 && used + cost + reserve > budget) break;
    blocks.push(text);
    used += cost;
    shown += n;
  }

  const total = matches.length;
  const elided = total - shown;
  const head =
    elided > 0
      ? `${String(total)} matches in ${String(files.size)} files; showing ${String(shown)}`
      : `${String(total)} matches in ${String(files.size)} files`;
  const foot =
    elided > 0
      ? [
          `… ${String(elided)} more matches elided — narrow with path or glob, or pass full:true for the legacy listing.`,
        ]
      : [];
  return [head, ...blocks, ...foot].join('\n');
}
