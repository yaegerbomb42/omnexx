import { lineTag, rangeHash } from './anchors.js';
import { extractSymbols } from './outline.js';
import { MAX_LINE_CHARS } from './read.js';

/** Shown region is about as long as old_str, never a whole large file. */
const MAX_SNIPPET_LINES = 40;
/** Candidates a miss result may present, best first. */
const MAX_CANDIDATES = 3;
/** Occurrences an ambiguous result may present with context. */
const MAX_OCCURRENCES_SHOWN = 5;
/**
 * Hard cap on the recovery body a miss/ambiguous result returns (candidate rows and
 * headers). Overflow is counted, never silent: anything past the cap is one read away.
 */
export const MAX_RECOVERY_CHARS = 6_000;
/**
 * A window must reach this similarity to be presented as a candidate. Measured on drift
 * fixtures: typo/rename/added-line drift scores 0.79-0.99, unrelated text ≤0.33.
 */
export const MIN_SIMILARITY = 0.5;

const normLine = (line: string): string => line.trim().replace(/\s+/g, ' ');

function trimBlankEdges(lines: readonly string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && normLine(lines[a] ?? '') === '') a++;
  while (b > a && normLine(lines[b - 1] ?? '') === '') b--;
  return lines.slice(a, b);
}

function tokens(line: string): string[] {
  return line.split(/[^A-Za-z0-9_]+/).filter((t) => t.length > 0);
}

/** Bigram Dice on whitespace-normalized text. 1 when the strings are equal. */
function dice(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bag = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const g = `${a[i] ?? ''}${a[i + 1] ?? ''}`;
    bag.set(g, (bag.get(g) ?? 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = `${b[i] ?? ''}${b[i + 1] ?? ''}`;
    const n = bag.get(g) ?? 0;
    if (n > 0) {
      inter++;
      bag.set(g, n - 1);
    }
  }
  return (2 * inter) / (a.length - 1 + (b.length - 1));
}

/**
 * Symmetric token Dice between needle and window. Recall alone saturates (a window
 * containing every needle token plus extras scores 1), which cannot rank candidates;
 * the symmetric form penalizes extra tokens on either side.
 */
function tokenDice(needle: readonly string[], window: readonly string[]): number {
  const want = new Map<string, number>();
  let wantTotal = 0;
  for (const line of needle) {
    for (const t of tokens(line)) {
      want.set(t, (want.get(t) ?? 0) + 1);
      wantTotal++;
    }
  }
  if (wantTotal === 0) return 0;
  const have = new Map<string, number>();
  let haveTotal = 0;
  for (const line of window) {
    for (const t of tokens(line)) {
      have.set(t, (have.get(t) ?? 0) + 1);
      haveTotal++;
    }
  }
  if (haveTotal === 0) return 0;
  let inter = 0;
  for (const [t, c] of want) inter += Math.min(c, have.get(t) ?? 0);
  return (2 * inter) / (wantTotal + haveTotal);
}

/**
 * Similarity of a candidate window to the needle: the better of bigram Dice and token
 * Dice, both on whitespace-normalized text. Bigram Dice carries multi-line drift;
 * token Dice keeps very short needles (where bigram Dice degenerates) honest.
 */
function similarity(probe: readonly string[], probeKey: string, window: readonly string[]): number {
  return Math.max(dice(probeKey, window.join('\n')), tokenDice(probe, window));
}

export interface ClosestRegion {
  start: number;
  end: number;
}

export interface RecoveryCandidate extends ClosestRegion {
  /** max(bigram Dice, token Dice) against the needle, 0..1. */
  score: number;
  /** Set when the candidate came from symbol matching rather than the window scan. */
  symbolName?: string;
}

interface ScoredWindow {
  start: number;
  score: number;
}

/** Every needle-width window scored against the needle, best first (earliest wins ties). */
function scoredWindows(text: string, oldStr: string): { width: number; windows: ScoredWindow[] } {
  const fileLines = text.split('\n');
  const needle = trimBlankEdges(oldStr.split('\n'));
  const width = Math.min(Math.max(needle.length, 1), fileLines.length, MAX_SNIPPET_LINES);
  const probe = (needle.length ? needle : ['']).slice(0, width).map(normLine);
  const probeKey = probe.join('\n');
  const norm = fileLines.map(normLine);
  const windows: ScoredWindow[] = [];
  for (let s = 0; s + width <= fileLines.length; s++) {
    windows.push({ start: s + 1, score: similarity(probe, probeKey, norm.slice(s, s + width)) });
  }
  windows.sort((a, b) => b.score - a.score || a.start - b.start);
  return { width, windows };
}

/** Sliding-window search without symbol snap. */
function basicClosestRegion(text: string, oldStr: string): ClosestRegion {
  const { width, windows } = scoredWindows(text, oldStr);
  const best = windows[0];
  return best ? { start: best.start, end: best.start + width - 1 } : { start: 1, end: width };
}

/**
 * The window of about `oldStr`'s line count whose whitespace-normalized text is closest,
 * breaking ties by token overlap, snapping to unique matching symbols when detected.
 */
export function closestRegion(text: string, oldStr: string): ClosestRegion {
  const sym = findMatchingSymbol(text, oldStr);
  if (sym) {
    return { start: sym.start, end: sym.end };
  }
  return basicClosestRegion(text, oldStr);
}

/**
 * Ranked recovery candidates for a missed edit: the symbol snap (when it fires) plus the
 * best non-overlapping windows, sorted by similarity, keeping only those at or above
 * MIN_SIMILARITY. `bestScore` is the best window score even when nothing qualifies, so
 * the caller can say honestly that nothing is close.
 */
export function rankedCandidates(
  text: string,
  oldStr: string,
): { candidates: RecoveryCandidate[]; bestScore: number } {
  const fileLines = text.split('\n');
  const { width, windows } = scoredWindows(text, oldStr);
  const bestScore = windows[0]?.score ?? 0;
  const pool: RecoveryCandidate[] = windows
    .filter((w) => w.score >= MIN_SIMILARITY)
    .map((w) => ({ start: w.start, end: w.start + width - 1, score: w.score }));

  const sym = findMatchingSymbol(text, oldStr);
  if (sym) {
    const needle = trimBlankEdges(oldStr.split('\n')).map(normLine);
    const span = fileLines.slice(sym.start - 1, sym.end).map(normLine);
    const score = Math.max(sym.similarity, tokenDice(needle, span));
    pool.push({ start: sym.start, end: sym.end, score, symbolName: sym.symbolName });
  }

  // Best score first; within a small epsilon the symbol snap wins the tie — it is
  // independent structural evidence (unique declaration name) and its span covers the
  // drifted boundary a fixed-width window can miss (e.g. an added line plus the brace).
  pool.sort((a, b) => {
    if (Math.abs(a.score - b.score) >= 0.02) return b.score - a.score;
    const sym = Number(b.symbolName !== undefined) - Number(a.symbolName !== undefined);
    return sym !== 0 ? sym : a.start - b.start;
  });
  const picked: RecoveryCandidate[] = [];
  for (const c of pool) {
    if (picked.length >= MAX_CANDIDATES) break;
    if (picked.some((p) => c.start <= p.end && p.start <= c.end)) continue;
    picked.push(c);
  }
  return { candidates: picked, bestScore: Math.max(bestScore, picked[0]?.score ?? 0) };
}

function clipLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return `${line.slice(0, MAX_LINE_CHARS)}… [line is ${line.length} chars; search for text in it]`;
}

/** Same row `read` prints with `anchors: true`: padded line number, then `lineTag`. */
function anchoredRow(n: number, line: string): string {
  return `${String(n).padStart(5)} ${lineTag(line)} ${clipLine(line)}`;
}

function anchoredRows(lines: readonly string[], start: number, end: number): string[] {
  return lines.slice(start - 1, end).map((line, i) => anchoredRow(start + i, line));
}

/**
 * Pack rendered sections under MAX_RECOVERY_CHARS. A section that does not fit whole is
 * truncated line-wise with its remainder counted; sections past the budget are counted
 * in one overflow line. Returns the body text (no trailing newline).
 */
function packSections(sections: readonly { head: string; rows: readonly string[] }[]): string {
  const out: string[] = [];
  let used = 0;
  let omittedSections = 0;
  for (const section of sections) {
    const headCost = section.head.length + 1;
    if (used + headCost > MAX_RECOVERY_CHARS) {
      omittedSections++;
      continue;
    }
    out.push(section.head);
    used += headCost;
    let shown = 0;
    for (const row of section.rows) {
      if (used + row.length + 1 > MAX_RECOVERY_CHARS) break;
      out.push(row);
      used += row.length + 1;
      shown++;
    }
    const hidden = section.rows.length - shown;
    if (hidden > 0) out.push(`… ${hidden} more line${hidden === 1 ? '' : 's'} not shown (budget)`);
  }
  if (omittedSections > 0) {
    out.push(
      `… and ${omittedSections} more candidate${omittedSections === 1 ? '' : 's'} not shown (budget)`,
    );
  }
  return out.join('\n');
}

/**
 * Error text for a str_replace that matched nothing. First line is machine-readable.
 * Presents up to MAX_CANDIDATES ranked regions with their similarity so the model can
 * re-issue the edit (or replace_lines with the shown hash) without a search/read turn;
 * when nothing reaches MIN_SIMILARITY it says so instead of dressing up a weak window.
 */
export function missText(index: number, path: string, text: string, oldStr: string): string {
  const lines = text.split('\n');
  const { candidates, bestScore } = rankedCandidates(text, oldStr);
  const head = `edit ${index}: old_str did not match in ${path}. No changes were written.`;
  const [first, ...rest] = candidates;
  if (!first) {
    return [
      'miss: true',
      `${head} No close match (best similarity ${bestScore.toFixed(2)}); read or search the file to find the current text.`,
    ].join('\n');
  }
  const hash = rangeHash(lines, first.start, first.end);
  const sections = [
    {
      head: `${head} Closest lines are ${first.start}-${first.end} (similarity ${first.score.toFixed(2)}); replace_lines can use expected_hash ${hash} (the tags shown).`,
      rows: anchoredRows(lines, first.start, first.end),
    },
    ...rest.map((c) => ({
      head: `Also close (similarity ${c.score.toFixed(2)}) lines ${c.start}-${c.end}:`,
      rows: anchoredRows(lines, c.start, c.end),
    })),
  ];
  return ['miss: true', packSections(sections)].join('\n');
}

export interface Occurrence {
  start: number;
  end: number;
}

/**
 * Error text for a str_replace whose old_str matched more than once. Keeps the pinned
 * `found N times ... (at lines ...)` header, then shows each occurrence with the nearest
 * neighboring line that tells it apart from the others, so the model can extend old_str
 * and re-issue without a read. Anchored rows carry the line tags replace_lines needs.
 * Budgeted like missText.
 */
export function ambiguousText(
  index: number,
  path: string,
  countLabel: string,
  occurrences: readonly Occurrence[],
  total: number,
  text: string,
): string {
  const lines = text.split('\n');
  const listed = occurrences.slice(0, 10).map((o) => o.start);
  const more = total > listed.length ? `, … and ${total - listed.length} more` : '';
  const head = `edit ${index}: old_str found ${countLabel} in ${path} (at lines ${listed.join(', ')}${more}); it must match exactly once: add a line before or after that only the one you mean has. No changes were written.`;
  const shown = occurrences.slice(0, MAX_OCCURRENCES_SHOWN);
  // Context reaches for the nearest line that tells this occurrence apart from every
  // other shown one — above first (the line a re-issued edit would add), then below —
  // at most 3 lines out, and never across a neighboring occurrence.
  const lineAt = (n: number): string | undefined =>
    n >= 1 && n <= lines.length ? lines[n - 1] : undefined;
  const distinguishes = (o: Occurrence, i: number, d: number, dir: -1 | 1): boolean => {
    const mine = lineAt(dir < 0 ? o.start - d : o.end + d);
    return shown.every(
      (other, j) =>
        j === i || lineAt(dir < 0 ? other.start - d : other.end + d) !== mine,
    );
  };
  const reach = (o: Occurrence, i: number, dir: -1 | 1): number => {
    for (let d = 1; d <= 3; d++) if (distinguishes(o, i, d, dir)) return d;
    return 0;
  };
  const sections = shown.map((o, i) => {
    const prevEnd = i > 0 ? (shown[i - 1]?.end ?? 0) : 0;
    const nextStart =
      i + 1 < shown.length ? (shown[i + 1]?.start ?? lines.length + 1) : lines.length + 1;
    const up = reach(o, i, -1);
    const down = up > 0 ? 1 : Math.max(1, reach(o, i, 1));
    const start = Math.max(prevEnd + 1, o.start - Math.max(up, 1));
    const end = Math.min(nextStart - 1, o.end + down);
    return {
      head: `occurrence at line ${o.start} (context lines ${start}-${end}):`,
      rows: anchoredRows(lines, start, end),
    };
  });
  const body = packSections(sections);
  const tail =
    total > shown.length
      ? `\n… and ${total - shown.length} more occurrence${total - shown.length === 1 ? '' : 's'} not shown`
      : '';
  return `${head}\n${body}${tail}`;
}

export interface SymbolMatch {
  start: number;
  end: number;
  symbolName: string;
  similarity: number;
}

/**
 * Self-healing symbol locator for drifted edits. When exact matching and whitespace
 * windows fail, identifies target symbols with >0.5 Dice similarity.
 */
export function findMatchingSymbol(text: string, oldStr: string): SymbolMatch | undefined {
  const fileLines = text.split('\n');
  const fileSymbols = extractSymbols(text);
  const needleSymbols = extractSymbols(oldStr);

  const norm = (s: string): string => s.split('\n').map(normLine).join('\n');
  const normalizedOld = norm(oldStr);

  // 1. Direct symbol declaration match in oldStr
  if (needleSymbols.length === 1 && needleSymbols[0]) {
    const symName = needleSymbols[0].name;
    const candidates = fileSymbols.filter((s) => s.name === symName);
    if (candidates.length === 1 && candidates[0]) {
      const match = candidates[0];
      const start = match.line;
      const end = match.endLine ?? Math.min(fileLines.length, start + 20);
      const targetText = norm(fileLines.slice(start - 1, end).join('\n'));
      const sim = dice(normalizedOld, targetText);
      if (sim > 0.5) {
        return { start, end, symbolName: symName, similarity: sim };
      }
    }
  }

  // 2. Scan for unique symbol definitions within ±20 lines of basic closest region
  const region = basicClosestRegion(text, oldStr);
  const windowMin = Math.max(1, region.start - 20);
  const windowMax = Math.min(fileLines.length, region.start + 20);
  const nearbySymbols = fileSymbols.filter((s) => s.line >= windowMin && s.line <= windowMax);

  if (nearbySymbols.length === 1 && nearbySymbols[0]) {
    const sym = nearbySymbols[0];
    const end = sym.endLine ?? Math.min(fileLines.length, sym.line + 20);
    const targetText = norm(fileLines.slice(sym.line - 1, end).join('\n'));
    const sim = dice(normalizedOld, targetText);
    if (sim > 0.5) {
      return { start: sym.line, end, symbolName: sym.name, similarity: sim };
    }
  }

  return undefined;
}
