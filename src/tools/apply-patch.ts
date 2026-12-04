import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { lineTag, rangeHash } from './anchors.js';
import { openError } from './did-you-mean.js';
import { recordEdit } from './edit.js';
import { closestRegion } from './edit-recovery.js';
import { runPreflight } from '../verify/preflight.js';
import {
  DIAG_TIMEOUT_MS,
  newDiags,
  onHost,
  preWriteSyntaxCheck,
  renderDiags,
} from './post-edit.js';
import { canCheck, checkTsBatch, TS_EXTENSIONS, type BatchFile } from './ts-check.js';
import { fail, ok, resolvePath, type Tool, type ToolContext } from './types.js';

/** Patch-size caps: a patch bigger than this is a rewrite, not a patch — split it. */
export const MAX_PATCH_LINES = 4_000;
export const MAX_PATCH_FILES = 20;
export const MAX_HUNKS_PER_FILE = 100;
export const MAX_CHANGED_LINES = 4_000;
/** How far (in lines) a hunk may drift from its stated position and still apply. */
export const MAX_DRIFT = 250;
/** Result and rejection payloads stay under this many chars. */
const MAX_RESULT_CHARS = 2_400;
/** Module-resolution diagnostics never block: the module may land in a later edit. */
const MODULE_RESOLUTION_CODES: ReadonlySet<string> = new Set(['TS2307', 'TS7016', 'TS2792']);

export interface PatchHunkLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
  /** A `\ No newline at end of file` marker followed this line. */
  noNewlineAfter: boolean;
}

export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchHunkLine[];
  /** 1-based line of the `@@` header inside the patch text. */
  patchLine: number;
}

export interface FilePatch {
  /** Source path, or null for `/dev/null` (create). */
  oldPath: string | null;
  /** Destination path, or null for `/dev/null` (delete). */
  newPath: string | null;
  /** A copy keeps the source file; a rename (oldPath !== newPath) removes it. */
  copy: boolean;
  hunks: PatchHunk[];
  /** 1-based line where this file patch starts inside the patch text. */
  patchLine: number;
}

export type ParseResult = { ok: true; files: FilePatch[] } | { ok: false; error: string };

const malformed = (line: number, msg: string): ParseResult => ({
  ok: false,
  error: `malformed patch at line ${line}: ${msg}`,
});

/** C-style quoted path as git emits for paths with special characters. */
function unquoteC(s: string): string {
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i] ?? '';
    if (c === '"') break;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = s[i + 1] ?? '';
    if (n >= '0' && n <= '7') {
      let oct = '';
      let j = i + 1;
      while (j < s.length && oct.length < 3) {
        const digit = s[j] ?? '';
        if (digit < '0' || digit > '7') break;
        oct += digit;
        j++;
      }
      out += String.fromCharCode(parseInt(oct, 8));
      i = j - 1;
      continue;
    }
    const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"' };
    out += escapes[n] ?? n;
    i++;
  }
  return out;
}

/** The path in a `--- `/`+++ ` header remainder; null for `/dev/null`. */
function parseHeaderPath(raw: string): string | null {
  let s = raw;
  const tab = s.indexOf('\t');
  if (tab >= 0) s = s.slice(0, tab);
  s = s.trim();
  if (s.startsWith('"')) s = unquoteC(s);
  if (s === '/dev/null') return null;
  return s.startsWith('./') ? s.slice(2) : s;
}

/** A path from a `rename from`-style extended header (no a/ b/ prefix, maybe quoted). */
function parseExtendedPath(raw: string): string {
  const s = raw.trim();
  return s.startsWith('"') ? unquoteC(s) : s;
}

/** Best-effort split of `diff --git a/X b/Y`; the ---/+++ and rename headers win when present. */
function parseGitPaths(rest: string): { oldPath: string; newPath: string } {
  const s = rest.trim();
  if (s.startsWith('"')) {
    const first = unquoteC(s);
    const afterFirst = s.indexOf('"', 1);
    const second = afterFirst >= 0 ? parseExtendedPath(s.slice(afterFirst + 1)) : first;
    return { oldPath: first, newPath: second };
  }
  let at = s.indexOf(' b/');
  while (at >= 0) {
    const left = s.slice(0, at);
    const right = s.slice(at + 1);
    if (left.slice(2) === right.slice(2)) return { oldPath: left, newPath: right };
    at = s.indexOf(' b/', at + 1);
  }
  const first = s.indexOf(' b/');
  if (first < 0) return { oldPath: s, newPath: s };
  return { oldPath: s.slice(0, first), newPath: s.slice(first + 1) };
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse a git-style unified diff into file patches. Every rejection names the offending
 * 1-based line of the patch text so the model can fix the diff, not guess.
 */
export function parsePatch(patch: string): ParseResult {
  const lines = patch.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.length > MAX_PATCH_LINES)
    return {
      ok: false,
      error: `patch has ${lines.length} lines; at most ${MAX_PATCH_LINES} per call — split it`,
    };
  const files: FilePatch[] = [];
  let changedLines = 0;
  let i = 0;

  const peek = (): string | undefined => lines[i];

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '' || line === '---') {
      i++;
      continue;
    }
    const startLine = i + 1;
    let gitOld: string | undefined;
    let gitNew: string | undefined;
    let gitHeader = false;
    let renameFrom: string | undefined;
    let renameTo: string | undefined;
    let copyFrom: string | undefined;
    let copyTo: string | undefined;
    let modeOnly = false;

    if (line.startsWith('diff --git ')) {
      gitHeader = true;
      const parsed = parseGitPaths(line.slice('diff --git '.length));
      gitOld = parsed.oldPath;
      gitNew = parsed.newPath;
      i++;
      // Extended headers, until the ---/+++ pair, the next file patch, or EOF.
      for (;;) {
        const ext = peek();
        if (
          ext === undefined ||
          ext.trim() === '' ||
          ext.startsWith('diff --git ') ||
          ext.startsWith('--- ')
        ) {
          break;
        }
        if (ext.startsWith('@@'))
          return malformed(i + 1, 'hunk header before ---/+++ file headers');
        if (ext.startsWith('Binary files ') || ext.startsWith('GIT binary patch'))
          return {
            ok: false,
            error: `binary patch for ${gitNew} is not supported (patch line ${i + 1})`,
          };
        if (ext.startsWith('rename from ')) renameFrom = parseExtendedPath(ext.slice(12));
        else if (ext.startsWith('rename to ')) renameTo = parseExtendedPath(ext.slice(10));
        else if (ext.startsWith('copy from ')) copyFrom = parseExtendedPath(ext.slice(10));
        else if (ext.startsWith('copy to ')) copyTo = parseExtendedPath(ext.slice(8));
        else if (
          ext.startsWith('index ') ||
          ext.startsWith('similarity index ') ||
          ext.startsWith('dissimilarity index ')
        ) {
          // no path information we need
        } else if (
          ext.startsWith('old mode ') ||
          ext.startsWith('new mode ') ||
          ext.startsWith('new file mode ') ||
          ext.startsWith('deleted file mode ')
        ) {
          modeOnly = true;
        } else return malformed(i + 1, `unrecognized diff header "${ext.slice(0, 60)}"`);
        i++;
      }
    } else if (!line.startsWith('--- ')) {
      return malformed(
        startLine,
        `expected a diff header ("diff --git" or "--- "), got "${line.slice(0, 60)}"`,
      );
    }

    let headerOld: string | null | undefined;
    let headerNew: string | null | undefined;
    if ((peek() ?? '').startsWith('--- ')) {
      headerOld = parseHeaderPath((lines[i] ?? '').slice(4));
      i++;
      if (!(peek() ?? '').startsWith('+++ '))
        return malformed(i + 1, 'expected a "+++ " header after the "--- " header');
      headerNew = parseHeaderPath((lines[i] ?? '').slice(4));
      i++;
    }

    const stripBoth =
      gitHeader ||
      (headerOld?.startsWith('a/') === true && headerNew?.startsWith('b/') === true) ||
      (headerOld === null && headerNew?.startsWith('b/') === true) ||
      (headerNew === null && headerOld?.startsWith('a/') === true);
    const strip = (p: string | null | undefined, prefix: string): string | null | undefined =>
      p !== undefined && p !== null && stripBoth && p.startsWith(prefix) ? p.slice(2) : p;

    const oldPath =
      renameFrom ??
      copyFrom ??
      (headerOld !== undefined ? strip(headerOld, 'a/') : strip(gitOld, 'a/'));
    const newPath =
      renameTo ??
      copyTo ??
      (headerNew !== undefined ? strip(headerNew, 'b/') : strip(gitNew, 'b/'));
    if (oldPath === undefined || newPath === undefined)
      return malformed(startLine, 'file patch has no paths');
    if (oldPath === null && newPath === null)
      return malformed(startLine, 'both --- and +++ are /dev/null');

    const hunks: PatchHunk[] = [];
    while ((peek() ?? '').startsWith('@@')) {
      const hunkLine = i + 1;
      const header = lines[i] ?? '';
      if (header.startsWith('@@@'))
        return malformed(hunkLine, 'combined (merge) diffs are not supported');
      const m = HUNK_HEADER.exec(header);
      if (!m) return malformed(hunkLine, `bad hunk header "${header.slice(0, 60)}"`);
      const hunk: PatchHunk = {
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
        patchLine: hunkLine,
      };
      if (hunk.oldCount === 0 && hunk.newCount === 0)
        return malformed(hunkLine, 'hunk changes nothing (both counts are 0)');
      i++;
      let oldSeen = 0;
      let newSeen = 0;
      while (oldSeen < hunk.oldCount || newSeen < hunk.newCount) {
        const body = peek();
        if (body === undefined)
          return malformed(
            hunkLine,
            `hunk is truncated: header promises ${hunk.oldCount} old / ${hunk.newCount} new lines, body ended early`,
          );
        if (body.startsWith('\\')) {
          const prev = hunk.lines[hunk.lines.length - 1];
          if (!prev) return malformed(i + 1, '"\\ No newline" marker with no preceding hunk line');
          prev.noNewlineAfter = true;
          i++;
          continue;
        }
        if (body.startsWith(' ')) {
          hunk.lines.push({ kind: 'context', text: body.slice(1), noNewlineAfter: false });
          oldSeen++;
          newSeen++;
        } else if (body.startsWith('+')) {
          hunk.lines.push({ kind: 'add', text: body.slice(1), noNewlineAfter: false });
          newSeen++;
          changedLines++;
        } else if (body.startsWith('-')) {
          hunk.lines.push({ kind: 'remove', text: body.slice(1), noNewlineAfter: false });
          oldSeen++;
          changedLines++;
        } else if (body === '') {
          // A bare empty line is a context line whose leading space was stripped.
          hunk.lines.push({ kind: 'context', text: '', noNewlineAfter: false });
          oldSeen++;
          newSeen++;
        } else {
          return malformed(
            i + 1,
            `hunk line must start with " ", "+", "-" or "\\", got "${body.slice(0, 60)}"`,
          );
        }
        i++;
      }
      // A trailing "\ No newline" marker follows the last counted line.
      if ((peek() ?? '').startsWith('\\')) {
        const prev = hunk.lines[hunk.lines.length - 1];
        if (prev) prev.noNewlineAfter = true;
        i++;
      }
      hunks.push(hunk);
      if (hunks.length > MAX_HUNKS_PER_FILE)
        return {
          ok: false,
          error: `patch for ${newPath ?? oldPath} has more than ${MAX_HUNKS_PER_FILE} hunks — split it`,
        };
    }

    if (!hunks.length) {
      const isRename = renameFrom !== undefined || copyFrom !== undefined;
      if (!isRename) {
        if (modeOnly)
          return {
            ok: false,
            error: `mode-only change for ${newPath ?? oldPath} is not supported (patch line ${startLine})`,
          };
        return malformed(startLine, 'file patch has no hunks');
      }
    }
    files.push({ oldPath, newPath, copy: copyFrom !== undefined, hunks, patchLine: startLine });
    if (files.length > MAX_PATCH_FILES)
      return {
        ok: false,
        error: `patch touches more than ${MAX_PATCH_FILES} files — split it`,
      };
    if (changedLines > MAX_CHANGED_LINES)
      return {
        ok: false,
        error: `patch changes more than ${MAX_CHANGED_LINES} lines — split it`,
      };
  }

  if (!files.length) return { ok: false, error: 'patch contains no file changes' };
  const seen = new Map<string, number>();
  for (const f of files) {
    const own = new Set<string>();
    for (const p of [f.oldPath, f.newPath]) {
      if (p === null || own.has(p)) continue;
      own.add(p);
      if (seen.has(p))
        return {
          ok: false,
          error: `file ${p} appears in more than one file patch (patch lines ${seen.get(p)} and ${f.patchLine}); combine them`,
        };
      seen.set(p, f.patchLine);
    }
  }
  return { ok: true, files };
}

const normLine = (line: string): string => line.trim().replace(/\s+/g, ' ');

/** Positions where `needle` matches `lines` exactly, nearest to `expected` first. */
function matchPositions(
  lines: readonly string[],
  needle: readonly string[],
  expected: number,
  normalize: boolean,
): number[] {
  if (!needle.length) return [];
  const hay = normalize ? lines.map(normLine) : lines;
  const want = normalize ? needle.map(normLine) : needle;
  const lo = Math.max(0, expected - MAX_DRIFT);
  const hi = Math.min(hay.length - want.length, expected + MAX_DRIFT);
  const found: number[] = [];
  for (let p = lo; p <= hi; p++) {
    let same = true;
    for (let k = 0; k < want.length; k++) {
      if (hay[p + k] !== want[k]) {
        same = false;
        break;
      }
    }
    if (same) found.push(p);
  }
  found.sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected) || a - b);
  return found;
}

/** Splice a matched hunk into `lines` at `pos`, keeping the file's own context lines. */
function spliceHunk(lines: readonly string[], hunk: PatchHunk, pos: number): string[] {
  const out = lines.slice(0, pos);
  let cursor = pos;
  for (const l of hunk.lines) {
    if (l.kind === 'context') {
      out.push(lines[cursor] ?? l.text);
      cursor++;
    } else if (l.kind === 'remove') {
      cursor++;
    } else {
      out.push(l.text);
    }
  }
  out.push(...lines.slice(cursor));
  return out;
}

export interface HunkReport {
  offset: number;
  alreadyApplied: boolean;
  whitespaceMatched: boolean;
  added: number;
  removed: number;
}

export type ApplyFileResult =
  | {
      ok: true;
      lines: string[];
      trailingNewline: boolean;
      hunks: HunkReport[];
    }
  | { ok: false; error: string };

/** Anchored closest-region text for a hunk whose context is nowhere near its stated position. */
function nearestContext(path: string, text: string, pre: readonly string[]): string {
  const fileLines = text.split('\n');
  const region = closestRegion(text, pre.join('\n'));
  const hash = rangeHash(fileLines, region.start, region.end);
  const rows = fileLines
    .slice(region.start - 1, region.end)
    .slice(0, 15)
    .map((line, k) => `${String(region.start + k).padStart(5)} ${lineTag(line)} ${line}`)
    .join('\n');
  return `closest lines in ${path} are ${region.start}-${region.end} (expected_hash ${hash}):\n${rows}`;
}

/**
 * Apply one file's hunks to its lines in memory. Each hunk is located by exact context match
 * within ±MAX_DRIFT of its stated position (nearest wins; equidistant matches refuse), then by
 * post-image match (already applied), then by whitespace-normalized context match.
 */
export function applyHunks(
  path: string,
  beforeText: string,
  hunks: readonly PatchHunk[],
): ApplyFileResult {
  const trailing0 = beforeText.endsWith('\n');
  let lines =
    beforeText === '' ? [] : (trailing0 ? beforeText.slice(0, -1) : beforeText).split('\n');
  let delta = 0;
  const reports: HunkReport[] = [];
  let eofHunk: PatchHunk | undefined;

  for (const [hi, hunk] of hunks.entries()) {
    const pre = hunk.lines.filter((l) => l.kind !== 'add');
    const post = hunk.lines.filter((l) => l.kind !== 'remove');
    const added = hunk.lines.filter((l) => l.kind === 'add').length;
    const removed = hunk.lines.filter((l) => l.kind === 'remove').length;
    const expected = hunk.oldCount === 0 ? hunk.oldStart + delta : hunk.oldStart - 1 + delta;
    const clamped = Math.max(0, Math.min(expected, lines.length));

    const ambiguous = (positions: number[]): ApplyFileResult => ({
      ok: false,
      error:
        `hunk ${hi + 1} of ${path} matches at lines ${positions.map((p) => p + 1).join(' and ')} ` +
        `(equidistant from line ${hunk.oldStart}); add context to disambiguate. Nothing was written.`,
    });

    if (pre.length === 0) {
      // Pure insertion: no context to anchor on. An exact post-image at the insertion
      // point means the insertion is already there.
      const postTexts = post.map((l) => l.text);
      const already = postTexts.length > 0 && postTexts.every((t, k) => lines[clamped + k] === t);
      if (!already) lines = spliceHunk(lines, hunk, clamped);
      reports.push({
        offset: clamped - expected,
        alreadyApplied: already,
        whitespaceMatched: false,
        added,
        removed,
      });
      delta += hunk.newCount - hunk.oldCount;
      if (clamped + postTexts.length >= lines.length) eofHunk = hunk;
      continue;
    }

    const preTexts = pre.map((l) => l.text);
    const exact = matchPositions(lines, preTexts, clamped, false);
    if (exact.length) {
      const pos = exact[0] ?? clamped;
      if (exact.length > 1 && Math.abs((exact[1] ?? pos) - clamped) === Math.abs(pos - clamped))
        return ambiguous([pos, exact[1] ?? pos]);
      lines = spliceHunk(lines, hunk, pos);
      reports.push({
        offset: pos - expected,
        alreadyApplied: false,
        whitespaceMatched: false,
        added,
        removed,
      });
      delta += hunk.newCount - hunk.oldCount;
      if (pos + post.length >= lines.length) eofHunk = hunk;
      continue;
    }

    const postTexts = post.map((l) => l.text);
    const postMatches = matchPositions(lines, postTexts, clamped, false);
    if (
      postMatches.length &&
      !(
        postMatches.length > 1 &&
        Math.abs((postMatches[1] ?? 0) - clamped) === Math.abs((postMatches[0] ?? 0) - clamped)
      )
    ) {
      reports.push({
        offset: (postMatches[0] ?? clamped) - expected,
        alreadyApplied: true,
        whitespaceMatched: false,
        added,
        removed,
      });
      delta += hunk.newCount - hunk.oldCount;
      continue;
    }

    const fuzzy = matchPositions(lines, preTexts, clamped, true);
    if (fuzzy.length) {
      const pos = fuzzy[0] ?? clamped;
      if (fuzzy.length > 1 && Math.abs((fuzzy[1] ?? pos) - clamped) === Math.abs(pos - clamped))
        return ambiguous([pos, fuzzy[1] ?? pos]);
      lines = spliceHunk(lines, hunk, pos);
      reports.push({
        offset: pos - expected,
        alreadyApplied: false,
        whitespaceMatched: true,
        added,
        removed,
      });
      delta += hunk.newCount - hunk.oldCount;
      if (pos + post.length >= lines.length) eofHunk = hunk;
      continue;
    }

    return {
      ok: false,
      error:
        `hunk ${hi + 1} does not apply to ${path} near line ${hunk.oldStart}: ` +
        `context not found within ±${MAX_DRIFT} lines. Nothing was written.\n` +
        nearestContext(path, lines.join('\n'), preTexts),
    };
  }

  let trailingNewline = trailing0;
  if (eofHunk) {
    const post = eofHunk.lines.filter((l) => l.kind !== 'remove');
    const last = post[post.length - 1];
    trailingNewline = last ? !last.noNewlineAfter : lines.length > 0;
  }
  return { ok: true, lines, trailingNewline, hunks: reports };
}

/** Join applied lines back to text, honoring the no-newline state. */
export function joinLines(lines: readonly string[], trailingNewline: boolean): string {
  if (!lines.length) return '';
  return lines.join('\n') + (trailingNewline ? '\n' : '');
}

interface FilePlan {
  /** Path shown in results (destination, or source for deletions). */
  display: string;
  oldRel: string | null;
  newRel: string | null;
  copy: boolean;
  oldAbs: string | null;
  newAbs: string | null;
  /** Source text before the patch; null when the source does not exist. */
  before: string | null;
  /** Destination text after the patch; null deletes the destination (deletion patches). */
  after: string | null;
  /** The file already matches the patch's intent: no write, no delete. */
  unchanged: boolean;
  hunksApplied: number;
  hunksAlready: number;
  added: number;
  removed: number;
  notes: string[];
}

const isMissing = (err: unknown): boolean =>
  err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT';

async function readMaybe(abs: string): Promise<string | null> {
  try {
    return await readFile(abs, 'utf8');
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Resolve, read, and apply one file patch in memory. Failures are collected, not thrown. */
async function planFile(
  fp: FilePatch,
  ctx: ToolContext,
): Promise<{ plan: FilePlan } | { error: string }> {
  const display = fp.newPath ?? fp.oldPath ?? '?';
  let oldAbs: string | null = null;
  let newAbs: string | null = null;
  try {
    if (fp.oldPath !== null) oldAbs = await resolvePath(ctx, fp.oldPath, 'write');
    if (fp.newPath !== null) newAbs = await resolvePath(ctx, fp.newPath, 'write');
  } catch (err) {
    return { error: `${display}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (ctx.contractGate) {
    for (const p of [fp.oldPath, fp.newPath]) {
      if (p === null) continue;
      const check = ctx.contractGate.validateEdit(p);
      if (!check.ok) return { error: `${p}: ${check.error ?? 'edit rejected by contract gate'}` };
    }
  }

  const plan: FilePlan = {
    display,
    oldRel: fp.oldPath,
    newRel: fp.newPath,
    copy: fp.copy,
    oldAbs,
    newAbs,
    before: null,
    after: null,
    unchanged: false,
    hunksApplied: 0,
    hunksAlready: 0,
    added: 0,
    removed: 0,
    notes: [],
  };

  const isCreate = fp.oldPath === null;
  const isDelete = fp.newPath === null;
  const isRename = !isCreate && !isDelete && fp.oldPath !== fp.newPath && !fp.copy;
  const isCopy = fp.copy && fp.oldPath !== fp.newPath;

  let sourceText: string | null = null;
  if (oldAbs !== null) {
    try {
      sourceText = await readMaybe(oldAbs);
    } catch (err) {
      return { error: await openError(ctx, fp.oldPath ?? display, err) };
    }
  }
  let destText: string | null = null;
  if ((isCreate || isRename || isCopy) && newAbs !== null) {
    try {
      destText = await readMaybe(newAbs);
    } catch (err) {
      return { error: await openError(ctx, fp.newPath ?? display, err) };
    }
  }
  plan.before = sourceText;

  const summarize = (reports: HunkReport[]): void => {
    for (const [k, r] of reports.entries()) {
      if (r.alreadyApplied) plan.hunksAlready++;
      else plan.hunksApplied++;
      plan.added += r.added;
      plan.removed += r.removed;
      if (r.offset !== 0)
        plan.notes.push(`hunk ${k + 1} offset ${r.offset > 0 ? '+' : ''}${r.offset}`);
      if (r.whitespaceMatched) plan.notes.push(`hunk ${k + 1} matched ignoring whitespace`);
    }
  };

  if (isCreate) {
    const applied = applyHunks(display, '', fp.hunks);
    if (!applied.ok) return { error: applied.error };
    plan.after = joinLines(applied.lines, applied.trailingNewline);
    summarize(applied.hunks);
    if (destText !== null) {
      if (destText === plan.after) {
        plan.unchanged = true;
        plan.hunksAlready = fp.hunks.length;
        plan.hunksApplied = 0;
        plan.notes = ['already exists with the patched content'];
      } else {
        return {
          error: `${display}: file already exists with different content; patch it or delete it first`,
        };
      }
    }
    return { plan };
  }

  if (sourceText === null) {
    // Rename already done: source gone, destination holds the post-image.
    if (isRename && destText !== null) {
      const check = applyHunks(display, destText, fp.hunks);
      if (check.ok && check.hunks.every((h) => h.alreadyApplied)) {
        plan.unchanged = true;
        plan.before = destText;
        plan.after = destText;
        plan.hunksAlready = fp.hunks.length;
        plan.notes = ['rename already applied'];
        return { plan };
      }
    }
    if (isDelete) {
      plan.unchanged = true;
      plan.hunksAlready = fp.hunks.length;
      plan.notes = ['already deleted'];
      return { plan };
    }
    return { error: await openError(ctx, fp.oldPath ?? display, new Error('ENOENT')) };
  }

  if ((isRename || isCopy) && destText !== null) {
    const applied = applyHunks(display, sourceText, fp.hunks);
    if (!applied.ok) return { error: applied.error };
    const after = joinLines(applied.lines, applied.trailingNewline);
    if (destText === after) {
      plan.unchanged = true;
      plan.after = after;
      plan.hunksAlready = fp.hunks.length;
      plan.notes = [`${isCopy ? 'copy' : 'rename'} target already holds the patched content`];
      return { plan };
    }
    return { error: `${display}: ${isCopy ? 'copy' : 'rename'} target already exists` };
  }

  const applied = applyHunks(display, sourceText, fp.hunks);
  if (!applied.ok) return { error: applied.error };
  summarize(applied.hunks);
  if (isDelete) {
    if (applied.lines.length)
      return {
        error: `${display}: deletion patch leaves ${applied.lines.length} line(s) behind; a delete patch must remove the whole file`,
      };
    plan.after = null;
    plan.unchanged = applied.hunks.every((h) => h.alreadyApplied);
    return { plan };
  }
  plan.after = joinLines(applied.lines, applied.trailingNewline);
  plan.unchanged = !isRename && !isCopy && plan.after === sourceText;
  return { plan };
}

export interface PatchIo {
  writeFile(abs: string, text: string): Promise<void>;
  rm(abs: string): Promise<void>;
  mkdirp(dir: string): Promise<void>;
}

const defaultIo: PatchIo = {
  writeFile: (abs, text) => writeFile(abs, text),
  rm: (abs) => rm(abs),
  mkdirp: (dir) => mkdir(dir, { recursive: true }).then(() => undefined),
};

interface CommitOp {
  kind: 'write' | 'delete';
  abs: string;
  /** Text to write (write ops). */
  text?: string;
  /** Text to restore on rollback; null removes the file instead. */
  before: string | null;
}

/**
 * Write the whole set or none of it: writes land before deletes (a rename never loses its
 * source), and any IO failure rolls completed ops back from their before-texts.
 */
export async function commitPatchSet(
  plans: readonly FilePlan[],
  io: PatchIo = defaultIo,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ops: CommitOp[] = [];
  for (const p of plans) {
    if (p.unchanged) continue;
    if (p.newAbs !== null && p.after !== null)
      ops.push({
        kind: 'write',
        abs: p.newAbs,
        text: p.after,
        before: p.oldRel === p.newRel ? p.before : null,
      });
  }
  for (const p of plans) {
    if (p.unchanged) continue;
    const deletesSource = p.newRel === null || (p.oldRel !== p.newRel && !p.copy);
    if (deletesSource && p.oldAbs !== null && p.before !== null)
      ops.push({ kind: 'delete', abs: p.oldAbs, before: p.before });
  }

  const done: CommitOp[] = [];
  for (const op of ops) {
    try {
      if (op.kind === 'write') {
        await io.mkdirp(dirname(op.abs));
        await io.writeFile(op.abs, op.text ?? '');
      } else {
        await io.rm(op.abs);
      }
      done.push(op);
    } catch (err) {
      const rollbackErrors: string[] = [];
      for (const prev of [...done].reverse()) {
        try {
          if (prev.before === null) await io.rm(prev.abs);
          else await io.writeFile(prev.abs, prev.before);
        } catch (rbErr) {
          rollbackErrors.push(
            `${prev.abs}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
          );
        }
      }
      const cause = err instanceof Error ? err.message : String(err);
      const rollback = rollbackErrors.length
        ? `rollback incomplete — could not restore: ${rollbackErrors.join('; ')}`
        : 'all completed writes were rolled back';
      return { ok: false, error: `patch aborted while writing ${op.abs}: ${cause}; ${rollback}` };
    }
  }
  return { ok: true };
}

function capText(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

function planLine(p: FilePlan): string {
  if (p.unchanged) return `${p.display}: already applied`;
  const hunks = p.hunksApplied + p.hunksAlready;
  const parts: string[] = [];
  if (p.oldRel === null) parts.push('created');
  else if (p.newRel === null) parts.push('deleted');
  else if (p.oldRel !== p.newRel) parts.push(`${p.copy ? 'copied' : 'renamed'} from ${p.oldRel}`);
  parts.push(`${hunks} hunk${hunks === 1 ? '' : 's'} (+${p.added}/−${p.removed})`);
  if (p.hunksAlready) parts.push(`${p.hunksAlready} already applied`);
  parts.push(...p.notes);
  return `${p.display}: ${parts.join('; ')}`;
}

const schema = z.strictObject({
  patch: z.string().min(1).describe('Unified diff text (git-style)'),
});

/** Apply a unified diff to the repo as one validated, atomic set. */
export const applyPatchTool: Tool<typeof schema> = {
  name: 'apply_patch',
  description:
    'Apply a unified (git-style) diff across files atomically: hunks tolerate line drift; type-error patches are rejected pre-write.',
  schema,
  readOnly: false,
  normalize: (input) => {
    if (typeof input !== 'object' || input === null) return input;
    const raw = input as Record<string, unknown>;
    const patch = raw.patch ?? raw.diff ?? raw.text ?? raw.content;
    if (typeof patch !== 'string') return input;
    const unfenced = patch.replace(/^\s*```(?:diff|patch)?\s*\n/, '').replace(/\n```\s*$/, '');
    return { patch: unfenced };
  },
  async run(input, ctx) {
    const parsed = parsePatch(input.patch);
    if (!parsed.ok) return fail(parsed.error);

    const plans: FilePlan[] = [];
    const failures: string[] = [];
    for (const fp of parsed.files) {
      const planned = await planFile(fp, ctx);
      if ('error' in planned) failures.push(planned.error);
      else plans.push(planned.plan);
    }
    if (failures.length)
      return fail(
        capText(`patch rejected — nothing was written:\n${failures.join('\n')}`, MAX_RESULT_CHARS),
      );

    const changed = plans.filter((p) => !p.unchanged);
    if (!changed.length)
      return ok(
        capText(
          `patch already applied — no changes needed:\n${plans.map(planLine).join('\n')}`,
          MAX_RESULT_CHARS,
        ),
      );

    // Per-file syntax gate on every proposed text.
    for (const p of changed) {
      if (p.after === null || p.newAbs === null) continue;
      const syntax = await preWriteSyntaxCheck(ctx, p.newAbs, p.after);
      if (!syntax.ok)
        return fail(
          capText(
            `patch rejected — nothing was written:\n${p.display}: ${syntax.error}`,
            MAX_RESULT_CHARS,
          ),
        );
    }

    // Set-level type check: all candidate texts at once, so a consistent multi-file
    // change checks clean and cross-file breakage is caught before disk.
    const notes: string[] = [];
    const tsTargets: BatchFile[] = changed
      .filter((p) => p.after !== null && p.newAbs !== null && TS_EXTENSIONS.test(p.newAbs))
      .map((p) => ({
        file: p.newAbs as string,
        before: p.oldRel === p.newRel ? (p.before ?? '') : '',
        after: p.after as string,
      }));
    if (tsTargets.length && onHost(ctx)) {
      const pair = await checkTsBatch(ctx.jail.root, tsTargets, DIAG_TIMEOUT_MS * 2);
      if (pair === null) {
        if (canCheck(ctx.jail.root))
          notes.push('type check timed out; applied after the syntax check only');
      } else {
        const diags = newDiags(pair.before, pair.after);
        const blocking = diags.filter((d) => !MODULE_RESOLUTION_CODES.has(d.code));
        const warnings = diags.filter((d) => MODULE_RESOLUTION_CODES.has(d.code));
        if (blocking.length)
          return fail(
            capText(
              `patch rejected — nothing was written: it introduces ${blocking.length} type error(s):${renderDiags(blocking)}`,
              MAX_RESULT_CHARS,
            ),
          );
        if (warnings.length) notes.push(`type warnings (non-blocking):${renderDiags(warnings)}`);
      }
    }

    // The set was validated against the before-texts read above; refuse to write over
    // a file that moved underneath us in the meantime.
    for (const p of changed) {
      if (p.oldAbs !== null && p.before !== null) {
        const now = await readMaybe(p.oldAbs).catch(() => undefined);
        if (now !== p.before)
          return fail(
            `patch aborted — nothing was written: ${p.display} changed on disk while the patch was being validated; re-read it and retry`,
          );
      }
      if (p.oldRel === null && p.newAbs !== null) {
        const now = await readMaybe(p.newAbs).catch(() => undefined);
        if (now !== null && now !== undefined)
          return fail(
            `patch aborted — nothing was written: ${p.display} appeared on disk while the patch was being validated; re-read it and retry`,
          );
      }
      if (p.oldRel !== null && p.oldRel !== p.newRel && p.newAbs !== null) {
        const now = await readMaybe(p.newAbs).catch(() => undefined);
        if (now !== null && now !== undefined)
          return fail(
            `patch aborted — nothing was written: ${p.display} appeared on disk while the patch was being validated; re-read it and retry`,
          );
      }
    }

    const committed = await commitPatchSet(plans);
    if (!committed.ok) return fail(capText(committed.error, MAX_RESULT_CHARS));

    const lines: string[] = [];
    let totalHunks = 0;
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const p of plans) {
      if (!p.unchanged) {
        totalHunks += p.hunksApplied;
        totalAdded += p.added;
        totalRemoved += p.removed;
        if (p.newAbs !== null && p.after !== null) recordEdit(ctx, p.newAbs);
        if (p.oldAbs !== null && p.oldRel !== p.newRel) recordEdit(ctx, p.oldAbs);
      }
      let line = planLine(p);
      if (!p.unchanged && p.after !== null && p.newAbs !== null) {
        const preflight = await runPreflight({
          root: ctx.jail.root,
          file: p.newAbs,
          before: p.oldRel === p.newRel ? (p.before ?? '') : '',
          after: p.after,
          operation: 'apply_patch',
          ctx,
        });
        if (preflight.tailNote) line += preflight.tailNote;
      }
      lines.push(line);
    }
    const header =
      `applied patch: ${changed.length} file(s) changed, ${totalHunks} hunk(s) ` +
      `(+${totalAdded}/−${totalRemoved})`;
    return ok(capText([header, ...lines, ...notes].join('\n'), MAX_RESULT_CHARS));
  },
};
