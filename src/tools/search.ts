import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { execa } from 'execa';
import { z } from 'zod';
import { OmnexxError } from '../errors.js';
import { globToRegExp } from '../security/glob.js';
import { isSecretPath } from '../security/paths.js';
import { collapseSignature } from '../core/repomap/signature.js';
import { formatHits, LIST_MAX, matchCounts } from './search-format.js';
import { packSearchResults, type PackedSymbol } from './search-pack.js';
import { extractSymbols } from './outline.js';
import { fail, ok, type Tool } from './types.js';
import { trackerFor, withHint } from '../guard/stagnation.js';

export const MAX_HITS = 100;
export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  'target',
  '__pycache__',
  '.venv',
]);

const schema = z.strictObject({
  pattern: z
    .string()
    .describe('Regular expression (ripgrep syntax); empty lists the files instead'),
  glob: z.string().optional().describe('File glob, e.g. "src/**/*.ts"'),
  path: z.string().optional().describe('Directory to search'),
  full: z.boolean().optional().describe('Legacy listing instead of symbol packing'),
});

/**
 * Folders that are never what a search is looking for: dependencies, builds and caches anywhere,
 * plus, when the agent works in a home folder, the system and app folders in it.
 */
const NOISE_DIRS = [...SKIP_DIRS, '.cache', '.turbo', '.parcel-cache', 'vendor'];
const HOME_NOISE = [
  'Library',
  '.Trash',
  'Applications',
  'Pictures',
  'Movies',
  'Music',
  '.npm',
  '.npm-cache',
  '.cargo',
  '.rustup',
  '.gradle',
  '.m2',
  '.config',
  '.local',
  '.vscode',
  '.cursor',
  '.docker',
  '.ollama',
];
/** Matches kept per file, so one huge file can't fill the result. */
const PER_FILE = 20;

function excludes(atHome: boolean): string[] {
  const dirs = atHome ? [...NOISE_DIRS, ...HOME_NOISE] : NOISE_DIRS;
  return dirs.flatMap((d) => ['--glob', `!**/${d}/**`]);
}

async function viaRg(
  pattern: string,
  dir: string,
  glob: string | undefined,
  target = '.',
  atHome = false,
): Promise<string[] | undefined> {
  const args = [
    '-n',
    '--with-filename',
    '--null',
    '--no-heading',
    '--color=never',
    '-C',
    '2',
    '--max-columns=300',
    '--glob',
    '!.git',
    '--glob',
    '!.env*',
    '--glob',
    '!*.pem',
    '--glob',
    '!*.key',
    '--glob',
    '!id_*',
    '--glob',
    '!credentials*',
    '--glob',
    '!*.p12',
    '--glob',
    '!*.pfx',
    '--max-count',
    String(PER_FILE),
    '--max-filesize',
    '2M',
    ...excludes(atHome),
  ];
  if (glob) args.push('--glob', glob);
  // Files it can't read (permission denied, a socket) are skipped, not fatal.
  args.push('--no-messages', '-e', pattern, target);
  const r = await execa('rg', args, { cwd: dir, reject: false, stdin: 'ignore', timeout: 60_000 });
  // Exit 2 with output: some files were unreadable, the rest searched fine.
  if (r.exitCode === 2 && r.stdout.trim()) return r.stdout.split('\n').filter(Boolean);
  if (r.failed && r.exitCode !== 1 && !(r.exitCode === 2 && !r.stderr.trim())) {
    if ((r as { code?: string }).code === 'ENOENT') return undefined;
    // execa leaves stderr undefined when the spawn itself fails (e.g. cwd is a file).
    const first = (r.stderr as string | undefined)?.split('\n')[0];
    if (first) throw new Error(first);
    throw new Error(r.message);
  }
  return r.stdout.split('\n').filter(Boolean);
}

/** Fallback when rg isn't installed: a bounded recursive scan. */
async function viaJs(
  pattern: string,
  dir: string,
  glob: string | undefined,
  target = '.',
): Promise<string[]> {
  const re = new RegExp(pattern);
  const globRe = glob ? globToRegExp(glob) : undefined;
  const out: string[] = [];
  if (target !== '.') {
    const lines = (await readFile(join(dir, target), 'utf8')).split('\n');
    lines.forEach((l, i) => {
      if (re.test(l)) out.push(`${target}\0${i + 1}:${l.slice(0, 300)}`);
    });
    return out;
  }
  const walk = async (d: string): Promise<void> => {
    // Folders and files it can't read are skipped, like rg does.
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (out.length >= MAX_HITS * 5) return;
      const abs = join(d, entry.name);
      const rel = relative(dir, abs);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(abs);
        continue;
      }
      if (!entry.isFile() || isSecretPath(rel) || (globRe && !globRe.test(rel))) continue;
      const size = await stat(abs).then(
        (st) => st.size,
        () => Infinity,
      );
      if (size > 2_000_000) continue;
      const text = await readFile(abs, 'utf8').catch(() => undefined);
      if (text === undefined) continue;
      const lines = text.split('\n');
      lines.forEach((l, i) => {
        if (re.test(l)) out.push(`${rel}\0${i + 1}:${l.slice(0, 300)}`);
      });
    }
  };
  await walk(dir);
  return out;
}

/** Files larger than this are never symbol-extracted for packing. */
const MAX_SYMBOL_BYTES = 1_000_000;
/** Process-lifetime symbol cache cap; validated by mtime+size, FIFO eviction. */
const SYMBOL_CACHE_MAX = 200;
const symbolCache = new Map<string, { mtimeMs: number; size: number; symbols: PackedSymbol[] }>();

/**
 * Enclosing-symbol source for the packer: heuristic extraction (outline rules, ~5µs/line)
 * with signatures pre-collapsed, cached per file. The packer bounds how many files it asks
 * about, so a wide search never parses the whole tree.
 */
async function symbolsForFile(abs: string): Promise<PackedSymbol[] | undefined> {
  const st = await stat(abs).catch(() => undefined);
  if (!st?.isFile() || st.size > MAX_SYMBOL_BYTES) return undefined;
  const hit = symbolCache.get(abs);
  if (hit?.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.symbols;
  const text = await readFile(abs, 'utf8').catch(() => undefined);
  if (text === undefined || text.includes('\0')) return undefined;
  const lines = text.split('\n');
  const symbols = extractSymbols(text).map((s) => ({
    name: s.name,
    kind: s.kind,
    line: s.line,
    ...(s.endLine !== undefined ? { endLine: s.endLine } : {}),
    signature: collapseSignature(lines, s.line, 120),
  }));
  if (symbolCache.size >= SYMBOL_CACHE_MAX) {
    const oldest = symbolCache.keys().next().value;
    if (oldest !== undefined) symbolCache.delete(oldest);
  }
  symbolCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, symbols });
  return symbols;
}

export const searchTool: Tool<typeof schema> = {
  name: 'search',
  description: `Regex search (ripgrep) over file contents, grouped by enclosing symbol. Scope with path/glob; full:true for legacy listing.`,
  schema,
  readOnly: true,
  concurrent: true,
  normalize: (input) => {
    if (typeof input !== 'object' || input === null) return input;
    const raw = input as Record<string, unknown>;
    const rest = { ...raw };
    delete rest.query;
    delete rest.regex;
    delete rest.dir;
    delete rest.directory;
    return {
      ...rest,
      pattern: raw.pattern ?? raw.query ?? raw.regex,
      path: raw.path ?? raw.dir ?? raw.directory,
    };
  },
  async run(input, ctx) {
    let dir: string;
    try {
      dir = ctx.jail.resolve(input.path ?? '.', 'read');
    } catch (err) {
      return fail(err instanceof OmnexxError ? err.message : String(err));
    }
    // Models send an empty pattern (or ".") when they mean "show me the files".
    if (!input.pattern.trim()) {
      const { listTree } = await import('./list.js');
      return ok(await listTree(dir, ctx.jail.resolve('.', 'read'), 3));
    }
    // Models often send code like `test(` meaning the literal text: search for it as written.
    let pattern = input.pattern;
    if (pattern.length > 500) {
      return fail('pattern is too long to search safely (max 500 characters)');
    }
    let literalNote = '';
    try {
      new RegExp(pattern);
    } catch {
      pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      literalNote = `(not a valid regex, so searched for the literal text "${input.pattern}")\n`;
    }
    try {
      // A file as `path` (models do this often): search just that file, from its directory.
      let target = '.';
      if ((await stat(dir).catch(() => undefined))?.isFile()) {
        target = basename(dir);
        dir = dirname(dir);
      }
      const atHome = resolve(ctx.jail.root) === resolve(homedir());
      const lines =
        (await viaRg(pattern, dir, input.glob, target, atHome)) ??
        (await viaJs(pattern, dir, input.glob, target));
      const counts = matchCounts(lines);
      if (!counts.size) {
        const hint = trackerFor(ctx).observe({
          name: 'search',
          input,
          result: 'no matches',
          outcome: 'empty',
        });
        return ok(withHint(`${literalNote}no matches`, hint));
      }
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      const capped = [...counts].filter(([, n]) => n >= PER_FILE).map(([f]) => f);
      const perFile =
        capped.length && total <= LIST_MAX
          ? `\n(${capped.slice(0, 5).join(', ')} ${capped.length === 1 ? 'has' : 'have'} more than ${String(PER_FILE)} matches; search one with path set to it to see them all)`
          : '';
      const formatted = input.full
        ? formatHits(lines)
        : await packSearchResults(lines, {
            pattern,
            symbolsFor: (file) => {
              const abs = resolve(join(dir, file));
              // rg ran under `dir`, so results cannot escape it; refuse anything that would.
              return abs.startsWith(resolve(dir))
                ? symbolsForFile(abs)
                : Promise.resolve(undefined);
            },
          });
      const body = literalNote + ctx.redactor.text(formatted) + perFile;
      const hint = trackerFor(ctx).observe({ name: 'search', input, result: body, outcome: 'ok' });
      return ok(withHint(body, hint));
    } catch (err) {
      const message = `search failed: ${(err as Error).message}`;
      const hint = trackerFor(ctx).observe({
        name: 'search',
        input,
        result: message,
        outcome: 'error',
      });
      return fail(withHint(message, hint));
    }
  },
};

export const _internal = { viaJs };
