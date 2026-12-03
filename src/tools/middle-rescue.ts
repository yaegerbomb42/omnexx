/**
 * Middle-rescue: signal lines (errors, stack frames, warnings) found in the region of command
 * output that head/tail trimming would elide, so trimming never silently deletes the one line
 * that matters. Deterministic and token-free; read_log keeps the raw output.
 *
 * Pattern tiers, strongest first:
 * - tier 0: unmistakable error formats (uppercase ERROR/FATAL, `TypeError:`, compiler
 *   `file:line:col: error`, tracebacks, segfaults, non-zero exit codes, HTTP 5xx, FAIL markers)
 * - tier 1: stack frames (`at fn (file:line:col)`, `File "...", line N`, rust `-->`, go frames)
 * - tier 2: error keywords (error, failed, cannot, refused, timeout, …), benign phrases
 *   ("0 errors", "error rate") suppressed
 * - tier 3: warnings (warn/warning/deprecated), "0 warnings" suppressed
 *
 * Selection is by tier then position, deduplicated by normalized text with occurrence counts,
 * capped at MAX_RESCUED_LINES groups within RESCUE_BUDGET_CHARS. Rendering is in original
 * line order with 1-based line numbers that match read_log paging of the raw log.
 */

export const MAX_RESCUED_LINES = 8;
export const RESCUE_BUDGET_CHARS = 1_200;
/** Rescued lines are clipped to this many characters (prefix and count suffix excluded). */
export const MAX_RESCUED_LINE_CHARS = 200;

export type SignalCategory = 'errors' | 'frames' | 'warnings';

export interface SignalGroup {
  /** 0 strongest … 3 weakest. */
  tier: number;
  category: SignalCategory;
  /** 1-based line number of the first occurrence, in read_log coordinates. */
  lineNo: number;
  /** Cleaned, clipped text of the first occurrence. */
  text: string;
  /** How many signal lines this group represents (duplicates folded in). */
  count: number;
}

export interface RescueResult {
  /** Groups selected for display, in original line order. */
  shown: SignalGroup[];
  /** Total signal lines found in the scanned region (before dedup). */
  total: number;
  /** Signal lines represented by `shown` (sum of group counts). */
  represented: number;
  /** Total signal lines per category (before dedup). */
  byCategory: Record<SignalCategory, number>;
}

const TIER0: readonly RegExp[] = [
  /\b(?:ERROR|FATAL|CRITICAL|PANIC)\b/,
  /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception):/,
  /^\s*(?:Error|error):/,
  /Traceback \(most recent call last\)/,
  /\berror\[E\d+\]:/,
  /:\d+:\d+: (?:fatal )?error\b/,
  /\(\d+,\d+\): error\b/,
  /\berror TS\d+:/,
  /\bSegmentation fault\b|\bSIGSEGV\b|\bSIGABRT\b|\bcore dumped\b/i,
  /\bexit(?:ed)? (?:with )?(?:code|status) [1-9]\d*\b/i,
  /\bHTTP\/[\d.]+ 5\d\d\b/,
  /\bstatus(?: code)?[:= ]5\d\d\b/i,
  /^\s*(?:✗|✘|✕|FAIL\b|FAILED\b)/,
  /\bnpm (?:error|ERR!)\b|\bERR!/,
  /\bassert(?:ion)?\b[^.\n]*\bfailed\b/i,
  /\bUnhandledPromiseRejection\b|\buncaught exception\b/i,
];

const TIER1: readonly RegExp[] = [
  /^\s*at\s+.+\(.+:\d+:\d+\)/,
  /^\s*at\s+[\w.$]+\([\w.$]+:\d+\)/,
  /^\s*File ".+", line \d+/,
  /^\s*-->\s+.+:\d+:\d+/,
  /^\s*\S+\.go:\d+\s+\+0x[0-9a-f]+/i,
];

const TIER2 =
  /\b(?:errors?|fail(?:ed|ure|ing|s)?|exception|panic|traceback|assert(?:ion)?|cannot|can not|not found|fatal|denied|refused|timed out|timeout|unreachable|invalid)\b/i;

const TIER3 = /\b(?:warn(?:ing)?|deprecated|deprecation)\b/i;

/** Phrases that mention errors/warnings only to say there are none; tiers 2–3 only. */
const BENIGN =
  /\b(?:0|no|zero)\s+(?:errors?|failures?|warnings?)\b|\berror rate\b|\berrors?:\s*0\b|\bwarnings?:\s*0\b|\bwithout (?:any )?errors?\b|\berror-free\b/i;

function tierOf(line: string): number | undefined {
  if (TIER0.some((re) => re.test(line))) return 0;
  if (TIER1.some((re) => re.test(line))) return 1;
  if (BENIGN.test(line)) return undefined;
  if (TIER2.test(line)) return 2;
  if (TIER3.test(line)) return 3;
  return undefined;
}

const categoryOf = (tier: number): SignalCategory =>
  tier === 1 ? 'frames' : tier === 3 ? 'warnings' : 'errors';

const normalize = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

const clip = (text: string): string =>
  text.length > MAX_RESCUED_LINE_CHARS ? `${text.slice(0, MAX_RESCUED_LINE_CHARS - 1)}…` : text;

/** Render one rescued group: `L2500: ERROR: … (×30)`. */
export function renderSignalGroup(g: SignalGroup): string {
  return `L${String(g.lineNo)}: ${g.text}${g.count > 1 ? ` (×${String(g.count)})` : ''}`;
}

/**
 * Scan `lines` (the elided region) for signal. `firstLineNo` is the 1-based line number of
 * `lines[0]` in read_log coordinates. `visible` holds normalized texts already rendered in the
 * head/tail, so a rescued line never duplicates a visible one. `clean` prepares a raw line for
 * display (ANSI/spinner stripping); classification runs on the cleaned text.
 */
export function scanSignalLines(
  lines: readonly string[],
  firstLineNo: number,
  visible: ReadonlySet<string>,
  clean: (line: string) => string,
): RescueResult {
  const byCategory: Record<SignalCategory, number> = { errors: 0, frames: 0, warnings: 0 };
  const groups = new Map<string, SignalGroup>();
  let total = 0;
  lines.forEach((raw, i) => {
    const text = clean(raw).trim();
    if (!text) return;
    const tier = tierOf(text);
    if (tier === undefined) return;
    const key = normalize(text);
    // Already rendered in the head/tail: not omitted signal, so it is not counted either.
    if (visible.has(key)) return;
    const category = categoryOf(tier);
    byCategory[category] += 1;
    total += 1;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing.tier = Math.min(existing.tier, tier);
      return;
    }
    groups.set(key, { tier, category, lineNo: firstLineNo + i, text: clip(text), count: 1 });
  });

  const ranked = [...groups.values()].sort((a, b) => a.tier - b.tier || a.lineNo - b.lineNo);
  const shown: SignalGroup[] = [];
  let budget = RESCUE_BUDGET_CHARS;
  for (const g of ranked) {
    if (shown.length >= MAX_RESCUED_LINES) break;
    const cost = renderSignalGroup(g).length + 1;
    if (cost > budget && shown.length > 0) continue;
    budget -= cost;
    shown.push(g);
  }
  shown.sort((a, b) => a.lineNo - b.lineNo);
  const represented = shown.reduce((sum, g) => sum + g.count, 0);
  return { shown, total, represented, byCategory };
}

/** `2 errors, 2 stack frames, 1 warning` — zero categories omitted. */
export function describeSignal(byCategory: Record<SignalCategory, number>): string {
  const parts: string[] = [];
  const add = (n: number, singular: string, plural: string): void => {
    if (n > 0) parts.push(`${String(n)} ${n === 1 ? singular : plural}`);
  };
  add(byCategory.errors, 'error', 'errors');
  add(byCategory.frames, 'stack frame', 'stack frames');
  add(byCategory.warnings, 'warning', 'warnings');
  return parts.join(', ');
}
