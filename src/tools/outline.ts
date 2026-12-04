import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { readTextOr } from '../core/atomic.js';
import { fileFingerprint, FingerprintCache, treeSignature } from '../guard/file-replay.js';
import { isSecretPath } from '../security/paths.js';
import { openError } from './did-you-mean.js';
import { SKIP_DIRS } from './search.js';
import {
  fail,
  ok,
  specialFileLabel,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from './types.js';

export interface Symbol {
  line: number;
  endLine?: number;
  kind: string;
  name: string;
  signature?: string;
}

const RULES: readonly [RegExp, string][] = [
  [/^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, 'function'],
  [/^\s*(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, 'function'],
  [
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?\s*=>/,
    'function',
  ],
  [/^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
  [/^\s*(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
  [/^\s*export\s+(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, 'interface'],
  [/^\s*export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/, 'type'],
  [/^\s*export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, 'enum'],
  [/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, 'const'],
  [
    /^\s*(?:public |private |protected |static |async |readonly )*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$/,
    'method',
  ],
  [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, 'def'],
  [/^\s*class\s+([A-Za-z_]\w*)\s*[(:]/, 'class'],
  [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, 'func'],
  [/^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, 'type'],
  [/^\s*(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/, 'item'],
];
const KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'function',
  'constructor',
]);

/** After these words a `/` opens a regex literal rather than dividing. */
const REGEX_AFTER_WORD = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);
/** After these characters a `/` opens a regex literal rather than dividing. */
const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>^~');

/**
 * Finds the line where balanced curly braces close after a declaration. Braces inside strings,
 * template text, regex literals and comments do not count — a body holding `'{'` or a regex
 * quantifier must not lose its span. Template interpolations count as code. The regex/division
 * call uses the standard previous-token heuristic; a scan that never closes falls back to the
 * declaration line, as before.
 */
export function findBraceEndLine(lines: readonly string[], startLine: number): number {
  let depth = 0;
  let seenBrace = false;
  // Brace depth at each open template interpolation `${`, innermost last.
  const templates: number[] = [];
  let state: 'code' | 'block-comment' | 'single' | 'double' | 'template' | 'regex' | 'regex-class' =
    'code';
  let prevSignificant = '';
  let word = '';
  let lastWord = '';
  for (let i = startLine - 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (state === 'single' || state === 'double') state = 'code';
    for (let j = 0; j < line.length; j++) {
      const ch = line[j] ?? '';
      const next = line[j + 1] ?? '';
      if (state === 'block-comment') {
        if (ch === '*' && next === '/') {
          state = 'code';
          j++;
        }
        continue;
      }
      if (state === 'single' || state === 'double') {
        if (ch === '\\') j++;
        else if (ch === (state === 'single' ? "'" : '"')) {
          state = 'code';
          prevSignificant = 'x';
          word = '';
          lastWord = '';
        }
        continue;
      }
      if (state === 'template') {
        if (ch === '\\') j++;
        else if (ch === '`') {
          state = 'code';
          prevSignificant = 'x';
          word = '';
          lastWord = '';
        } else if (ch === '$' && next === '{') {
          templates.push(depth);
          depth++;
          state = 'code';
          j++;
        }
        continue;
      }
      if (state === 'regex') {
        if (ch === '\\') j++;
        else if (ch === '[') state = 'regex-class';
        else if (ch === '/') {
          state = 'code';
          prevSignificant = 'x';
          word = '';
          lastWord = '';
        }
        continue;
      }
      if (state === 'regex-class') {
        if (ch === '\\') j++;
        else if (ch === ']') state = 'regex';
        continue;
      }
      // code
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        state = 'block-comment';
        j++;
        continue;
      }
      if (ch === "'") {
        state = 'single';
        continue;
      }
      if (ch === '"') {
        state = 'double';
        continue;
      }
      if (ch === '`') {
        state = 'template';
        continue;
      }
      if (ch === '/') {
        const regex =
          prevSignificant === '' ||
          REGEX_AFTER_CHAR.has(prevSignificant) ||
          REGEX_AFTER_WORD.has(lastWord);
        if (regex) state = 'regex';
        else prevSignificant = '/';
        word = '';
        lastWord = '';
        continue;
      }
      if (ch === '{') {
        depth++;
        seenBrace = true;
      } else if (ch === '}') {
        depth--;
        if (templates.length && depth === templates[templates.length - 1]) {
          templates.pop();
          state = 'template';
          continue;
        }
        if (seenBrace && depth <= 0) return i + 1;
      }
      if (/[\w$]/.test(ch)) {
        word += ch;
        prevSignificant = ch;
      } else if (ch.trim()) {
        if (word) lastWord = word;
        word = '';
        prevSignificant = ch;
      } else if (word) {
        lastWord = word;
        word = '';
      }
    }
  }
  return startLine;
}

/** Finds the end line of an indentation-delimited block (e.g. Python def/class). */
export function findPythonEndLine(lines: readonly string[], startLine: number): number {
  const defLine = lines[startLine - 1] ?? '';
  const match = /^\s*/.exec(defLine);
  const baseIndent = match ? match[0].length : 0;
  let lastNonEmpty = startLine;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) continue;
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    if (indent <= baseIndent) break;
    lastNonEmpty = i + 1;
  }
  return lastNonEmpty;
}

/** Deterministic, dependency-free symbol extraction with line boundary tracking. */
export function extractSymbols(text: string): Symbol[] {
  const out: Symbol[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const [re, kind] of RULES) {
      const m = re.exec(line);
      const name = m?.[1];
      if (name && !KEYWORDS.has(name)) {
        const startLine = i + 1;
        let endLine: number | undefined;
        if (kind === 'def' || (kind === 'class' && !line.includes('{'))) {
          const calculatedEnd = findPythonEndLine(lines, startLine);
          if (calculatedEnd > startLine) endLine = calculatedEnd;
        } else if (
          kind === 'function' ||
          kind === 'class' ||
          kind === 'interface' ||
          kind === 'method' ||
          kind === 'enum' ||
          kind === 'item' ||
          kind === 'func'
        ) {
          const calculatedEnd = findBraceEndLine(lines, startLine);
          if (calculatedEnd > startLine) endLine = calculatedEnd;
        }
        out.push({
          line: startLine,
          ...(endLine !== undefined ? { endLine } : {}),
          kind,
          name,
        });
        break;
      }
    }
  });
  return out;
}

/**
 * Symbols a packed outline shows at most. A read that refuses a huge file must not answer
 * with a second huge payload: top-level symbols (the file's map) come first, nested ones
 * fill the remaining slots, and the rest collapse into one remainder line.
 */
export const MAX_PACKED_SYMBOLS = 100;

/** Symbols not contained in another symbol's line range: the file's top-level map. */
function topLevelSymbols(symbols: readonly Symbol[]): Symbol[] {
  const sorted = [...symbols].sort(
    (a, b) => a.line - b.line || (b.endLine ?? b.line) - (a.endLine ?? a.line),
  );
  const top: Symbol[] = [];
  const open: number[] = []; // end lines of ranges still open at the current symbol
  for (const s of sorted) {
    while (open.length && (open[open.length - 1] ?? 0) < s.line) open.pop();
    if (!open.length) top.push(s);
    if (s.endLine !== undefined && s.endLine > s.line) open.push(s.endLine);
  }
  return top;
}

/** At most `max` symbols, top-level first, presented in line order; the rest are counted. */
function packSymbols(symbols: readonly Symbol[], max: number): { shown: Symbol[]; hidden: number } {
  if (symbols.length <= max) return { shown: [...symbols], hidden: 0 };
  const top = topLevelSymbols(symbols);
  const chosen = new Set<Symbol>(top.slice(0, max));
  if (chosen.size < max) {
    for (const s of symbols) {
      if (chosen.size >= max) break;
      chosen.add(s);
    }
  }
  return {
    shown: symbols.filter((s) => chosen.has(s)),
    hidden: symbols.length - chosen.size,
  };
}

export function renderOutline(
  symbols: readonly Symbol[],
  totalLines: number,
  opts?: { maxSymbols?: number; header?: string },
): string {
  if (!symbols.length) return `(no symbols found; ${totalLines} lines)`;
  const { shown, hidden } =
    opts?.maxSymbols !== undefined
      ? packSymbols(symbols, opts.maxSymbols)
      : { shown: symbols, hidden: 0 };
  return [
    opts?.header ?? `${totalLines} lines`,
    ...shown.map(symbolLine),
    ...(hidden ? [`… and ${hidden} more symbols not shown`] : []),
  ].join('\n');
}

function symbolLine(s: Symbol): string {
  const range = s.endLine && s.endLine > s.line ? ` (lines ${s.line}-${s.endLine})` : '';
  return `${String(s.line).padStart(5)}  ${s.kind} ${s.name}${range}`;
}

/** Total chars one `paths` outline result may return, headers and separators included. */
export const MAX_PATHS_CHARS = 12_000;

interface OutlineSection {
  path: string;
  totalLines: number;
  symbols: Symbol[];
  error?: string;
  /** True when this section replayed from the fingerprint cache (file unchanged). */
  cached?: boolean;
}

function sectionHead(s: OutlineSection): string {
  return `== ${s.path} ==`;
}

function renderSectionFull(s: OutlineSection): string {
  if (s.error !== undefined) return `${sectionHead(s)}\n${s.error}`;
  const body = `${sectionHead(s)}\n${renderOutline(s.symbols, s.totalLines)}`;
  return s.cached ? `${body}\n[cached: file unchanged]` : body;
}

/**
 * One paths-mode section within `maxChars`: header and line count always shown, symbol lines
 * packed until the budget runs out, the remainder counted with its one-call recovery. Error
 * sections are short and kept whole. A section that fits renders exactly as `renderSectionFull`.
 */
function renderSectionWithin(s: OutlineSection, maxChars: number): string {
  const full = renderSectionFull(s);
  if (full.length <= maxChars || s.error !== undefined || !s.symbols.length) return full;
  const lines = [`${s.totalLines} lines`];
  let used = sectionHead(s).length + 1 + (lines[0]?.length ?? 0);
  let shown = 0;
  for (const sym of s.symbols) {
    const line = symbolLine(sym);
    const omittedAfter = s.symbols.length - shown - 1;
    const note =
      omittedAfter > 0
        ? `\n… +${String(omittedAfter)} more symbols (outline ${s.path} directly for the full list)`
        : '';
    if (used + 1 + line.length + note.length > maxChars) break;
    lines.push(line);
    used += 1 + line.length;
    shown++;
  }
  const omitted = s.symbols.length - shown;
  if (omitted > 0)
    lines.push(`… +${String(omitted)} more symbols (outline ${s.path} directly for the full list)`);
  return `${sectionHead(s)}\n${lines.join('\n')}`;
}

/**
 * Fair per-section caps under one total budget (water-filling): every section gets an equal
 * cap, sections shorter than the cap hand their surplus to longer ones, and leftover chars go
 * to still-truncated sections in request order — never first-file-takes-all.
 */
function allocateSections(fullLengths: readonly number[], budget: number): number[] {
  const separators = 2 * Math.max(0, fullLengths.length - 1);
  const room = Math.max(0, budget - separators);
  const total = fullLengths.reduce((a, b) => a + b, 0);
  if (total <= room) return [...fullLengths];
  let lo = 0;
  let hi = Math.max(...fullLengths);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const used = fullLengths.reduce((a, len) => a + Math.min(len, mid), 0);
    if (used <= room) lo = mid;
    else hi = mid - 1;
  }
  const caps = fullLengths.map((len) => Math.min(len, lo));
  let leftover = room - caps.reduce((a, b) => a + b, 0);
  for (let i = 0; i < caps.length && leftover > 0; i++) {
    const grow = Math.min(leftover, (fullLengths[i] ?? 0) - (caps[i] ?? 0));
    caps[i] = (caps[i] ?? 0) + grow;
    leftover -= grow;
  }
  return caps;
}

/** Join paths-mode sections under MAX_PATHS_CHARS; under budget the join is today's verbatim. */
export function renderPathsSections(sections: readonly OutlineSection[]): string {
  const fulls = sections.map(renderSectionFull);
  const caps = allocateSections(
    fulls.map((f) => f.length),
    MAX_PATHS_CHARS,
  );
  return sections.map((s, i) => renderSectionWithin(s, caps[i] ?? 0)).join('\n\n');
}

/** Total chars one post-edit outline delta may return, header and overflow line included. */
export const MAX_OUTLINE_DELTA_CHARS = 600;
/** A uniform shift shared by at least this many symbols renders as one grouped line. */
const SHIFT_GROUP_MIN = 3;

function rangeOf(s: Symbol): string {
  return s.endLine && s.endLine > s.line ? `lines ${s.line}-${s.endLine}` : `line ${s.line}`;
}

function spanOf(s: Symbol): number {
  return (s.endLine ?? s.line) - s.line;
}

interface DeltaEntry {
  /** Sort position: the symbol's line in the after text (before text for removals). */
  at: number;
  /** Tie-break within one position: renames, added, span-changed, shifted, removed. */
  rank: number;
  text: string;
  /** Symbol changes this line accounts for (a shifted group line accounts for its members). */
  changes: number;
}

/**
 * The symbol-map changes between two versions of a file, as a compact block for an edit
 * result: added, removed, and renamed symbols with their ranges, symbols whose span grew
 * or shrank, and uniform shifts grouped on one line. Returns "" when the symbol map is
 * unchanged (the common body tweak), so non-structural edit results stay byte-identical.
 * Capped at MAX_OUTLINE_DELTA_CHARS with the overflow counted; `outline <path>` recovers
 * the full map in one call. Symbols pair by kind+name in occurrence order; a removed and
 * an added symbol of one kind starting on the same line read as a rename.
 */
export function outlineDelta(before: string, after: string, path?: string): string {
  if (before === after) return '';
  if (before.length > MAX_FILE_BYTES || after.length > MAX_FILE_BYTES) return '';
  const bSyms = extractSymbols(before);
  const aSyms = extractSymbols(after);
  if (!bSyms.length && !aSyms.length) return '';

  const key = (s: Symbol): string => `${s.kind}:${s.name}`;
  const group = (syms: readonly Symbol[]): Map<string, Symbol[]> => {
    const m = new Map<string, Symbol[]>();
    for (const s of syms) {
      const arr = m.get(key(s));
      if (arr) arr.push(s);
      else m.set(key(s), [s]);
    }
    return m;
  };
  const bBy = group(bSyms);
  const aBy = group(aSyms);

  const added: Symbol[] = [];
  const removed: Symbol[] = [];
  const spanChanged: { b: Symbol; a: Symbol }[] = [];
  const moved: { b: Symbol; a: Symbol }[] = [];
  for (const [k, bs] of bBy) {
    const as = aBy.get(k) ?? [];
    bs.forEach((b, i) => {
      const a = as[i];
      if (!a) {
        removed.push(b);
        return;
      }
      if (a.line === b.line && a.endLine === b.endLine) return;
      if (spanOf(a) !== spanOf(b)) spanChanged.push({ b, a });
      else moved.push({ b, a });
    });
  }
  for (const [k, as] of aBy) {
    const bs = bBy.get(k) ?? [];
    as.forEach((a, i) => {
      if (!bs[i]) added.push(a);
    });
  }

  const entries: DeltaEntry[] = [];
  // A removed and an added symbol of one kind starting on the same line is a rename in place.
  for (let i = removed.length - 1; i >= 0; i--) {
    const b = removed[i];
    if (!b) continue;
    const j = added.findIndex((a) => a.kind === b.kind && a.line === b.line);
    if (j < 0) continue;
    const a = added[j];
    if (!a) continue;
    entries.push({
      at: a.line,
      rank: 0,
      text: `~ ${a.kind} ${b.name} → ${a.name} (${rangeOf(a)})`,
      changes: 1,
    });
    removed.splice(i, 1);
    added.splice(j, 1);
  }
  for (const a of added)
    entries.push({
      at: a.line,
      rank: 1,
      text: `+ ${a.kind} ${a.name} (${rangeOf(a)})`,
      changes: 1,
    });
  for (const { b, a } of spanChanged)
    entries.push({
      at: a.line,
      rank: 2,
      text: `~ ${a.kind} ${a.name} (${rangeOf(b)} → ${rangeOf(a)})`,
      changes: 1,
    });
  const movedByDelta = new Map<number, { b: Symbol; a: Symbol }[]>();
  for (const m of moved) {
    const d = m.a.line - m.b.line;
    const arr = movedByDelta.get(d);
    if (arr) arr.push(m);
    else movedByDelta.set(d, [m]);
  }
  for (const [d, groupMoved] of movedByDelta) {
    const sorted = [...groupMoved].sort((x, y) => x.a.line - y.a.line);
    if (sorted.length >= SHIFT_GROUP_MIN) {
      const names = sorted.map((m) => `${m.a.kind} ${m.a.name}`);
      let listed = names.join(', ');
      if (listed.length > 200) {
        let cut = 0;
        while (cut < names.length && names.slice(0, cut + 1).join(', ').length <= 200) cut++;
        listed = `${names.slice(0, cut).join(', ')}, +${names.length - cut} more`;
      }
      entries.push({
        at: sorted[0]?.a.line ?? 0,
        rank: 3,
        text: `shifted ${d > 0 ? '+' : ''}${d}: ${listed}`,
        changes: sorted.length,
      });
    } else {
      for (const m of sorted)
        entries.push({
          at: m.a.line,
          rank: 3,
          text: `~ ${m.a.kind} ${m.a.name} (${rangeOf(m.b)} → ${rangeOf(m.a)})`,
          changes: 1,
        });
    }
  }
  for (const b of removed)
    entries.push({
      at: b.line,
      rank: 4,
      text: `- ${b.kind} ${b.name} (was ${rangeOf(b)})`,
      changes: 1,
    });

  if (!entries.length) return '';
  entries.sort((x, y) => x.at - y.at || x.rank - y.rank);

  const afterLines = after.split('\n').length;
  const header = `outline delta (file now ${afterLines} lines):`;
  const totalChanges = entries.reduce((n, e) => n + e.changes, 0);
  const overflowLine = (k: number): string =>
    `… and ${k} more outline changes (${path ? `outline ${path}` : 'run outline'} for the full map)`;
  const full = [header, ...entries.map((e) => e.text)].join('\n');
  if (full.length <= MAX_OUTLINE_DELTA_CHARS) return full;

  // Pack entries under the budget, reserving room for the overflow line (sized with the
  // full change count, an upper bound: fewer shown changes only shrink its digits).
  const overflowLen = overflowLine(totalChanges).length;
  const lines = [header];
  let used = header.length;
  let shown = 0;
  for (const e of entries) {
    if (used + 1 + e.text.length + 1 + overflowLen > MAX_OUTLINE_DELTA_CHARS) break;
    lines.push(e.text);
    used += 1 + e.text.length;
    shown += e.changes;
  }
  lines.push(overflowLine(totalChanges - shown));
  return lines.join('\n');
}

/** Files one outline call may take through `paths`. */
export const MAX_OUTLINE_FILES = 20;
/** Files a directory outline returns. The rest are a one-line remainder, not a dump. */
export const MAX_DIR_FILES = 80;
/** Top symbols per file in a directory outline. Matches the codebase map's own cap. */
export const MAX_DIR_SYMBOLS = 8;
/**
 * Chars a directory outline returns, header included. The count caps alone let fat entries
 * (long paths, long map purposes) reach ~38k chars; entries pack top-level-first under this
 * budget and the remainder is counted in the header, recoverable by outlining a subdirectory.
 */
export const MAX_DIR_CHARS = 12_000;
/** Stored-map purpose text kept per entry; the map's prose is orientation, not content. */
const MAX_PURPOSE_CHARS = 100;
/** Candidate paths a directory walk collects before packing; beyond this the slice truncates. */
const MAX_DIR_CANDIDATES = 2_000;
const MAX_FILE_BYTES = 1_000_000;
const WALK_MAX_DEPTH = 8;

const SOURCE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|scala|sh)$/i;

/**
 * Rendered outlines replay while the files behind them keep their stat
 * fingerprints: a repeat outline of an unchanged file (or directory slice)
 * costs one stat instead of a re-read + symbol extraction. Errors are never
 * stored. The marker tells the model the map it already has is still exact.
 */
const replay = new FingerprintCache<string>(64, 256_000, (s) => s.length);
const sectionReplay = new FingerprintCache<OutlineSection>(64, 256_000, (s) =>
  s.symbols.reduce((n, sym) => n + sym.name.length + 32, 64),
);
let executions = 0;

export const _internal = {
  /** File reads + symbol extractions actually performed (replays excluded). */
  executions: (): number => executions,
  replayStats: () => {
    const a = replay.stats();
    const b = sectionReplay.stats();
    return {
      hits: a.hits + b.hits,
      misses: a.misses + b.misses,
      stores: a.stores + b.stores,
      evictions: a.evictions + b.evictions,
      entries: a.entries + b.entries,
      weight: a.weight + b.weight,
    };
  },
  resetReplay: (): void => {
    replay.clear();
    sectionReplay.clear();
    executions = 0;
  },
};

const schema = z.strictObject({
  path: z.string().optional().describe('File or directory'),
  paths: z
    .array(z.string())
    .min(1)
    .max(MAX_OUTLINE_FILES)
    .optional()
    .describe(`Files (max ${MAX_OUTLINE_FILES})`),
});

interface SliceEntry {
  path: string;
  lines: number;
  symbols: string[];
  purpose?: string;
}

const storedSchema = z.object({
  entries: z.array(
    z.object({
      path: z.string(),
      lines: z.number(),
      symbols: z.array(z.string()).optional(),
      purpose: z.string().optional(),
    }),
  ),
});

function normalizeDir(path: string): string {
  const n = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return n === '.' ? '' : n;
}

function underDir(file: string, dir: string): boolean {
  if (!dir) return true;
  return file === dir || file.startsWith(`${dir}/`);
}

function formatEntry(e: SliceEntry): string {
  const symbols = e.symbols.slice(0, MAX_DIR_SYMBOLS);
  const sym = symbols.length ? `: ${symbols.join(', ')}` : '';
  const purpose = e.purpose
    ? ` — ${e.purpose.length > MAX_PURPOSE_CHARS ? `${e.purpose.slice(0, MAX_PURPOSE_CHARS)}…` : e.purpose}`
    : '';
  return `${e.path} (${e.lines})${purpose}${sym}`;
}

/** Top-level entries first (fewest path segments), then by path: the map's shape before detail. */
function byDepthThenPath(a: string, b: string): number {
  const depth = a.split('/').length - b.split('/').length;
  return depth !== 0 ? depth : a < b ? -1 : a > b ? 1 : 0;
}

function renderDirSlice(dir: string, entries: readonly SliceEntry[], truncated: boolean): string {
  const label = dir || '.';
  if (!entries.length) return `(no files under ${label})`;
  const sorted = [...entries].sort((a, b) => byDepthThenPath(a.path, b.path));
  // Reserve the header (label + fixed text) so the whole result stays within MAX_DIR_CHARS.
  const budget = MAX_DIR_CHARS - (label.length + 64);
  const shown: SliceEntry[] = [];
  let used = 0;
  for (const e of sorted) {
    if (shown.length >= MAX_DIR_FILES) break;
    const cost = formatEntry(e).length + 1;
    if (shown.length && used + cost > budget) break;
    shown.push(e);
    used += cost;
  }
  const cut = truncated || shown.length < entries.length;
  const head = cut
    ? `${label} (${shown.length} files shown; outline a subdirectory for the rest)`
    : `${label} (${shown.length} files)`;
  return [head, ...shown.map(formatEntry)].join('\n');
}

/** The stored codebase map, or undefined when this run has not built one. Never rebuilds it. */
async function storedEntries(ctx: ToolContext): Promise<SliceEntry[] | undefined> {
  const text = await readTextOr(ctx.store.file('codemap.json'), '');
  if (!text) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  const parsed = storedSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return parsed.data.entries.map((e) => ({
    path: e.path,
    lines: e.lines,
    symbols: e.symbols ?? [],
    ...(e.purpose ? { purpose: e.purpose } : {}),
  }));
}

async function entryFromFile(abs: string, rel: string): Promise<SliceEntry | undefined> {
  const info = await stat(abs).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_FILE_BYTES) return undefined;
  const text = await readFile(abs, 'utf8').catch(() => undefined);
  if (text === undefined || text.includes('\0')) return undefined;
  executions++;
  const symbols = SOURCE.test(rel)
    ? extractSymbols(text)
        .slice(0, MAX_DIR_SYMBOLS)
        .map((s) => `${s.kind} ${s.name}`)
    : [];
  return { path: rel, lines: text.split('\n').length, symbols };
}

/**
 * One directory only, when no codebase map is stored (chat, or a run before the map exists).
 * Collects candidate paths (bounded), orders them top-level-first, and reads only the first
 * `MAX_DIR_FILES` — the char budget in `renderDirSlice` may show fewer still.
 */
async function collectDiskFiles(
  root: string,
  absDir: string,
): Promise<{ files: string[]; truncated: boolean }> {
  const found: string[] = [];
  // False when the walk stopped early (candidate cap or depth): the slice is a prefix.
  const visit = async (dir: string, depth: number): Promise<boolean> => {
    if (found.length >= MAX_DIR_CANDIDATES) return false;
    if (depth > WALK_MAX_DEPTH) return false;
    const listed = await readdir(dir, { withFileTypes: true }).catch(() => []);
    listed.sort((a, b) => (a.name < b.name ? -1 : 1));
    let complete = true;
    for (const e of listed) {
      if (found.length >= MAX_DIR_CANDIDATES) return false;
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const abs = join(dir, e.name);
      const rel = relative(root, abs).split(sep).join('/');
      if (rel.startsWith('..') || isSecretPath(rel)) continue;
      if (e.isDirectory()) {
        if (!(await visit(abs, depth + 1))) complete = false;
      } else if (e.isFile()) found.push(rel);
    }
    return complete;
  };
  const complete = await visit(absDir, 1);
  return { files: found, truncated: !complete };
}

async function outlineDirectory(
  dirRel: string,
  abs: string,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const mapFile = ctx.store.file('codemap.json');
  const mapFp = await fileFingerprint(mapFile);
  if (mapFp) {
    const key = `mapdir:${mapFile}:${dirRel}`;
    const hit = replay.get(key, mapFp);
    if (hit !== undefined) return ok(`${hit}\n[cached: codebase map unchanged]`);
    const stored = await storedEntries(ctx);
    if (stored) {
      const entries = stored.filter((e) => underDir(e.path, dirRel));
      const rendered = renderDirSlice(dirRel, entries, false);
      replay.set(key, mapFp, rendered);
      return ok(rendered);
    }
  }
  const { files, truncated: walkTruncated } = await collectDiskFiles(ctx.jail.root, abs);
  const shown = [...files].sort(byDepthThenPath).slice(0, MAX_DIR_FILES);
  const truncated = walkTruncated || files.length > MAX_DIR_FILES;
  const signature = `${await treeSignature(ctx.jail.root, shown)}:${String(truncated)}`;
  const key = `diskdir:${abs}`;
  const hit = replay.get(key, signature);
  if (hit !== undefined) return ok(`${hit}\n[cached: directory unchanged]`);
  const entries: SliceEntry[] = [];
  for (const rel of shown) {
    const entry = await entryFromFile(join(ctx.jail.root, rel), rel);
    if (entry) entries.push(entry);
  }
  const rendered = renderDirSlice(dirRel, entries, truncated);
  replay.set(key, signature, rendered);
  return ok(rendered);
}

async function outlineData(path: string, ctx: ToolContext): Promise<OutlineSection> {
  try {
    const abs = ctx.jail.resolve(path, 'read');
    const special = await specialFileLabel(abs);
    if (special)
      return {
        path,
        totalLines: 0,
        symbols: [],
        error: `${path} is not a regular file (${special}); not outlined`,
      };
    const fp = await fileFingerprint(abs);
    if (fp) {
      const hit = sectionReplay.get(`file:${abs}`, fp);
      if (hit !== undefined) return { ...hit, path, cached: true };
    }
    const text = await readFile(abs, 'utf8');
    executions++;
    const section: OutlineSection = {
      path,
      totalLines: text.split('\n').length,
      symbols: extractSymbols(text),
    };
    if (fp) sectionReplay.set(`file:${abs}`, fp, section);
    return section;
  } catch (err) {
    const error = await openError(ctx, path, err, '', 'outline');
    return { path, totalLines: 0, symbols: [], error };
  }
}

async function outlineOne(path: string, ctx: ToolContext): Promise<ToolOutput> {
  const s = await outlineData(path, ctx);
  if (s.error !== undefined) return fail(s.error);
  const rendered = renderOutline(s.symbols, s.totalLines);
  return ok(s.cached ? `${rendered}\n[cached: file unchanged]` : rendered);
}

/** A directory path is the map slice; a file path is today's symbol outline. `paths` stays files. */
async function outlineTarget(path: string, ctx: ToolContext): Promise<ToolOutput> {
  let abs: string;
  try {
    abs = ctx.jail.resolve(path, 'read');
  } catch (err) {
    return fail(await openError(ctx, path, err, '', 'outline'));
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(abs);
  } catch (err) {
    return fail(await openError(ctx, path, err, '', 'outline'));
  }
  if (info.isDirectory()) return outlineDirectory(normalizeDir(ctx.jail.relative(abs)), abs, ctx);
  if (info.isFile()) return outlineOne(path, ctx);
  return fail(`cannot outline ${path}: not a file or directory`);
}

export const outlineTool: Tool<typeof schema> = {
  name: 'outline',
  description: "A file's symbols with line numbers, or a directory's map.",
  schema,
  readOnly: true,
  concurrent: true,
  async run(input, ctx) {
    if (input.paths && input.path !== undefined)
      return fail('outline takes either path or paths: [...], not both');
    if (!input.paths) {
      if (input.path === undefined) return fail('outline needs path, or paths: [...]');
      return outlineTarget(input.path, ctx);
    }
    const sections = await Promise.all(input.paths.map((p) => outlineData(p, ctx)));
    const content = renderPathsSections(sections);
    return sections.every((s) => s.error !== undefined) ? fail(content) : ok(content);
  },
};
