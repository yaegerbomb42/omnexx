import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { readTextOr } from '../core/atomic.js';
import { isSecretPath } from '../security/paths.js';
import { openError } from './did-you-mean.js';
import { SKIP_DIRS } from './search.js';
import { fail, ok, type Tool, type ToolContext, type ToolOutput } from './types.js';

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

/** Finds the line where balanced curly braces close after a declaration. */
export function findBraceEndLine(lines: readonly string[], startLine: number): number {
  let depth = 0;
  let seenBrace = false;
  for (let i = startLine - 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    for (const ch of line) {
      if (ch === '{') {
        depth++;
        seenBrace = true;
      } else if (ch === '}') {
        depth--;
        if (seenBrace && depth <= 0) return i + 1;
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

export function renderOutline(symbols: readonly Symbol[], totalLines: number): string {
  if (!symbols.length) return `(no symbols found; ${totalLines} lines)`;
  return [`${totalLines} lines`, ...symbols.map(symbolLine)].join('\n');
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
}

function sectionHead(s: OutlineSection): string {
  return `== ${s.path} ==`;
}

function renderSectionFull(s: OutlineSection): string {
  if (s.error !== undefined) return `${sectionHead(s)}\n${s.error}`;
  return `${sectionHead(s)}\n${renderOutline(s.symbols, s.totalLines)}`;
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

/** Files one outline call may take through `paths`. */
export const MAX_OUTLINE_FILES = 20;
/** Files a directory outline returns. The rest are a one-line remainder, not a dump. */
export const MAX_DIR_FILES = 80;
/** Top symbols per file in a directory outline. Matches the codebase map's own cap. */
export const MAX_DIR_SYMBOLS = 8;
const MAX_FILE_BYTES = 1_000_000;
const WALK_MAX_DEPTH = 8;

const SOURCE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|scala|sh)$/i;

const schema = z.strictObject({
  path: z
    .string()
    .optional()
    .describe('File or directory (directory = codebase-map slice)'),
  paths: z
    .array(z.string())
    .min(1)
    .max(MAX_OUTLINE_FILES)
    .optional()
    .describe(`Several files (max ${MAX_OUTLINE_FILES})`),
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
  const purpose = e.purpose ? ` — ${e.purpose}` : '';
  return `${e.path} (${e.lines})${purpose}${sym}`;
}

function renderDirSlice(dir: string, entries: readonly SliceEntry[], truncated: boolean): string {
  const label = dir || '.';
  if (!entries.length) return `(no files under ${label})`;
  const head = truncated
    ? `${label} (${entries.length} files shown; outline a subdirectory for the rest)`
    : `${label} (${entries.length} files)`;
  return [head, ...entries.map(formatEntry)].join('\n');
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
  const symbols = SOURCE.test(rel)
    ? extractSymbols(text)
        .slice(0, MAX_DIR_SYMBOLS)
        .map((s) => `${s.kind} ${s.name}`)
    : [];
  return { path: rel, lines: text.split('\n').length, symbols };
}

/**
 * One directory only, when no codebase map is stored (chat, or a run before the map exists).
 * Stops after `MAX_DIR_FILES` files so a huge tree cannot fill the tool result.
 */
async function diskSlice(
  root: string,
  absDir: string,
): Promise<{ entries: SliceEntry[]; truncated: boolean }> {
  const found: string[] = [];
  let truncated = false;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= MAX_DIR_FILES) {
      truncated = true;
      return;
    }
    if (depth > WALK_MAX_DEPTH) {
      truncated = true;
      return;
    }
    const listed = await readdir(dir, { withFileTypes: true }).catch(() => []);
    listed.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of listed) {
      if (found.length >= MAX_DIR_FILES) {
        truncated = true;
        return;
      }
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const abs = join(dir, e.name);
      const rel = relative(root, abs).split(sep).join('/');
      if (rel.startsWith('..') || isSecretPath(rel)) continue;
      if (e.isDirectory()) await visit(abs, depth + 1);
      else if (e.isFile()) found.push(abs);
    }
  };
  await visit(absDir, 1);
  const entries: SliceEntry[] = [];
  for (const abs of found) {
    const rel = relative(root, abs).split(sep).join('/');
    const entry = await entryFromFile(abs, rel);
    if (entry) entries.push(entry);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated };
}

async function outlineDirectory(
  dirRel: string,
  abs: string,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const stored = await storedEntries(ctx);
  if (stored) {
    const entries = stored
      .filter((e) => underDir(e.path, dirRel))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const shown = entries.slice(0, MAX_DIR_FILES);
    return ok(renderDirSlice(dirRel, shown, entries.length > shown.length));
  }
  const disk = await diskSlice(ctx.jail.root, abs);
  return ok(renderDirSlice(dirRel, disk.entries, disk.truncated));
}

async function outlineData(path: string, ctx: ToolContext): Promise<OutlineSection> {
  try {
    const text = await readFile(ctx.jail.resolve(path, 'read'), 'utf8');
    return { path, totalLines: text.split('\n').length, symbols: extractSymbols(text) };
  } catch (err) {
    const error = await openError(ctx, path, err, '', 'outline');
    return { path, totalLines: 0, symbols: [], error };
  }
}

async function outlineOne(path: string, ctx: ToolContext): Promise<ToolOutput> {
  const s = await outlineData(path, ctx);
  return s.error !== undefined ? fail(s.error) : ok(renderOutline(s.symbols, s.totalLines));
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
  description:
    "File symbols with line numbers, or a directory's codebase-map slice. Use before large reads.",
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
