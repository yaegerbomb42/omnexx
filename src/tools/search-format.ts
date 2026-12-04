/**
 * Turns ripgrep's `path:line:text` / `path-line-text` output into the cheapest form that still
 * answers the search: a few matches keep their context, more matches lose it, and a wide search
 * becomes an overview (files, counts, the first match each) that points at where to look next.
 * Paths are printed once per file instead of on every line. When the caller supplies each file's
 * symbols, matches are also tagged with the symbol enclosing them — one header per match group
 * in grouped results, a per-file summary in overviews — so navigation starts from structure
 * instead of costing follow-up reads to learn what function each hit lives in.
 */

/** Up to this many matches keep their surrounding context lines. */
export const CONTEXT_MAX = 12;
/** Up to this many matches are all listed; beyond it the result is an overview. */
export const LIST_MAX = 40;
/** Files shown in an overview. */
const OVERVIEW_FILES = 25;
/** A matched line in an overview is cut to this many characters. */
const OVERVIEW_LINE_CHARS = 120;
/** Total chars symbol tags may add to a grouped result; further groups go untagged, counted. */
export const MAX_TAG_CHARS = 1_200;
/** Total chars symbol tags may add to an overview; further files go untagged, counted. */
const MAX_OVERVIEW_TAG_CHARS = 1_000;
/** Symbols named in one overview tag before the rest collapse into a count. */
const MAX_OVERVIEW_SYMBOLS = 3;

/**
 * A symbol that may enclose a match line: the structural subset of outline's Symbol the
 * formatter needs, declared here so formatting stays independent of symbol extraction.
 */
export interface EnclosingSymbol {
  line: number;
  endLine?: number;
  kind: string;
  name: string;
}

/**
 * The innermost symbol whose span contains `line`, or undefined for top-level code. Only
 * symbols with a real span count: a single-line declaration's tag would repeat the match text
 * already shown, while a spanning symbol gives the range to jump to.
 */
export function enclosingSymbol(
  symbols: readonly EnclosingSymbol[],
  line: number,
): EnclosingSymbol | undefined {
  let best: EnclosingSymbol | undefined;
  let bestSpan = Infinity;
  for (const s of symbols) {
    if (s.endLine === undefined || s.endLine <= s.line) continue;
    if (line < s.line || line > s.endLine) continue;
    const span = s.endLine - s.line;
    if (span < bestSpan || (span === bestSpan && best !== undefined && s.line > best.line)) {
      best = s;
      bestSpan = span;
    }
  }
  return best;
}

function symbolKey(s: EnclosingSymbol | undefined): string {
  return s ? `${String(s.line)}:${s.kind}:${s.name}` : '';
}

function symbolRange(s: EnclosingSymbol): string {
  return s.endLine && s.endLine > s.line
    ? `lines ${String(s.line)}-${String(s.endLine)}`
    : `line ${String(s.line)}`;
}

/** Match line numbers per file, in result order. */
export function matchLinesByFile(lines: readonly string[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const h of parseAll(lines))
    if (h.match) out.set(h.file, [...(out.get(h.file) ?? []), h.line]);
  return out;
}

interface Hit {
  file: string;
  line: number;
  text: string;
  match: boolean;
}

const MATCH = /^(.+?):(\d+):(.*)$/;
const CONTEXT = /^(.+?)-(\d+)-(.*)$/;

/** A context line `file-12-text`, read against the files the matches named (names may hold -2-). */
function parseContext(raw: string, files: ReadonlySet<string>): Hit | undefined {
  for (const file of files) {
    const m = raw.startsWith(`${file}-`) ? /^(\d+)-(.*)$/.exec(raw.slice(file.length + 1)) : null;
    if (m) return { file, line: Number(m[1]), text: m[2] ?? '', match: false };
  }
  const m = CONTEXT.exec(raw);
  return m ? { file: m[1] ?? '', line: Number(m[2]), text: m[3] ?? '', match: false } : undefined;
}

/** `path\0` + `12:text` / `12-text` (rg --null): no ambiguity about where the path ends. */
function parseNul(raw: string): Hit | undefined {
  const at = raw.indexOf('\0');
  // No separator (a stray line in mixed output): `raw.slice(0, -1)` would invent a file name by
  // dropping the line's last character, so refuse it instead.
  if (at < 0) return undefined;
  const m = /^(\d+)([:-])(.*)$/.exec(raw.slice(at + 1));
  if (!m) return undefined;
  return { file: raw.slice(0, at), line: Number(m[1]), text: m[3] ?? '', match: m[2] === ':' };
}

function parseAll(lines: readonly string[]): Hit[] {
  const clean = lines.map((l) => l.replace(/^\.\//, ''));
  if (clean.some((l) => l.includes('\0')))
    return clean.map(parseNul).filter((h): h is Hit => h !== undefined);
  const matches = new Map<string, Hit>();
  for (const raw of clean) {
    const m = MATCH.exec(raw);
    if (m)
      matches.set(raw, { file: m[1] ?? '', line: Number(m[2]), text: m[3] ?? '', match: true });
  }
  const files = new Set([...matches.values()].map((h) => h.file));
  return clean
    .map((raw) => matches.get(raw) ?? parseContext(raw, files))
    .filter((h): h is Hit => h !== undefined);
}

function byFile(hits: readonly Hit[]): Map<string, Hit[]> {
  const groups = new Map<string, Hit[]>();
  for (const h of hits) groups.set(h.file, [...(groups.get(h.file) ?? []), h]);
  return groups;
}

/**
 * The symbol owning each row: a match owns itself; a context row belongs to the nearest match
 * (ties to the earlier one), so leading context renders under its match's header.
 */
function rowSymbols(
  rows: readonly Hit[],
  symbols: readonly EnclosingSymbol[],
): (EnclosingSymbol | undefined)[] {
  const matchAt = rows.flatMap((r, i) => (r.match ? [i] : []));
  return rows.map((r) => {
    if (r.match) return enclosingSymbol(symbols, r.line);
    let owner: number | undefined;
    let bestDist = Infinity;
    for (const m of matchAt) {
      const dist = Math.abs((rows[m]?.line ?? 0) - r.line);
      if (dist < bestDist) {
        bestDist = dist;
        owner = m;
      }
    }
    return owner === undefined ? undefined : enclosingSymbol(symbols, rows[owner]?.line ?? 0);
  });
}

function grouped(
  hits: readonly Hit[],
  withContext: boolean,
  symbolsByFile?: ReadonlyMap<string, readonly EnclosingSymbol[]>,
): string {
  const kept = withContext ? hits : hits.filter((h) => h.match);
  const width = String(Math.max(...kept.map((h) => h.line))).length;
  const out: string[] = [];
  let tagChars = 0;
  let omittedGroups = 0;
  for (const [file, rows] of byFile(kept)) {
    out.push(file);
    const symbols = symbolsByFile?.get(file);
    const owners = symbols ? rowSymbols(rows, symbols) : rows.map(() => undefined);
    const perSymbol = new Map<string, number>();
    rows.forEach((r, i) => {
      if (!r.match) return;
      const key = symbolKey(owners[i]);
      if (key) perSymbol.set(key, (perSymbol.get(key) ?? 0) + 1);
    });
    let current = '';
    rows.forEach((r, i) => {
      const owner = owners[i];
      const key = symbolKey(owner);
      if (key !== current) {
        current = key;
        if (owner) {
          const n = perSymbol.get(key) ?? 1;
          const header = `  in ${owner.kind} ${owner.name} (${symbolRange(owner)})${n > 1 ? ` · ${String(n)} matches` : ''}`;
          if (tagChars + header.length + 1 <= MAX_TAG_CHARS) {
            out.push(header);
            tagChars += header.length + 1;
          } else {
            omittedGroups++;
          }
        }
      }
      out.push(`  ${String(r.line).padStart(width)}${r.match ? ':' : '-'}${r.text}`);
    });
  }
  if (omittedGroups > 0)
    out.push(`(symbol tags omitted for ${String(omittedGroups)} more match groups)`);
  return out.join('\n');
}

/**
 * One overview file's symbol summary: a single enclosing symbol with its range when it holds
 * every match, else per-symbol match counts (top-level matches counted only when mixed in).
 * Undefined when no match sits inside a symbol — the tag would carry no information.
 */
function overviewTag(
  rows: readonly Hit[],
  symbols: readonly EnclosingSymbol[],
): string | undefined {
  const buckets = new Map<string, { symbol?: EnclosingSymbol; n: number }>();
  for (const r of rows) {
    const s = enclosingSymbol(symbols, r.line);
    const key = symbolKey(s);
    const bucket = buckets.get(key) ?? { ...(s ? { symbol: s } : {}), n: 0 };
    bucket.n++;
    buckets.set(key, bucket);
  }
  const named = [...buckets.values()].filter((b) => b.symbol);
  if (!named.length) return undefined;
  const only = named[0];
  if (named.length === 1 && only?.symbol && only.n === rows.length)
    return `  [in ${only.symbol.kind} ${only.symbol.name} (${symbolRange(only.symbol)})]`;
  const sorted = [...buckets.values()].sort((a, b) => b.n - a.n);
  const shown = sorted
    .slice(0, MAX_OVERVIEW_SYMBOLS)
    .map((b) =>
      b.symbol ? `${b.symbol.kind} ${b.symbol.name}×${String(b.n)}` : `top-level×${String(b.n)}`,
    );
  const rest = sorted.length - shown.length;
  return `  [${shown.join(', ')}${rest > 0 ? `, +${String(rest)} more` : ''}]`;
}

function overview(
  matches: readonly Hit[],
  symbolsByFile?: ReadonlyMap<string, readonly EnclosingSymbol[]>,
): string {
  const files = [...byFile(matches)].sort((a, b) => b[1].length - a[1].length);
  let tagChars = 0;
  let omittedTags = 0;
  const shown = files.slice(0, OVERVIEW_FILES).map(([file, rows]) => {
    const first = rows[0];
    const text = (first?.text ?? '').trim().slice(0, OVERVIEW_LINE_CHARS);
    let tag = '';
    const symbols = symbolsByFile?.get(file);
    if (symbols) {
      const candidate = overviewTag(rows, symbols);
      if (candidate) {
        if (tagChars + candidate.length <= MAX_OVERVIEW_TAG_CHARS) {
          tag = candidate;
          tagChars += candidate.length;
        } else {
          omittedTags++;
        }
      }
    }
    return `${file} (${String(rows.length)})  ${String(first?.line ?? 0)}:  ${text}${tag}`;
  });
  const more = files.length - shown.length;
  return [
    `${String(matches.length)} matches in ${String(files.length)} files (too many to list; most first):`,
    ...shown,
    ...(more > 0 ? [`… and ${String(more)} more files`] : []),
    ...(omittedTags > 0 ? [`(symbol tags omitted for ${String(omittedTags)} files)`] : []),
    'To see the matches, narrow with path or glob, or search a more specific pattern.',
  ].join('\n');
}

/** Matches per file, for the "has more than N matches" note. */
export function matchCounts(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const h of parseAll(lines)) if (h.match) counts.set(h.file, (counts.get(h.file) ?? 0) + 1);
  return counts;
}

/**
 * Format search hits. With `symbolsByFile`, matches are tagged with their enclosing symbol:
 * grouped results get one header per match group, overviews a per-file symbol summary. Without
 * it the output is the plain tiered rendering.
 */
export function formatHits(
  lines: readonly string[],
  symbolsByFile?: ReadonlyMap<string, readonly EnclosingSymbol[]>,
): string {
  const hits = parseAll(lines);
  const matches = hits.filter((h) => h.match);
  if (matches.length > LIST_MAX) return overview(matches, symbolsByFile);
  return grouped(hits, matches.length <= CONTEXT_MAX, symbolsByFile);
}
