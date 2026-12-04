/**
 * AST Slice + 1-Hop Signature Auto-Packer.
 *
 * `packSymbolContext` answers "show me symbol X" with the symbol's full AST node (its
 * definition span) plus the *signatures only* of everything it touches one hop away —
 * callees and imported/called type definitions — instead of whole files. The seed body is
 * the only full text in the pack; neighbors collapse to one line each via the repomap's
 * `collapseSignature`, which is where the token saving lives: a 400-line file with a
 * 20-line target function costs the function plus a dozen one-liners, not 400 lines.
 *
 * A per-cycle symbol-hash lease keeps repeats cheap: the first pack of a symbol emits its
 * content and records a hash of its span text; a later pack in the same cycle that finds
 * the hash unchanged emits a one-line pointer instead ("packed earlier this cycle"). The
 * lease is sound only while the earlier pack is still in the model's context, so callers
 * reset it wherever history is compacted or a new cycle starts (the loop does, alongside
 * the read cache prune).
 *
 * Extraction is lazy and bounded: the packer host loads the seed file, resolves its
 * relative imports, and adds same-directory siblings (package-style languages), extracting
 * each on demand with a content-hash cache. It never indexes the whole repository for one
 * read. Every failure mode — unsupported language, unparseable file, unknown symbol —
 * degrades to ranged file text with a `fallback` reason; the packer never throws into a
 * read path.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { estimateTokens } from '../core/tokens.js';
import { createExtractor, type Extractor } from '../core/repomap/extract.js';
import { languageForPath } from '../core/repomap/queries.js';
import { collapseSignature } from '../core/repomap/signature.js';
import type { FileExtraction, RepoTag } from '../core/repomap/types.js';

/** Default pack budget; matches `sliceContext`'s default so the two slicers feel alike. */
export const PACK_DEFAULT_TOKEN_BUDGET = 4_000;
/** Neighbor signatures kept before budget shedding (relevance-ordered). */
const MAX_NEIGHBORS = 24;
/** Same-name definitions linked per referenced name (caps ambiguous fan-out). */
const MAX_TARGETS_PER_NAME = 2;
/** Neighbor files (imports + siblings) loaded per pack. */
const MAX_NEIGHBOR_FILES = 12;

/** Lease key for one symbol: `${path}#${symbol}`. */
export function symbolKey(path: string, symbol: string): string {
  return `${path}#${symbol}`;
}

/** Short content hash of a symbol's span text; the lease's change detector. */
export function hashSpanText(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 12);
}

/**
 * Per-cycle record of which symbols were already packed, by span-text hash. A hit means
 * "the model already has this exact text in context" and the packer may answer with a
 * pointer line. Reset at cycle boundaries and whenever history is compacted.
 */
export interface SymbolLease {
  get(key: string): string | undefined;
  set(key: string, hash: string): void;
  reset(): void;
  readonly size: number;
}

export function createSymbolLease(): SymbolLease {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key),
    set: (key, hash) => {
      map.set(key, hash);
    },
    reset: () => {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

/** One loaded source file with its extraction. */
export interface PackerFile {
  readonly path: string;
  readonly text: string;
  readonly lines: readonly string[];
  readonly extraction: FileExtraction;
}

/**
 * Lazy file access for the packer. `load` reads and extracts one repo-relative file
 * (content-hash cached, so re-loads after edits re-extract); `neighborFiles` returns the
 * bounded set of files that may define the seed's 1-hop neighbors.
 */
export interface PackerHost {
  load(path: string): Promise<PackerFile | undefined>;
  /**
   * Candidate neighbor files for a seed file: resolved imports (`imported: true`) first,
   * then same-directory siblings. The tier matters for ranking: a generic method name
   * (`emit`, `now`) matches definitions everywhere, and only import-reachable ones are
   * plausible 1-hop targets.
   */
  neighborFiles(seed: PackerFile): Promise<readonly { file: PackerFile; imported: boolean }[]>;
}

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const PROBE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
] as const;

/** Candidate repo-relative paths for one relative import specifier, best first. */
function importCandidates(seedPath: string, specifier: string): string[] {
  const dir = dirname(seedPath);
  const joined = specifier.startsWith('/')
    ? specifier.slice(1)
    : dir === '.'
      ? specifier
      : `${dir}/${specifier}`;
  // Normalize `.` / `..` segments without touching the filesystem.
  const parts: string[] = [];
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  const base = parts.join('/');
  if (!base) return [];
  const out = [base];
  // TS/NodeNext style: `./types.js` names `./types.ts` on disk.
  const swapped = base
    .replace(/\.mjs$/, '.mts')
    .replace(/\.cjs$/, '.cts')
    .replace(/\.js$/, '.ts')
    .replace(/\.jsx$/, '.tsx');
  if (swapped !== base) out.push(swapped);
  for (const ext of PROBE_EXTENSIONS) out.push(`${base}${ext}`);
  for (const ext of PROBE_EXTENSIONS) out.push(`${base}/index${ext}`);
  return out;
}

/** Candidate paths for a Python dotted import (`app.models`, `.models`, `..pkg.mod`). */
function pythonCandidates(seedPath: string, specifier: string): string[] {
  const dots = /^\.+/.exec(specifier)?.[0].length ?? 0;
  const rest = specifier.slice(dots).replace(/\./g, '/');
  if (!rest) return [];
  const out: string[] = [];
  if (dots > 0) {
    let dir = dirname(seedPath);
    for (let i = 1; i < dots; i += 1) dir = dirname(dir);
    const base = dir === '.' ? rest : `${dir}/${rest}`;
    out.push(`${base}.py`, `${base}/__init__.py`);
  } else {
    out.push(`${rest}.py`, `${rest}/__init__.py`);
    const dir = dirname(seedPath);
    if (dir !== '.') out.push(`${dir}/${rest}.py`, `${dir}/${rest}/__init__.py`);
  }
  return out;
}

/**
 * A packer host rooted at `root` (the worktree). Reads are plain fs reads under the root;
 * callers enforce their own jail on the seed path before packing. Extraction prefers
 * tree-sitter and falls back to the builtin extractor, mirroring `extractRepository`.
 */
export function createPackerHost(root: string): PackerHost {
  let extractorPromise: Promise<Extractor> | undefined;
  const extractor = (): Promise<Extractor> => {
    extractorPromise ??= createExtractor('auto').then((c) => c.extractor);
    return extractorPromise;
  };
  const cache = new Map<string, { hash: string; file: PackerFile }>();

  const load = async (path: string): Promise<PackerFile | undefined> => {
    const rel = path.replace(/\\/g, '/').replace(/^\.\//, '');
    let text: string;
    try {
      text = await readFile(join(root, ...rel.split('/')), 'utf8');
    } catch {
      return undefined;
    }
    if (text.includes('\0')) return undefined;
    const hash = hashSpanText(text);
    const hit = cache.get(rel);
    if (hit?.hash === hash) return hit.file;
    const extraction = (await extractor()).extract(rel, text);
    const file: PackerFile = { path: rel, text, lines: text.split('\n'), extraction };
    cache.set(rel, { hash, file });
    return file;
  };

  const neighborFiles = async (
    seed: PackerFile,
  ): Promise<readonly { file: PackerFile; imported: boolean }[]> => {
    const out: { file: PackerFile; imported: boolean }[] = [];
    const seen = new Set<string>([seed.path]);
    const push = async (candidate: string, imported: boolean): Promise<boolean> => {
      if (out.length >= MAX_NEIGHBOR_FILES) return false;
      if (seen.has(candidate)) return true;
      const file = await load(candidate);
      if (!file) return true;
      seen.add(candidate);
      out.push({ file, imported });
      return out.length < MAX_NEIGHBOR_FILES;
    };
    // Import targets first: they are where cross-file callees and types live.
    for (const specifier of seed.extraction.imports) {
      const candidates = specifier.startsWith('.')
        ? [
            ...importCandidates(seed.path, specifier),
            ...(seed.extraction.language === 'python'
              ? pythonCandidates(seed.path, specifier)
              : []),
          ]
        : seed.extraction.language === 'python'
          ? pythonCandidates(seed.path, specifier)
          : [];
      for (const candidate of candidates) {
        if (seen.has(candidate)) break;
        const before = out.length;
        if (!(await push(candidate, true))) return out;
        if (out.length > before) break; // first existing candidate wins for this specifier
      }
      if (out.length >= MAX_NEIGHBOR_FILES) return out;
    }
    // Same-directory siblings: package-style languages (Go, Python) and unimported helpers.
    const dir = dirname(seed.path);
    const entries = await readdir(dir === '.' ? root : join(root, ...dir.split('/')), {
      withFileTypes: true,
    }).catch(() => []);
    const siblings = entries
      .filter((e) => e.isFile())
      .map((e) => (dir === '.' ? e.name : `${dir}/${e.name}`))
      .filter((p) => languageForPath(p) !== null)
      .sort(byCodeUnits);
    for (const sibling of siblings) {
      if (!(await push(sibling, false))) break;
    }
    return out;
  };

  return { load, neighborFiles };
}

const hostsByRoot = new Map<string, PackerHost>();

/**
 * The shared packer host for a worktree root. Hosts are cheap to keep: file contents are
 * re-read on every load and extractions re-validated by content hash, so a long-lived host
 * never serves stale symbols after an edit.
 */
export function packerHostForRoot(root: string): PackerHost {
  let host = hostsByRoot.get(root);
  if (!host) {
    host = createPackerHost(root);
    hostsByRoot.set(root, host);
  }
  return host;
}

export interface PackSymbolInput {
  readonly host: PackerHost;
  /** Repo-relative POSIX path of the seed file. */
  readonly path: string;
  /** Symbol to pack. Mutually exclusive-ish with `line`; symbol wins when both are set. */
  readonly symbol?: string;
  /** 1-based line inside the wanted definition (seed = enclosing definition). */
  readonly line?: number;
  /** Known definition span (e.g. from `read_symbol`'s lookup); skips seed re-resolution. */
  readonly seedSpan?: { readonly start: number; readonly end: number };
  /** Token budget for the whole pack. Default {@link PACK_DEFAULT_TOKEN_BUDGET}. */
  readonly tokenBudget?: number;
  /** Per-cycle symbol lease; without one, every pack emits full content. */
  readonly lease?: SymbolLease;
}

export interface PackedSpan {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly symbol: string;
  readonly role: 'seed' | 'signature';
}

export interface PackSymbolResult {
  readonly text: string;
  readonly tokens: number;
  readonly spans: readonly PackedSpan[];
  /** Symbols answered with a lease pointer instead of content. */
  readonly leaseHits: number;
  /** Tokens the lease pointers avoided emitting (vs full content). */
  readonly savedTokens: number;
  /** True when the budget shed neighbor signatures or shrank the seed. */
  readonly truncated: boolean;
  /** Set when slicing was impossible and `text` is ranged file text instead. */
  readonly fallback?: string;
}

const numbered = (lines: readonly string[], start: number, end: number): string =>
  lines
    .slice(start - 1, end)
    .map((l, i) => `${String(start + i).padStart(5)} ${l}`)
    .join('\n');

const spanText = (file: PackerFile, start: number, end: number): string =>
  file.lines.slice(start - 1, end).join('\n');

const pointerLine = (symbol: string, path: string, line: number): string =>
  `// ${symbol} unchanged — packed earlier this cycle (${path}:${String(line)})`;

/**
 * Head+tail shrink of numbered rows to a token budget: keep the first and last lines
 * (head gets the extra line on odd counts), elide the middle with a marker naming the
 * gap. Returns the shrunk body, or the rows unchanged when they already fit.
 */
function shrinkRows(
  rows: readonly string[],
  firstLine: number,
  header: string,
  tokenBudget: number,
): string {
  const full = rows.join('\n');
  if (estimateTokens(header + full) <= tokenBudget) return full;
  const render = (kept: number): string => {
    const headCount = Math.ceil(kept / 2);
    const tailCount = kept - headCount;
    const elidedFrom = firstLine + headCount;
    const elidedTo = firstLine + rows.length - tailCount - 1;
    return [
      ...rows.slice(0, headCount),
      `… lines ${String(elidedFrom)}-${String(elidedTo)} elided (budget) …`,
      ...rows.slice(rows.length - tailCount),
    ].join('\n');
  };
  let kept = rows.length - 1;
  while (kept > 0 && estimateTokens(header + render(kept)) > tokenBudget) kept -= 1;
  return render(Math.max(0, kept));
}

/** Ranged file text under the budget (head+tail elision), the packer's safe fallback. */
function fallbackText(
  file: PackerFile,
  reason: string,
  tokenBudget: number,
  range?: { start: number; end: number },
): PackSymbolResult {
  const total = file.lines.length;
  const start = Math.max(1, range?.start ?? 1);
  const end = Math.min(total, range?.end ?? total);
  const header = `${file.path}:${String(start)}-${String(end)}\n[ast-slice fallback: ${reason}; showing file text]\n`;
  const rows = numbered(file.lines, start, end).split('\n');
  const body = shrinkRows(rows, start, header, tokenBudget);
  const truncated = body !== rows.join('\n');
  const text = header + body;
  return {
    text,
    tokens: estimateTokens(text),
    spans: [{ path: file.path, start, end, symbol: '<file>', role: 'seed' }],
    leaseHits: 0,
    savedTokens: 0,
    truncated,
    fallback: reason,
  };
}

interface Neighbor {
  readonly tag: RepoTag;
  readonly file: PackerFile;
  readonly refs: number;
  /** 0 = seed file, 1 = import-reachable, 2 = same-directory sibling. */
  readonly tier: 0 | 1 | 2;
}

/**
 * Pack one symbol: full definition span + 1-hop neighbor signatures, lease-aware and
 * budget-bounded. Never throws; slicing failures return ranged file text with `fallback`.
 */
export async function packSymbolContext(input: PackSymbolInput): Promise<PackSymbolResult> {
  const tokenBudget = input.tokenBudget ?? PACK_DEFAULT_TOKEN_BUDGET;
  const lease = input.lease;
  try {
    const seedFile = await input.host.load(input.path);
    if (!seedFile) {
      return {
        text: '',
        tokens: 0,
        spans: [],
        leaseHits: 0,
        savedTokens: 0,
        truncated: false,
        fallback: 'file not readable',
      };
    }
    if (languageForPath(seedFile.path) === null || seedFile.extraction.error) {
      return fallbackText(
        seedFile,
        languageForPath(seedFile.path) === null ? 'unsupported language' : 'extraction failed',
        tokenBudget,
      );
    }
    const defs = seedFile.extraction.tags.filter((t) => t.kind === 'definition');

    // --- resolve the seed definition ---
    let seed: RepoTag | undefined;
    if (input.seedSpan) {
      const { start, end } = input.seedSpan;
      seed =
        defs.find((d) => d.line === start) ??
        defs
          .filter((d) => d.line <= start && end <= d.endLine)
          .sort((a, b) => a.endLine - a.line - (b.endLine - b.line))[0] ??
        defs
          .filter((d) => d.line <= end && start <= d.endLine)
          .sort((a, b) => a.endLine - a.line - (b.endLine - b.line))[0];
      if (!seed && input.symbol) {
        seed = {
          path: seedFile.path,
          name: input.symbol,
          kind: 'definition',
          line: start,
          endLine: end,
          text: collapseSignature(seedFile.lines, start),
        };
      }
    } else if (input.symbol) {
      const matches = defs.filter((d) => d.name === input.symbol);
      seed = matches[0];
      if (!seed) return fallbackText(seedFile, `symbol ${input.symbol} not found`, tokenBudget);
    } else if (input.line !== undefined) {
      const line = input.line;
      seed = defs
        .filter((d) => d.line <= line && line <= d.endLine)
        .sort((a, b) => a.endLine - a.line - (b.endLine - b.line))[0];
      if (!seed) {
        return fallbackText(seedFile, 'no enclosing definition', tokenBudget, {
          start: Math.max(1, line - 40),
          end: line + 40,
        });
      }
    }
    if (!seed) return fallbackText(seedFile, 'no symbol or line given', tokenBudget);

    const seedStart = Math.max(1, seed.line);
    const seedEnd = Math.min(seedFile.lines.length, Math.max(seedStart, seed.endLine));
    const spans: PackedSpan[] = [
      { path: seedFile.path, start: seedStart, end: seedEnd, symbol: seed.name, role: 'seed' },
    ];
    let leaseHits = 0;
    let savedTokens = 0;

    // --- seed block (full span, or a lease pointer) ---
    const seedHash = hashSpanText(spanText(seedFile, seedStart, seedEnd));
    const seedKey = symbolKey(seedFile.path, seed.name);
    const seedHeader = `${seedFile.path}:${String(seedStart)}-${String(seedEnd)} (${seed.name})`;
    let seedBlock: string;
    let seedIsPointer = false;
    if (lease?.get(seedKey) === seedHash) {
      seedBlock = `${seedHeader}\n${pointerLine(seed.name, seedFile.path, seedStart)}`;
      seedIsPointer = true;
      leaseHits += 1;
      savedTokens += Math.max(
        0,
        estimateTokens(numbered(seedFile.lines, seedStart, seedEnd)) -
          estimateTokens(pointerLine(seed.name, seedFile.path, seedStart)),
      );
    } else {
      seedBlock = `${seedHeader}\n${numbered(seedFile.lines, seedStart, seedEnd)}`;
      lease?.set(seedKey, seedHash);
    }

    // --- 1-hop neighbors: names referenced inside the seed span ---
    const refCounts = new Map<string, number>();
    for (const tag of seedFile.extraction.tags) {
      if (tag.kind !== 'reference') continue;
      if (tag.line < seedStart || tag.line > seedEnd) continue;
      if (tag.name === seed.name) continue;
      refCounts.set(tag.name, (refCounts.get(tag.name) ?? 0) + 1);
    }
    const neighborFiles = refCounts.size ? await input.host.neighborFiles(seedFile) : [];
    const defsByName = new Map<string, Neighbor[]>();
    const addDefs = (file: PackerFile, tier: 0 | 1 | 2): void => {
      for (const tag of file.extraction.tags) {
        if (tag.kind !== 'definition') continue;
        if (!refCounts.has(tag.name)) continue;
        if (tier === 0 && tag.line === seedStart && tag.name === seed.name) continue;
        const bucket = defsByName.get(tag.name);
        const entry: Neighbor = { tag, file, refs: refCounts.get(tag.name) ?? 0, tier };
        if (bucket) bucket.push(entry);
        else defsByName.set(tag.name, [entry]);
      }
    };
    addDefs(seedFile, 0);
    for (const { file, imported } of neighborFiles) addDefs(file, imported ? 1 : 2);

    const neighbors: Neighbor[] = [];
    for (const bucket of defsByName.values()) {
      // A name with a seed-file or import-reachable definition never links to a sibling
      // file's same-name definition: generic method names (`emit`, `now`) match
      // everywhere, and only the reachable ones can be the real 1-hop target.
      const reachable = bucket.filter((n) => n.tier < 2);
      const pool = reachable.length ? reachable : bucket;
      const ordered = [...pool].sort(
        (a, b) => a.tier - b.tier || byCodeUnits(a.tag.path, b.tag.path) || a.tag.line - b.tag.line,
      );
      neighbors.push(...ordered.slice(0, MAX_TARGETS_PER_NAME));
    }
    neighbors.sort(
      (a, b) =>
        b.refs - a.refs ||
        a.tier - b.tier ||
        byCodeUnits(a.tag.path, b.tag.path) ||
        a.tag.line - b.tag.line,
    );
    const kept = neighbors.slice(0, MAX_NEIGHBORS);

    const neighborLines: string[] = [];
    for (const n of kept) {
      const nStart = Math.max(1, n.tag.line);
      const nEnd = Math.min(n.file.lines.length, Math.max(nStart, n.tag.endLine));
      spans.push({
        path: n.tag.path,
        start: nStart,
        end: nEnd,
        symbol: n.tag.name,
        role: 'signature',
      });
      const key = symbolKey(n.tag.path, n.tag.name);
      const hash = hashSpanText(spanText(n.file, nStart, nEnd));
      const signature = n.tag.text || collapseSignature(n.file.lines, nStart);
      if (lease?.get(key) === hash) {
        neighborLines.push(`  ${pointerLine(n.tag.name, n.tag.path, nStart)}`);
        leaseHits += 1;
        savedTokens += Math.max(
          0,
          estimateTokens(signature) -
            estimateTokens(pointerLine(n.tag.name, n.tag.path, nStart)),
        );
      } else {
        neighborLines.push(`  ${n.tag.path}:${String(nStart)}  ${signature}`);
        lease?.set(key, hash);
      }
    }

    // --- budget: shed neighbor signatures first, shrink the seed only as a last resort ---
    let truncated = neighbors.length > kept.length;
    const assemble = (seedText: string, lines: readonly string[]): string =>
      lines.length
        ? `${seedText}\n1-hop signatures (${String(lines.length)}):\n${lines.join('\n')}`
        : seedText;
    let lines = neighborLines;
    while (lines.length && estimateTokens(assemble(seedBlock, lines)) > tokenBudget) {
      lines = lines.slice(0, -1);
      truncated = true;
    }
    if (estimateTokens(seedBlock) > tokenBudget && !seedIsPointer) {
      // Seed alone busts the budget: head+tail with an elision marker.
      truncated = true;
      const rows = numbered(seedFile.lines, seedStart, seedEnd).split('\n');
      seedBlock = `${seedHeader}\n${shrinkRows(rows, seedStart, `${seedHeader}\n`, tokenBudget)}`;
    }

    const text = assemble(seedBlock, lines);
    return {
      text,
      tokens: estimateTokens(text),
      spans,
      leaseHits,
      savedTokens,
      truncated,
    };
  } catch (err) {
    // The packer must never throw into a read path; degrade to whatever text we can load.
    try {
      const file = await input.host.load(input.path);
      if (file) return fallbackText(file, `packer error: ${(err as Error).message}`, tokenBudget);
    } catch {
      // fall through to the empty fallback
    }
    return {
      text: '',
      tokens: 0,
      spans: [],
      leaseHits: 0,
      savedTokens: 0,
      truncated: false,
      fallback: `packer error: ${(err as Error).message}`,
    };
  }
}
