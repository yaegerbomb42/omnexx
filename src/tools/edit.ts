import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { OmnexxError } from '../errors.js';
import { openError } from './did-you-mean.js';
import { ambiguousText, missText, type Occurrence } from './edit-recovery.js';
import { fuzzyReplace } from './fuzzy-match.js';
import { runPreflight } from '../verify/preflight.js';
import {
  diagnoseBatchInMemory,
  guardPreWriteDiagnostics,
  MODULE_RESOLUTION_CODES,
  preWriteSyntaxCheck,
  renderBlockingDiags,
  renderDiags,
  renderEditConfirmation,
  renderGuardRejection,
  renderWriteGuardRejection,
} from './post-edit.js';
import type { Diag } from './ts-check.js';
import { outlineDelta } from './outline.js';
import {
  ABSENT_FINGERPRINT,
  argsHash,
  checkRepeat,
  clearRepeatForFile,
  fileFingerprint,
  recordRepeatFailure,
  repeatGuardState,
} from '../guard/repeat-failure.js';
import { fail, ok, resolvePath, type Tool, type ToolContext, type ToolOutput } from './types.js';

/** 1-based line numbers where `needle` starts in `text` (the first ten). */
function linesOf(text: string, needle: string): number[] {
  const out: number[] = [];
  let at = text.indexOf(needle);
  while (at >= 0 && out.length < 10) {
    out.push(text.slice(0, at).split('\n').length);
    at = text.indexOf(needle, at + needle.length);
  }
  return out;
}

export const WRITE_MAX_LINES = 250;

const editSchema = z.strictObject({
  old_str: z.string().min(1),
  new_str: z.string(),
  /** multi_edit only: the file this edit belongs to (default: the top-level path). */
  path: z.string().optional().describe('File (multi-file sets)'),
});

function countOccurrences(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

type OneResult =
  | {
      text: string;
      /** Alternate text without automatic re-indentation when fuzzy matching triggered. */
      altText?: string;
      note?: string;
      focusLine: number;
    }
  | { error: string; miss?: true };

/** Compute the 1-based center line of a newly applied replacement snippet. */
function computeFocusLine(beforeText: string, matchIndex: number, newStr: string): number {
  const startLine = beforeText.slice(0, matchIndex).split('\n').length;
  const newSpan = newStr.split('\n').length;
  return startLine + Math.floor(newSpan / 2);
}

/** One edit: an exact unique match, else a unique whitespace-insensitive one, else an error. */
function applyOne(
  text: string,
  e: z.infer<typeof editSchema>,
  index: number,
  path: string,
): OneResult {
  const n = countOccurrences(text, e.old_str);
  if (n === 1) {
    const matchIdx = text.indexOf(e.old_str);
    const focusLine = computeFocusLine(text, matchIdx, e.new_str);
    return { text: text.replace(e.old_str, () => e.new_str), focusLine };
  }
  if (n === 0) {
    const fuzzy = fuzzyReplace(text, e.old_str, e.new_str);
    if (fuzzy.found === 1) {
      const re = fuzzy.reindented ? ', new_str re-indented' : '';
      const note = `edit ${index} matched lines ${fuzzy.start}-${fuzzy.end} ignoring whitespace${re}`;
      const focusLine = fuzzy.start + Math.floor(e.new_str.split('\n').length / 2);

      // Build a verbatim-indent fallback candidate in case auto-reindentation skewed block structure.
      let altText: string | undefined;
      if (fuzzy.reindented) {
        const lines = text.split('\n');
        const beforeLines = lines.slice(0, fuzzy.start - 1);
        const afterLines = lines.slice(fuzzy.end);
        altText = [...beforeLines, e.new_str, ...afterLines].join('\n');
      }
      return { text: fuzzy.text, ...(altText ? { altText } : {}), note, focusLine };
    }
    if (fuzzy.found === 0) return { error: missText(index, path, text, e.old_str), miss: true };
    const span = trimBlankEdgesCount(e.old_str);
    return ambiguous(
      index,
      path,
      `${fuzzy.total} times ignoring whitespace`,
      fuzzy.lines.map((start) => ({ start, end: start + span - 1 })),
      fuzzy.total,
      text,
    );
  }
  const span = e.old_str.split('\n').length;
  return ambiguous(
    index,
    path,
    `${n} times`,
    linesOf(text, e.old_str).map((start) => ({ start, end: start + span - 1 })),
    n,
    text,
  );
}

/** Non-blank-edged line count of a needle: the span a whitespace-insensitive hit covers. */
function trimBlankEdgesCount(oldStr: string): number {
  const lines = oldStr.split('\n');
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] ?? '').trim() === '') a++;
  while (b > a && (lines[b - 1] ?? '').trim() === '') b--;
  return Math.max(1, b - a);
}

function ambiguous(
  index: number,
  path: string,
  count: string,
  occurrences: readonly Occurrence[],
  total: number,
  text: string,
): OneResult {
  return { error: ambiguousText(index, path, count, occurrences, total, text) };
}

/**
 * Apply edits to in-memory text with the edit tools' match semantics (exact unique, else unique
 * whitespace-insensitive). No I/O: the live path and the candidate tournament both validate the
 * result (syntax, then pre-write diagnostics) before any byte reaches disk. `altText` is the
 * verbatim-indent variant, present only when a fuzzy match re-indented.
 */
export function applyEditsToText(
  path: string,
  text: string,
  edits: readonly z.infer<typeof editSchema>[],
):
  | { text: string; altText?: string; notes: string[]; focusLine: number; fuzzyCount: number }
  | { error: string; miss?: true } {
  let current = text;
  let altText: string | undefined;
  const notes: string[] = [];
  let focusLine = 1;
  let fuzzyCount = 0;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i] as z.infer<typeof editSchema>;
    const r = applyOne(current, e, i + 1, path);
    if ('error' in r) return { error: r.error, ...(r.miss ? { miss: true } : {}) };
    if (i === 0) focusLine = r.focusLine;
    current = r.text;
    if (r.altText !== undefined) altText = r.altText;
    if (r.note) {
      notes.push(r.note);
      fuzzyCount++;
    }
  }
  return {
    text: current,
    ...(altText !== undefined ? { altText } : {}),
    notes,
    focusLine,
    fuzzyCount,
  };
}

/** Apply edits in order to an in-memory copy; nothing is written unless every edit applies, passes the <5ms AST gate, and introduces no new type errors in the file. */
async function applyEdits(
  path: string,
  edits: readonly z.infer<typeof editSchema>[],
  ctx: ToolContext,
): Promise<ToolOutput> {
  let abs: string;
  let text: string;
  try {
    abs = await resolvePath(ctx, path, 'write');
    text = await readFile(abs, 'utf8');
  } catch (err) {
    return fail(await openError(ctx, path, err, 'Use write_file for new files.'));
  }
  if (ctx.contractGate) {
    const check = ctx.contractGate.validateEdit(path);
    if (!check.ok) return fail(check.error ?? 'edit rejected by contract gate');
  }
  // Repeated identical failure on the unchanged file: answer from the guard instead of
  // re-running fuzzy matching and the syntax gate for a result that cannot differ.
  const guard = repeatGuardState(ctx);
  const toolName = edits.length > 1 ? 'multi_edit' : 'str_replace';
  // Hash only the semantic edit fields: str_replace's single "edit" is its whole input,
  // path included, and path spelling must not split the key (abs already carries it).
  const hash = argsHash(edits.map((e) => ({ old_str: e.old_str, new_str: e.new_str })));
  const fingerprint = fileFingerprint(text);
  const repeat = checkRepeat(guard, toolName, abs, hash, fingerprint, path);
  if (repeat)
    return repeat.miss
      ? { content: repeat.content, isError: true, miss: true }
      : fail(repeat.content);
  guard.fullRuns++;
  const before = text;
  const applied = applyEditsToText(path, text, edits);
  if ('error' in applied) {
    recordRepeatFailure(
      guard,
      toolName,
      abs,
      hash,
      fingerprint,
      applied.error,
      applied.miss === true,
    );
    return applied.miss
      ? { content: applied.error, isError: true, miss: true }
      : fail(applied.error);
  }
  text = applied.text;
  const notes = applied.notes;
  const altCandidate = edits.length === 1 ? (applied.altText ?? null) : null;

  let syntaxCheck = await preWriteSyntaxCheck(ctx, abs, text);

  // Micro-tournament: if fuzzy re-indentation failed the AST gate, test the verbatim-indent variant in memory.
  if (!syntaxCheck.ok && altCandidate !== null) {
    const altCheck = await preWriteSyntaxCheck(ctx, abs, altCandidate);
    if (altCheck.ok) {
      text = altCandidate;
      syntaxCheck = altCheck;
      notes.push('selected verbatim-indent candidate via AST gate');
    }
  }

  if (!syntaxCheck.ok) {
    recordRepeatFailure(guard, toolName, abs, hash, fingerprint, syntaxCheck.error, false);
    return fail(syntaxCheck.error);
  }

  // Pre-write diagnostic guard: a patch that introduces type errors in this file never reaches
  // disk. The rejection carries the diagnostics and fix directions, so the model repairs the
  // edit in the same turn instead of discovering the breakage at verify time.
  const diagGuard = await guardPreWriteDiagnostics(ctx, abs, before, text);
  if (diagGuard.blocking.length) {
    const rejection = renderGuardRejection(path, diagGuard.blocking, text);
    recordRepeatFailure(guard, toolName, abs, hash, fingerprint, rejection, false);
    return fail(rejection);
  }

  await writeFile(abs, text);
  recordEdit(ctx, abs);
  const how = notes.length ? `; ${notes.join('; ')}` : '';
  const preflightRes = await runPreflight({
    root: ctx.jail.root,
    file: abs,
    before,
    after: text,
    operation: edits.length > 1 ? 'multi_edit' : 'str_replace',
    ctx,
  });
  const tail = preflightRes.tailNote ?? '';

  // Re-read post-formatter disk state so the confirmation's spans and hashes are disk truth.
  const finalDiskText = await readFile(abs, 'utf8').catch(() => text);
  const confirmation = renderEditConfirmation(before, finalDiskText);
  // Keep the model's symbol map current when the edit moved structure; "" when it did not.
  const delta = outlineDelta(before, finalDiskText, path);

  return ok(
    `edited ${path} (${edits.length} replacement${edits.length > 1 ? 's' : ''}${how})${tail}\n\n${confirmation}${delta ? `\n\n${delta}` : ''}`,
  );
}

/** One file's validated candidate for a multi-file commit. */
export interface FilePlan {
  /** Path as the model named it (for results). */
  path: string;
  abs: string;
  before: string;
  after: string;
}

export interface CommitIo {
  read: (abs: string) => Promise<string>;
  write: (abs: string, text: string) => Promise<void>;
}

const defaultCommitIo: CommitIo = {
  read: (abs) => readFile(abs, 'utf8'),
  write: (abs, text) => writeFile(abs, text),
};

/**
 * Commit a validated multi-file set. Every file is re-read first: one that changed on disk
 * since validation aborts the set before anything is written. A write failure mid-commit
 * restores the already-written files from their before-texts, so the repo never keeps half
 * of a set the tool reported as failed.
 */
export async function commitFileSet(
  plans: readonly FilePlan[],
  io: CommitIo = defaultCommitIo,
): Promise<{ ok: true } | { ok: false; error: string }> {
  for (const p of plans) {
    let now: string;
    try {
      now = await io.read(p.abs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `${p.path} could not be re-read before commit (${msg}); nothing was written`,
      };
    }
    if (now !== p.before)
      return {
        ok: false,
        error: `${p.path} changed on disk while the set was being validated; nothing was written — re-read it and retry`,
      };
  }
  const written: FilePlan[] = [];
  for (const p of plans) {
    try {
      await io.write(p.abs, p.after);
      written.push(p);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const restoreFailures: string[] = [];
      for (const w of written) {
        try {
          await io.write(w.abs, w.before);
        } catch {
          restoreFailures.push(w.path);
        }
      }
      const rolled = written.length
        ? restoreFailures.length
          ? `; rollback restored ${written.length - restoreFailures.length} of ${written.length} written file(s) — could not restore: ${restoreFailures.join(', ')}`
          : `; rolled back ${written.length} already-written file(s) to their previous contents`
        : '';
      return { ok: false, error: `writing ${p.path} failed (${msg})${rolled}` };
    }
  }
  return { ok: true };
}

const MAX_MULTI_FILES = 12;
const MAX_MULTI_FAILURE_CHARS = 6_000;
const MAX_MULTI_CONFIRM_CHARS = 1_800;

interface FileWork extends FilePlan {
  edits: z.infer<typeof editSchema>[];
  editCount: number;
  notes: string[];
  focusLine: number;
  altCandidate: string | null;
}

interface FileFailure {
  path: string;
  error: string;
  miss: boolean;
}

/** The rejection for a set that failed validation: every failing file, then what would have changed. */
function multiFailureResult(
  failures: readonly FileFailure[],
  wouldChange: readonly string[],
  totalFiles: number,
): ToolOutput {
  const header = `multi-file edit rejected: nothing was written. ${failures.length} of ${totalFiles} file(s) failed validation:`;
  const parts: string[] = [header];
  let used = header.length;
  let summarized = 0;
  for (const f of failures) {
    if (used + f.error.length + 5 <= MAX_MULTI_FAILURE_CHARS) {
      parts.push(f.error);
      used += f.error.length + 5;
    } else {
      const firstLine = f.error.split('\n')[0] ?? f.error;
      const line = `${f.path}: ${firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine}`;
      if (used + line.length + 1 <= MAX_MULTI_FAILURE_CHARS) {
        parts.push(line);
        used += line.length + 1;
      } else summarized++;
    }
  }
  if (summarized) parts.push(`(+${summarized} more failing file(s) not shown)`);
  if (wouldChange.length) parts.push(`Would have changed (not written): ${wouldChange.join(', ')}`);
  const content = parts.join('\n---\n');
  return failures.some((f) => f.miss) ? { content, isError: true, miss: true } : fail(content);
}

/** Blocking batch diagnostics grouped by file; importers outside the set are told to join it. */
function renderBatchRejection(
  blocking: readonly Diag[],
  editedRels: ReadonlySet<string>,
  wouldChange: readonly string[],
): string {
  const MAX_ROWS = 8;
  const rows = blocking.slice(0, MAX_ROWS).map((d) => {
    const outside = d.file !== undefined && !editedRels.has(d.file);
    const hint = outside ? ' (not in the edit set — add it so the change lands everywhere)' : '';
    const row = `✗ ${d.file ?? '?'}:${String(d.line)}: ${d.code} ${d.message}${hint}`;
    return row.length > 220 ? `${row.slice(0, 219)}…` : row;
  });
  const more = blocking.length > MAX_ROWS ? `\n(+${blocking.length - MAX_ROWS} more)` : '';
  return (
    `multi-file edit rejected: nothing was written. The set introduces ${blocking.length} new type error(s) ` +
    `when checked together — fix them or add the missing file(s) to the set:\n${rows.join('\n')}${more}` +
    (wouldChange.length ? `\nWould have changed (not written): ${wouldChange.join(', ')}` : '')
  );
}

/**
 * Apply edits spanning several files atomically: every file is loaded, edited, syntax-checked
 * and type-checked as one set in memory first; only a fully valid set is written (with
 * rollback if a write fails). Any failure writes nothing and names every failing file.
 */
async function applyMultiFileEdits(
  groups: ReadonlyMap<string, readonly z.infer<typeof editSchema>[]>,
  ctx: ToolContext,
): Promise<ToolOutput> {
  if (groups.size > MAX_MULTI_FILES)
    return fail(
      `multi-file edit spans ${groups.size} files; at most ${MAX_MULTI_FILES} files per call — split the set`,
    );

  // Load: resolve + read + contract gate. Spellings of one file merge into one work item.
  const byAbs = new Map<string, FileWork>();
  const failures: FileFailure[] = [];
  for (const [path, edits] of groups) {
    let abs: string;
    let text: string;
    try {
      abs = await resolvePath(ctx, path, 'write');
      text = await readFile(abs, 'utf8');
    } catch (err) {
      failures.push({
        path,
        error: await openError(ctx, path, err, 'Use write_file for new files.'),
        miss: false,
      });
      continue;
    }
    if (ctx.contractGate) {
      const check = ctx.contractGate.validateEdit(path);
      if (!check.ok) {
        failures.push({
          path,
          error: check.error ?? 'edit rejected by contract gate',
          miss: false,
        });
        continue;
      }
    }
    const existing = byAbs.get(abs);
    if (existing) {
      existing.edits.push(...edits);
      existing.editCount += edits.length;
    } else {
      byAbs.set(abs, {
        path,
        abs,
        before: text,
        after: text,
        edits: [...edits],
        editCount: edits.length,
        notes: [],
        focusLine: 1,
        altCandidate: null,
      });
    }
  }
  const works = [...byAbs.values()];

  // Repeated identical set on unchanged files: answer from the guard instead of re-running
  // the whole validation for a result that cannot differ (same contract as applyEdits).
  const guard = repeatGuardState(ctx);
  const workKey = (w: FileWork): { hash: string; fingerprint: string } => ({
    hash: argsHash(w.edits.map((e) => ({ old_str: e.old_str, new_str: e.new_str }))),
    fingerprint: fileFingerprint(w.before),
  });
  for (const w of works) {
    const { hash, fingerprint } = workKey(w);
    const repeat = checkRepeat(guard, 'multi_edit', w.abs, hash, fingerprint, w.path);
    if (repeat)
      return repeat.miss
        ? { content: repeat.content, isError: true, miss: true }
        : fail(repeat.content);
  }
  const recordSetFailure = (error: string, miss: boolean): void => {
    for (const w of works) {
      const { hash, fingerprint } = workKey(w);
      recordRepeatFailure(guard, 'multi_edit', w.abs, hash, fingerprint, error, miss);
    }
  };

  // Apply: per file, in order, exactly as the single-file path does.
  for (const w of works) {
    let text = w.before;
    for (const [i, e] of w.edits.entries()) {
      const r = applyOne(text, e, i + 1, w.path);
      if ('error' in r) {
        failures.push({ path: w.path, error: r.error, miss: r.miss === true });
        break;
      }
      if (i === 0) w.focusLine = r.focusLine;
      if (r.altText !== undefined && w.edits.length === 1) w.altCandidate = r.altText;
      text = r.text;
      if (r.note) w.notes.push(r.note);
    }
    w.after = text;
  }
  const failedPaths = new Set(failures.map((f) => f.path));
  const applicable = works.filter((w) => !failedPaths.has(w.path));

  // Syntax: per file, with the same verbatim-indent alt-candidate retry as applyEdits.
  for (const w of applicable) {
    let syntaxCheck = await preWriteSyntaxCheck(ctx, w.abs, w.after);
    if (!syntaxCheck.ok && w.altCandidate !== null) {
      const altCheck = await preWriteSyntaxCheck(ctx, w.abs, w.altCandidate);
      if (altCheck.ok) {
        w.after = w.altCandidate;
        syntaxCheck = altCheck;
        w.notes.push('selected verbatim-indent candidate via AST gate');
      }
    }
    if (!syntaxCheck.ok) failures.push({ path: w.path, error: syntaxCheck.error, miss: false });
  }

  const changed = works.filter(
    (w) => !failures.some((f) => f.path === w.path) && w.after !== w.before,
  );
  const wouldChange = changed.map((w) => w.path);
  if (failures.length) {
    recordSetFailure(
      failures[0]?.error ?? 'multi-file edit failed',
      failures.some((f) => f.miss),
    );
    return multiFailureResult(failures, wouldChange, groups.size);
  }

  // Types: the whole set at once. Blocking = net-new errors in edited files or their
  // importers; module-resolution errors stay warnings (the module may land in a later edit).
  let warnings: Diag[] = [];
  let typeChecked = false;
  if (changed.length) {
    const diags = await diagnoseBatchInMemory(ctx, changed);
    if (diags !== null) {
      typeChecked = true;
      const blocking = diags.filter((d) => !MODULE_RESOLUTION_CODES.has(d.code));
      warnings = diags.filter((d) => MODULE_RESOLUTION_CODES.has(d.code));
      if (blocking.length) {
        const editedRels = new Set(changed.map((w) => ctx.jail.relative(w.abs)));
        const rejection = renderBatchRejection(blocking, editedRels, wouldChange);
        recordSetFailure(rejection, false);
        return fail(rejection);
      }
    }
  }

  // Commit: verify-then-write with rollback.
  const commit = await commitFileSet(changed);
  if (!commit.ok) return fail(`multi-file edit aborted: ${commit.error}`);

  // Post-edit per file, then a compact confirmation.
  const totalEdits = changed.reduce((n, w) => n + w.editCount, 0);
  const blocks: string[] = [];
  let confirmChars = 0;
  for (const w of changed) {
    recordEdit(ctx, w.abs);
    const preflightRes = await runPreflight({
      root: ctx.jail.root,
      file: w.abs,
      before: w.before,
      after: w.after,
      operation: 'multi_edit',
      ctx,
    });
    const tail = preflightRes.tailNote ?? '';
    const how = w.notes.length ? `; ${w.notes.join('; ')}` : '';
    const head = `${w.path} (${w.editCount} replacement${w.editCount > 1 ? 's' : ''}${how})${tail}`;
    const finalDiskText = await readFile(w.abs, 'utf8').catch(() => w.after);
    // Multi-file confirmations stay lean: the range+hash line per file (full added-line
    // detail is one read away), plus the outline delta when structure moved.
    const confirmation = renderEditConfirmation(w.before, finalDiskText).split('\n')[0] ?? '';
    const delta = outlineDelta(w.before, finalDiskText, w.path);
    const block = `${head}\n${confirmation}${delta ? `\n${delta}` : ''}`;
    if (confirmChars + block.length <= MAX_MULTI_CONFIRM_CHARS) {
      blocks.push(block);
      confirmChars += block.length + 2;
    } else {
      blocks.push(head);
      confirmChars += head.length + 2;
    }
  }
  for (const w of works.filter((x) => x.after === x.before)) blocks.push(`${w.path} (unchanged)`);
  const checkNote = typeChecked ? ', type-checked as a set' : ', syntax-checked';
  const header = `edited ${changed.length} file(s) atomically (${totalEdits} replacement${totalEdits > 1 ? 's' : ''}${checkNote})`;
  return ok(`${header}\n\n${blocks.join('\n\n')}${renderDiags(warnings)}`);
}

export interface CandidatePatch {
  id: string;
  edits: readonly z.infer<typeof editSchema>[];
}

export interface TournamentWinner {
  winnerId: string;
  output: ToolOutput;
  evaluated: number;
}

/**
 * Evaluate multiple candidate patch sets in memory without mutating disk.
 * Filters out patch misses, <5ms AST syntax failures, and candidates that introduce new type
 * errors in the file (pre-write diagnostic guard); scores survivors by non-blocking diagnostics
 * and fuzzy drift, and writes only the winning candidate. When nothing survives, the rejection
 * carries every candidate's diagnostics plus a recovery hint from the closest one — disk is
 * untouched either way until a winner is written.
 */
export async function runCandidateTournament(
  path: string,
  candidates: readonly CandidatePatch[],
  ctx: ToolContext,
): Promise<TournamentWinner> {
  let abs: string;
  let before: string;
  try {
    abs = await resolvePath(ctx, path, 'write');
    before = await readFile(abs, 'utf8');
  } catch (err) {
    return {
      winnerId: 'none',
      output: fail(await openError(ctx, path, err, 'Use write_file for new files.')),
      evaluated: 0,
    };
  }
  if (ctx.contractGate) {
    const check = ctx.contractGate.validateEdit(path);
    if (!check.ok) {
      return {
        winnerId: 'none',
        output: fail(check.error ?? 'edit rejected by contract gate'),
        evaluated: 0,
      };
    }
  }

  interface ScoredCandidate {
    id: string;
    text: string;
    notes: string[];
    focusLine: number;
    fuzzyCount: number;
    newDiagCount: number;
    diffSize: number;
  }

  interface RejectedCandidate {
    id: string;
    reason: string;
    /** Present when the diagnostic guard rejected it: enables the recovery hint. */
    blocking?: readonly Diag[];
    text?: string;
  }

  const survivors: ScoredCandidate[] = [];
  const rejected: RejectedCandidate[] = [];

  for (const cand of candidates) {
    const applied = applyEditsToText(path, before, cand.edits);
    if ('error' in applied) {
      rejected.push({ id: cand.id, reason: applied.error });
      continue;
    }
    let current = applied.text;
    const notes = [...applied.notes];

    let syntax = await preWriteSyntaxCheck(ctx, abs, current);
    if (!syntax.ok && applied.altText !== undefined && cand.edits.length === 1) {
      const altCheck = await preWriteSyntaxCheck(ctx, abs, applied.altText);
      if (altCheck.ok) {
        current = applied.altText;
        syntax = altCheck;
        notes.push('selected verbatim-indent candidate via AST gate');
      }
    }
    if (!syntax.ok) {
      rejected.push({ id: cand.id, reason: syntax.error });
      continue;
    }

    const guard = await guardPreWriteDiagnostics(ctx, abs, before, current);
    if (guard.blocking.length) {
      rejected.push({
        id: cand.id,
        reason: renderBlockingDiags(guard.blocking),
        blocking: guard.blocking,
        text: current,
      });
      continue;
    }

    survivors.push({
      id: cand.id,
      text: current,
      notes,
      focusLine: applied.focusLine,
      fuzzyCount: applied.fuzzyCount,
      newDiagCount: guard.warnings.length,
      diffSize: Math.abs(current.length - before.length),
    });
  }

  if (survivors.length === 0) {
    const closest = rejected
      .filter((r) => r.blocking?.length)
      .sort((a, b) => (a.blocking?.length ?? 0) - (b.blocking?.length ?? 0))[0];
    const hint =
      closest?.blocking && closest.text
        ? `\n\nClosest candidate "${closest.id}" — fix this and re-issue:\n${renderGuardRejection(path, closest.blocking, closest.text)}`
        : '';
    return {
      winnerId: 'none',
      output: fail(
        `All ${candidates.length} edit candidates were rejected before writing; ${path} on disk is unchanged:\n${rejected.map((r) => `[${r.id}] ${r.reason}`).join('\n---\n')}${hint}`,
      ),
      evaluated: candidates.length,
    };
  }

  // Sort by: fewest new diagnostics -> fewest fuzzy matches -> smallest diff churn
  survivors.sort(
    (a, b) =>
      a.newDiagCount - b.newDiagCount || a.fuzzyCount - b.fuzzyCount || a.diffSize - b.diffSize,
  );

  const winner: ScoredCandidate | undefined = survivors[0];
  if (!winner) {
    return {
      winnerId: 'none',
      output: fail(
        'All candidate patches were rejected by the pre-write syntax gate or failed to match.',
      ),
      evaluated: candidates.length,
    };
  }
  await writeFile(abs, winner.text);
  recordEdit(ctx, abs);
  const how = winner.notes.length ? `; ${winner.notes.join('; ')}` : '';
  const preflightRes = await runPreflight({
    root: ctx.jail.root,
    file: abs,
    before,
    after: winner.text,
    operation: 'candidate_tournament',
    ctx,
  });
  const tail = preflightRes.tailNote ?? '';
  const finalDiskText = await readFile(abs, 'utf8').catch(() => winner.text);
  const confirmation = renderEditConfirmation(before, finalDiskText);
  const rejectedNote = rejected.length
    ? `; rejected before writing: ${rejected
        .map((r) => {
          const first = r.blocking?.[0];
          return first
            ? `${r.id} (${first.code} line ${String(first.line)})`
            : `${r.id} (${r.reason.split('\n')[0]?.slice(0, 60) ?? 'rejected'})`;
        })
        .join(', ')}`
    : '';
  const delta = outlineDelta(before, finalDiskText, path);

  return {
    winnerId: winner.id,
    evaluated: candidates.length,
    output: ok(
      `edited ${path} via candidate "${winner.id}" (${survivors.length}/${candidates.length} passed syntax + type checks${how})${rejectedNote}${tail}\n\n${confirmation}${delta ? `\n\n${delta}` : ''}`,
    ),
  };
}

const strReplaceSchema = z.strictObject({
  path: z.string(),
  old_str: z.string().min(1).describe('Exact unique text'),
  new_str: z.string(),
  alternatives: z
    .array(z.string())
    .max(3)
    .optional()
    .describe(
      'Alternative new_str values, tried after new_str; first passing syntax + type checks is written, type-error candidates never touch disk.',
    ),
});

/** Names models use for an edit's old and new text, mapped to old_str / new_str. */
const EDIT_KEY_ALIASES: Readonly<Record<string, string>> = {
  old_string: 'old_str',
  oldText: 'old_str',
  old_text: 'old_str',
  old: 'old_str',
  search: 'old_str',
  find: 'old_str',
  before: 'old_str',
  new_string: 'new_str',
  newText: 'new_str',
  new_text: 'new_str',
  new: 'new_str',
  replace: 'new_str',
  replacement: 'new_str',
  after: 'new_str',
};

export const strReplaceTool: Tool<typeof strReplaceSchema> = {
  name: 'str_replace',
  description:
    'Replace one exact, unique snippet. Type-error edits rejected pre-write. alternatives races replacements.',
  schema: strReplaceSchema,
  readOnly: false,
  normalize: (input) => {
    if (typeof input !== 'object' || input === null) return input;
    const raw = input as Record<string, unknown>;
    const inner =
      Array.isArray(raw.edits) && raw.edits[0] && typeof raw.edits[0] === 'object'
        ? (raw.edits[0] as Record<string, unknown>)
        : undefined;
    const source = inner ? { ...raw, ...inner } : raw;
    return Object.fromEntries(
      Object.entries(source)
        .filter(([k]) => k !== 'edits')
        .map(([k, v]) => [EDIT_KEY_ALIASES[k] ?? k, v]),
    );
  },
  run: async (input, ctx) => {
    const primary = { old_str: input.old_str, new_str: input.new_str };
    const alts = input.alternatives ?? [];
    if (!alts.length) return applyEdits(input.path, [primary], ctx);
    const result = await runCandidateTournament(
      input.path,
      [
        { id: 'primary', edits: [primary] },
        ...alts.map((new_str, i) => ({
          id: `alt-${String(i + 1)}`,
          edits: [{ old_str: input.old_str, new_str }],
        })),
      ],
      ctx,
    );
    return result.output;
  },
};

const multiSchema = z.strictObject({
  path: z.string(),
  edits: z.array(editSchema).min(1).max(60),
  candidates: z
    .array(z.array(editSchema).min(1).max(30))
    .max(3)
    .optional()
    .describe('Alternative edit sets'),
});

/** Build a record from key/value pairs without Object.fromEntries' any-typed overloads. */
function recordFrom(pairs: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of pairs) out[k] = v;
  return out;
}

/** Map an edit's key aliases to old_str/new_str, keeping its per-edit path when present. */
function normalizeEdit(e: unknown): unknown {
  if (typeof e !== 'object' || e === null) return e;
  const rec = e as Record<string, unknown>;
  return recordFrom(
    Object.entries(rec).map(([k, v]): [string, unknown] => [EDIT_KEY_ALIASES[k] ?? k, v]),
  );
}

export const multiEditTool: Tool<typeof multiSchema> = {
  name: 'multi_edit',
  description:
    'Apply str_replace edits atomically; per-edit path spans files. candidates races sets.',
  schema: multiSchema,
  readOnly: false,
  // Models repeat `path` inside each edit, or send files: [{path, edits}]: both normalize to
  // edits carrying their file's path, with the top-level path as the default. A per-edit path
  // equal to the top-level one is redundant and stripped (the hoisted single-file shape).
  normalize: (input) => {
    if (typeof input !== 'object' || input === null) return input;
    const raw = input as { path?: unknown; edits?: unknown; files?: unknown; candidates?: unknown };
    const stripRedundant = (edits: unknown[], topPath: unknown): unknown[] =>
      edits.map((e) => {
        if (typeof e !== 'object' || e === null) return e;
        const rec = e as Record<string, unknown>;
        if (rec.path !== topPath) return rec;
        return recordFrom(Object.entries(rec).filter(([k]) => k !== 'path'));
      });
    const aliasCandidateSet = (set: unknown): unknown =>
      Array.isArray(set)
        ? (set as unknown[]).map((e) => {
            if (typeof e !== 'object' || e === null) return e;
            const rec = e as Record<string, unknown>;
            return recordFrom(
              Object.entries(rec)
                .filter(([k]) => k !== 'path')
                .map(([k, v]): [string, unknown] => [EDIT_KEY_ALIASES[k] ?? k, v]),
            );
          })
        : set;
    const withCandidates = (base: Record<string, unknown>): Record<string, unknown> =>
      Array.isArray(raw.candidates)
        ? { ...base, candidates: raw.candidates.map(aliasCandidateSet) }
        : base;
    if (Array.isArray(raw.files)) {
      const edits: unknown[] = [];
      let firstPath: unknown;
      for (const f of raw.files) {
        if (typeof f !== 'object' || f === null) continue;
        const file = f as { path?: unknown; edits?: unknown };
        if (firstPath === undefined) firstPath = file.path;
        if (!Array.isArray(file.edits)) continue;
        for (const e of file.edits) {
          if (typeof e !== 'object' || e === null) {
            edits.push(e);
            continue;
          }
          const withPath = { ...(e as Record<string, unknown>) };
          if (withPath.path === undefined) withPath.path = file.path;
          edits.push(normalizeEdit(withPath));
        }
      }
      const path = raw.path ?? firstPath;
      return withCandidates({ path, edits: stripRedundant(edits, path) });
    }
    if (!Array.isArray(raw.edits)) return input;
    const edits = raw.edits.map(normalizeEdit);
    const firstPath = edits.find(
      (e): e is { path: string } =>
        typeof e === 'object' && e !== null && typeof (e as { path?: unknown }).path === 'string',
    )?.path;
    const path = raw.path ?? firstPath;
    return withCandidates({ ...raw, path, edits: stripRedundant(edits, path) });
  },
  run: async (input, ctx) => {
    const groups = new Map<string, z.infer<typeof editSchema>[]>();
    for (const e of input.edits) {
      const p = e.path ?? input.path;
      const g = groups.get(p);
      if (g) g.push(e);
      else groups.set(p, [e]);
    }
    if (groups.size > 1) {
      if (input.candidates?.length)
        return fail(
          'candidates race single-file edit sets; remove the per-edit paths or the candidates',
        );
      return applyMultiFileEdits(groups, ctx);
    }
    const alts = input.candidates ?? [];
    if (!alts.length) return applyEdits(input.path, input.edits, ctx);
    const result = await runCandidateTournament(
      input.path,
      [
        { id: 'primary', edits: input.edits },
        ...alts.map((edits, i) => ({ id: `alt-${String(i + 1)}`, edits })),
      ],
      ctx,
    );
    return result.output;
  },
};

const writeSchema = z.strictObject({ path: z.string(), content: z.string() });

export const writeFileTool: Tool<typeof writeSchema> = {
  name: 'write_file',
  description: `Create a file, or overwrite one under ${WRITE_MAX_LINES} lines; larger: str_replace/multi_edit. Type-error writes rejected.`,
  schema: writeSchema,
  readOnly: false,
  normalize: (input) => {
    if (typeof input !== 'object' || input === null) return input;
    const raw = input as Record<string, unknown>;
    const content =
      raw.content ?? raw.contents ?? raw.text ?? raw.code ?? raw.file_text ?? raw.body;
    if (content === undefined) return input;
    const rest = { ...raw };
    delete rest.contents;
    delete rest.text;
    delete rest.code;
    delete rest.file_text;
    delete rest.body;
    return { ...rest, content };
  },
  async run(input, ctx) {
    let abs: string;
    try {
      abs = await resolvePath(ctx, input.path, 'write');
    } catch (err) {
      return fail(err instanceof OmnexxError ? err.message : String(err));
    }
    if (ctx.contractGate) {
      const check = ctx.contractGate.validateEdit(input.path);
      if (!check.ok) return fail(check.error ?? 'write rejected by contract gate');
    }
    let before = '';
    let exists = false;
    try {
      const existing = await readFile(abs, 'utf8');
      before = existing;
      exists = true;
      if (existing.split('\n').length > WRITE_MAX_LINES) {
        return fail(
          `${input.path} has more than ${WRITE_MAX_LINES} lines; use str_replace or multi_edit instead of rewriting it`,
        );
      }
    } catch {
      // new file
    }
    // Repeated identical failure (same content, target unchanged): skip the syntax gate.
    const guard = repeatGuardState(ctx);
    const hash = argsHash(input.content);
    const fingerprint = exists ? fileFingerprint(before) : ABSENT_FINGERPRINT;
    const repeat = checkRepeat(guard, 'write_file', abs, hash, fingerprint, input.path);
    if (repeat) return fail(repeat.content);
    guard.fullRuns++;
    const syntaxCheck = await preWriteSyntaxCheck(ctx, abs, input.content);
    if (!syntaxCheck.ok) {
      recordRepeatFailure(guard, 'write_file', abs, hash, fingerprint, syntaxCheck.error, false);
      return fail(syntaxCheck.error);
    }
    // Whole-file writes are the highest-blast-radius mutation: net-new type errors reject
    // pre-disk (pre-existing errors never block; unresolved imports stay warnings).
    const diagGuard = await guardPreWriteDiagnostics(ctx, abs, before, input.content);
    if (diagGuard.blocking.length) {
      const rejection = renderWriteGuardRejection(
        input.path,
        input.content,
        diagGuard.blocking,
        diagGuard.warnings.length,
      );
      recordRepeatFailure(guard, 'write_file', abs, hash, fingerprint, rejection, false);
      return fail(rejection);
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, input.content);
    recordEdit(ctx, abs);
    const preflightRes = await runPreflight({
      root: ctx.jail.root,
      file: abs,
      before,
      after: input.content,
      operation: 'write_file',
      ctx,
    });
    const tail = preflightRes.tailNote ?? '';
    return ok(`wrote ${input.path} (${input.content.split('\n').length} lines)${tail}`);
  },
};

/** Note a successful edit: the file joins `edited`, and every edit (repeat ones too) is counted. */
export function recordEdit(ctx: ToolContext, abs: string): void {
  const rel = ctx.jail.relative(abs);
  ctx.edited.add(rel);
  ctx.onEdit?.(rel);
  // The file's state moved on: identical retries of previously failing edits deserve a fresh run.
  clearRepeatForFile(ctx.repeatGuard, abs);
}
