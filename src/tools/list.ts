import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { OmnexxError } from '../errors.js';
import { isSecretPath } from '../security/paths.js';
import { SKIP_DIRS } from './search.js';
import { fail, ok, type Tool } from './types.js';

export const MAX_ENTRIES = 400;

/** Rendered-listing budget: orientation text past this is elided with counts. */
export const LIST_BUDGET_CHARS = 3000;
const MAX_FILES_PER_DIR = 40;
const MAX_VISITED = 20_000;
const MAX_COLLAPSED_VISITED = 10_000;
const MAX_LINE_COUNT_BYTES = 512 * 1024;

const schema = z.strictObject({
  path: z
    .string()
    .optional()
    .describe('Directory to list, relative to the repo root (default: the root)'),
  depth: z.number().int().min(1).max(8).optional().describe('How many levels down (default 3)'),
  full: z
    .boolean()
    .optional()
    .describe('Legacy flat full-path listing without annotations or budget packing'),
});

interface FileNode {
  name: string;
  abs: string;
}

interface DirNode {
  name: string;
  rel: string;
  files: FileNode[];
  dirs: DirNode[];
  /** Recursive file count over the walked subtree. */
  fileCount: number;
  /** Recursive code-file count, for budget prioritization. */
  codeCount: number;
  /** Direct child count when the dir sits at the depth limit (not descended). */
  boundaryEntries: number | null;
  /** True when the visited-entry cap stopped the descent into this dir. */
  capped: boolean;
}

interface CollapsedDir {
  rel: string;
  files: number;
  bytes: number;
  capped: boolean;
}

const CODE_EXT =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|bash|zsh|lua|pl|scala|hs|ml|ex|erl|clj|vue|svelte)$/i;

const compareNames = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)}B`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

/** Count files (and bytes) under a collapsed dir with a bounded walk. Secrets never counted. */
async function countCollapsed(abs: string, base: string): Promise<CollapsedDir> {
  let files = 0;
  let bytes = 0;
  let visited = 0;
  let capped = false;
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (visited >= MAX_COLLAPSED_VISITED) {
        capped = true;
        return;
      }
      visited++;
      const child = join(dir, e.name);
      if (isSecretPath(relative(base, child))) continue;
      if (e.isDirectory()) {
        await walk(child);
      } else {
        files++;
        try {
          bytes += (await stat(child)).size;
        } catch {
          // Broken symlink etc.: counted as a file, size unknown.
        }
      }
    }
  };
  await walk(abs);
  return { rel: relative(base, abs), files, bytes, capped };
}

async function buildTree(
  root: string,
  base: string,
  depth: number,
): Promise<{ tree: DirNode; collapsed: CollapsedDir[]; visited: number }> {
  const collapsed: CollapsedDir[] = [];
  let visited = 0;
  const build = async (abs: string, rel: string, level: number): Promise<DirNode> => {
    const node: DirNode = {
      name: rel === '' ? '' : rel.slice(rel.lastIndexOf('/') + 1),
      rel,
      files: [],
      dirs: [],
      fileCount: 0,
      codeCount: 0,
      boundaryEntries: null,
      capped: false,
    };
    let entries;
    try {
      entries = (await readdir(abs, { withFileTypes: true })).sort((a, b) =>
        compareNames(a.name, b.name),
      );
    } catch {
      return node;
    }
    if (level > depth) {
      node.boundaryEntries = entries.filter(
        (e) => !isSecretPath(relative(base, join(abs, e.name))),
      ).length;
      return node;
    }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const childAbs = join(abs, e.name);
      const childRel = relative(base, childAbs);
      if (isSecretPath(childRel)) continue;
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) {
        collapsed.push(await countCollapsed(childAbs, base));
        continue;
      }
      if (visited >= MAX_VISITED) {
        node.capped = true;
        continue;
      }
      visited++;
      if (e.isDirectory()) {
        const child = await build(childAbs, childRel, level + 1);
        node.dirs.push(child);
        node.fileCount += child.fileCount;
        node.codeCount += child.codeCount;
      } else {
        node.files.push({ name: e.name, abs: childAbs });
        node.fileCount++;
        if (CODE_EXT.test(e.name)) node.codeCount++;
      }
    }
    return node;
  };
  const tree = await build(root, relative(base, root), 1);
  collapsed.sort((a, b) => compareNames(a.rel, b.rel));
  return { tree, collapsed, visited };
}

/**
 * ` 1204L` for text files under the cap (line count is the size signal that matters
 * for code), ` 41K` for binary or oversize files, '' when stat fails.
 */
async function annotate(file: FileNode): Promise<string> {
  let size: number;
  try {
    size = (await stat(file.abs)).size;
  } catch {
    return '';
  }
  const sizeText = ` ${formatSize(size)}`;
  if (size > MAX_LINE_COUNT_BYTES) return sizeText;
  try {
    const buf = await readFile(file.abs);
    if (buf.subarray(0, 8192).includes(0)) return sizeText;
    let lines = 0;
    for (const byte of buf) if (byte === 10) lines++;
    if (buf.length > 0 && buf[buf.length - 1] !== 10) lines++;
    return ` ${String(lines)}L`;
  } catch {
    return sizeText;
  }
}

async function renderPacked(
  tree: DirNode,
  collapsed: CollapsedDir[],
  depth: number,
): Promise<string> {
  const lines: string[] = [];
  let used = 0;
  let elidedDirs = 0;
  let elidedDirFiles = 0;

  const dirCount = (node: DirNode): number =>
    node.dirs.reduce((sum, d) => sum + 1 + dirCount(d), 0);
  const totalDirs = dirCount(tree);
  const summary = `${String(tree.fileCount)} files in ${String(totalDirs)} dirs (depth ${String(depth)})`;
  lines.push(summary);
  used += summary.length + 1;

  const push = (line: string): boolean => {
    if (used + line.length + 1 > LIST_BUDGET_CHARS) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };

  const renderFiles = async (node: DirNode, indent: string): Promise<void> => {
    const shown = node.files.slice(0, MAX_FILES_PER_DIR);
    for (let i = 0; i < shown.length; i++) {
      const file = shown[i] as FileNode;
      const line = `${indent}${file.name}${await annotate(file)}`;
      if (!push(line)) {
        const remaining = node.files.length - i;
        lines.push(`${indent}… +${String(remaining)} more files in ${node.rel || '.'}`);
        return;
      }
    }
    const extra = node.files.length - shown.length;
    if (extra > 0 && !push(`${indent}… +${String(extra)} more files in ${node.rel || '.'}`)) {
      elidedDirFiles += extra;
    }
  };

  const renderDir = async (node: DirNode, indent: string): Promise<void> => {
    const header =
      node.boundaryEntries !== null
        ? `${indent}${node.name}/ (${String(node.boundaryEntries)} entries, depth limit)`
        : `${indent}${node.name}/ (${String(node.fileCount)} files${node.capped ? '+' : ''})`;
    if (!push(header)) {
      elidedDirs++;
      elidedDirFiles += node.fileCount;
      return;
    }
    if (node.boundaryEntries !== null) return;
    await renderFiles(node, `${indent}  `);
    const ordered = [...node.dirs].sort(
      (a, b) => b.codeCount - a.codeCount || compareNames(a.name, b.name),
    );
    for (const child of ordered) await renderDir(child, `${indent}  `);
  };

  await renderFiles(tree, '');
  const orderedTop = [...tree.dirs].sort(
    (a, b) => b.codeCount - a.codeCount || compareNames(a.name, b.name),
  );
  for (const child of orderedTop) await renderDir(child, '');

  for (const c of collapsed) {
    const line = `${c.rel}/ (${String(c.files)}${c.capped ? '+' : ''} files, ${formatSize(c.bytes)}) collapsed`;
    if (!push(line)) {
      elidedDirs++;
      elidedDirFiles += c.files;
    }
  }
  if (elidedDirs > 0 || elidedDirFiles > 0) {
    lines.push(
      `… +${String(elidedDirs)} dirs (${String(elidedDirFiles)} files) not shown; list a subfolder`,
    );
  }
  return lines.join('\n');
}

/** Legacy flat listing: full paths, dependency and build folders left out. */
async function listFlat(root: string, base: string, depth: number): Promise<string> {
  const out: string[] = [];
  let more = 0;
  const walk = async (dir: string, level: number): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    for (const e of entries) {
      if (e.name === '.git' || (e.isDirectory() && SKIP_DIRS.has(e.name))) continue;
      const rel = relative(base, join(dir, e.name));
      if (isSecretPath(rel)) continue;
      if (out.length >= MAX_ENTRIES) {
        more++;
        continue;
      }
      out.push(e.isDirectory() ? `${rel}/` : rel);
      if (e.isDirectory() && level < depth) await walk(join(dir, e.name), level + 1);
    }
  };
  await walk(root, 1);
  if (!out.length) return '(empty)';
  return more ? `${out.join('\n')}\n… ${String(more)} more; list a subfolder` : out.join('\n');
}

/**
 * Packed directory listing: grouped by folder (no repeated path prefixes), each file
 * annotated with size and line count, dependency/build subtrees collapsed to counted
 * lines, and a char budget spent on code-heaviest folders first with counted elision.
 * `full` returns the legacy flat full-path listing.
 */
export async function listTree(
  root: string,
  base: string,
  depth: number,
  opts?: { full?: boolean },
): Promise<string> {
  if (opts?.full) return listFlat(root, base, depth);
  const { tree, collapsed } = await buildTree(root, base, depth);
  if (tree.fileCount === 0 && tree.dirs.length === 0 && collapsed.length === 0) return '(empty)';
  return renderPacked(tree, collapsed, depth);
}

export const listTool: Tool<typeof schema> = {
  name: 'list',
  description:
    'List files and folders grouped by folder with size and line counts (dependency and build folders collapse to counted lines). Prefer outline: a directory path returns the codebase-map slice (files and each file\'s top symbols).',
  schema,
  readOnly: true,
  concurrent: true,
  async run(input, ctx) {
    let dir: string;
    try {
      dir = ctx.jail.resolve(input.path ?? '.', 'read');
    } catch (err) {
      return fail(err instanceof OmnexxError ? err.message : String(err));
    }
    try {
      return ok(
        await listTree(dir, ctx.jail.resolve('.', 'read'), input.depth ?? 3, {
          full: input.full ?? false,
        }),
      );
    } catch (err) {
      return fail(`cannot list ${input.path ?? '.'}: ${(err as Error).message}`);
    }
  },
};
