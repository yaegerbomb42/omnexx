import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { OmnexxError } from '../errors.js';
import { openError } from './did-you-mean.js';
import { missText } from './edit-recovery.js';
import { fuzzyReplace } from './fuzzy-match.js';
import { runPreflight } from '../verify/preflight.js';
import {
  diagnoseInMemory,
  invalidateDiagnosisCache,
  preWriteDiagnosticGuard,
  preWriteSyntaxCheck,
  renderAnchoredSnippet,
  renderEditDigest,
  renderGuardRejection,
  type EditSpanInfo,
} from './post-edit.js';
import { fail, ok, resolvePath, type Tool, type ToolContext, type ToolOutput } from './types.js';
import { trackerFor } from '../guard/stagnation.js';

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
/** Snippet lines shown when the formatter or a fuzzy re-indent changed the landed text. */
const DIGEST_SNIPPET_LINES = 5;

const editSchema = z.strictObject({ old_str: z.string().min(1), new_str: z.string() });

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
      /** 1-based line where the replacement starts in the text it was applied to. */
      spanStart: number;
      oldCount: number;
      newCount: number;
      reindented?: boolean;
    }
  | { error: string; miss?: true };

/** A span being tracked across sequential edits, in current-text coordinates. */
interface TrackedSpan extends EditSpanInfo {
  firstLine: string;
  reindented?: boolean;
}

function firstNonEmptyLine(text: string): string {
  return text.split('\n').find((l) => l.trim() !== '') ?? '';
}

/**
 * Record one applied edit into the span list: earlier spans below it shift by its
 * line delta, spans it replaced are marked overwritten, and its own original-file
 * span (`was*`) is derived from the deltas of edits that landed above it.
 */
function trackSpan(
  spans: TrackedSpan[],
  index: number,
  r: Extract<OneResult, { text: string }>,
  newStr: string,
): void {
  const delta = r.newCount - r.oldCount;
  let wasStart = r.spanStart;
  for (const s of spans) {
    if (s.start + Math.max(s.added, 1) <= r.spanStart) wasStart -= s.added - s.removed;
  }
  for (const s of spans) {
    if (s.overwrittenBy) continue;
    if (s.start >= r.spanStart + r.oldCount) {
      s.start += delta;
      s.end += delta;
    } else if (s.end >= r.spanStart) {
      s.overwrittenBy = index;
    }
  }
  spans.push({
    start: r.spanStart,
    end: r.spanStart + r.newCount - 1,
    wasStart,
    wasEnd: wasStart + r.oldCount - 1,
    added: r.newCount,
    removed: r.oldCount,
    ...(r.note ? { note: r.note } : {}),
    ...(r.reindented ? { reindented: true } : {}),
    firstLine: firstNonEmptyLine(newStr),
  });
}

/**
 * After a formatter/autofix pass rewrote the file, re-anchor each span by locating
 * its first new line near the expected position in the final text.
 */
function reanchorSpans(spans: TrackedSpan[], finalText: string): void {
  const lines = finalText.split('\n');
  for (const s of spans) {
    if (s.overwrittenBy || s.added === 0 || s.firstLine.trim() === '') continue;
    const target = s.firstLine.trim();
    const lo = Math.max(1, s.start - 20);
    const hi = Math.min(lines.length, s.start + 20);
    for (let ln = lo; ln <= hi; ln++) {
      if ((lines[ln - 1] ?? '').trim() === target) {
        s.end += ln - s.start;
        s.start = ln;
        break;
      }
    }
  }
}

/** Digest snippet: shown only when landed text differs from what the model sent. */
function digestSnippet(
  spans: readonly TrackedSpan[],
  finalText: string,
  appliedText: string,
): string | undefined {
  const changed = finalText !== appliedText || spans.some((s) => s.reindented);
  if (!changed) return undefined;
  const focus = spans.find((s) => !s.overwrittenBy)?.start ?? 1;
  return renderAnchoredSnippet(finalText, focus, DIGEST_SNIPPET_LINES);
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
    return {
      text: text.replace(e.old_str, () => e.new_str),
      spanStart: text.slice(0, matchIdx).split('\n').length,
      oldCount: e.old_str.split('\n').length,
      newCount: e.new_str.split('\n').length,
    };
  }
  if (n === 0) {
    const fuzzy = fuzzyReplace(text, e.old_str, e.new_str);
    if (fuzzy.found === 1) {
      const re = fuzzy.reindented ? ', new_str re-indented' : '';
      const note = `edit ${index} matched lines ${fuzzy.start}-${fuzzy.end} ignoring whitespace${re}`;

      // Build a verbatim-indent fallback candidate in case auto-reindentation skewed block structure.
      let altText: string | undefined;
      if (fuzzy.reindented) {
        const lines = text.split('\n');
        const beforeLines = lines.slice(0, fuzzy.start - 1);
        const afterLines = lines.slice(fuzzy.end);
        altText = [...beforeLines, e.new_str, ...afterLines].join('\n');
      }
      return {
        text: fuzzy.text,
        ...(altText ? { altText } : {}),
        note,
        spanStart: fuzzy.start,
        oldCount: fuzzy.end - fuzzy.start + 1,
        newCount: e.new_str.split('\n').length,
        ...(fuzzy.reindented ? { reindented: true } : {}),
      };
    }
    if (fuzzy.found === 0) return { error: missText(index, path, text, e.old_str), miss: true };
    return ambiguous(index, path, `${fuzzy.lines.length} times ignoring whitespace`, fuzzy.lines);
  }
  return ambiguous(index, path, `${n} times`, linesOf(text, e.old_str));
}

function ambiguous(
  index: number,
  path: string,
  count: string,
  lines: readonly number[],
): OneResult {
  const where = lines.length ? ` (at lines ${lines.join(', ')})` : '';
  return {
    error: `edit ${index}: old_str found ${count} in ${path}${where}; it must match exactly once: add a line before or after that only the one you mean has. No changes were written.`,
  };
}

/** Apply edits in order to an in-memory copy; nothing is written unless every edit applies and passes the syntax gate and the pre-write diagnostic guard. */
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
  const before = text;
  let altCandidate: string | null = null;
  const spans: TrackedSpan[] = [];

  for (const [i, e] of edits.entries()) {
    const r = applyOne(text, e, i + 1, path);
    if ('error' in r)
      return r.miss ? { content: r.error, isError: true, miss: true } : fail(r.error);
    if (r.altText !== undefined && edits.length === 1) {
      altCandidate = r.altText;
    }
    trackSpan(spans, i + 1, r, e.new_str);
    text = r.text;
  }

  let syntaxCheck = await preWriteSyntaxCheck(ctx, abs, text);

  // Micro-tournament: if fuzzy re-indentation failed the AST gate, test the verbatim-indent variant in memory.
  if (!syntaxCheck.ok && altCandidate !== null) {
    const altCheck = await preWriteSyntaxCheck(ctx, abs, altCandidate);
    if (altCheck.ok) {
      text = altCandidate;
      syntaxCheck = altCheck;
      const span = spans[0];
      if (span)
        span.note = `${span.note ? `${span.note}; ` : ''}selected verbatim-indent candidate via AST gate`;
    }
  }

  if (!syntaxCheck.ok) return fail(syntaxCheck.error);

  // Pre-write semantic guard: reject edits that introduce new type errors before disk is
  // touched. The verbatim-indent alternate gets the same tournament treatment as the syntax
  // gate above: if the primary candidate type-breaks but the alternate is clean, it wins.
  const guard = await preWriteDiagnosticGuard(ctx, abs, before, text);
  if (!guard.ok) {
    if (altCandidate === null) return fail(guard.error);
    const altGuard = await preWriteDiagnosticGuard(ctx, abs, before, altCandidate);
    if (!altGuard.ok) {
      return fail(
        renderGuardRejection(
          guard.diags,
          text,
          `(verbatim-indent variant also rejected: ${String(altGuard.diags.length)} new error(s))`,
        ),
      );
    }
    text = altCandidate;
    const span = spans[0];
    if (span)
      span.note = `${span.note ? `${span.note}; ` : ''}selected verbatim-indent candidate via diagnostic guard`;
  }

  await writeFile(abs, text);
  recordEdit(ctx, abs);
  const preflightRes = await runPreflight({
    root: ctx.jail.root,
    file: abs,
    before,
    after: text,
    operation: edits.length > 1 ? 'multi_edit' : 'str_replace',
    ctx,
  });
  const tail = preflightRes.tailNote ?? '';

  // Re-read post-formatter disk state so reported spans reflect formatted line numbers.
  const finalDiskText = await readFile(abs, 'utf8').catch(() => text);
  if (finalDiskText !== text) reanchorSpans(spans, finalDiskText);

  return ok(
    renderEditDigest(
      `edited ${path} (${edits.length} replacement${edits.length > 1 ? 's' : ''})`,
      spans,
      tail,
      digestSnippet(spans, finalDiskText, text),
    ),
  );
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
 * Filters out patch misses and <5ms AST syntax failures, scores survivors by net-new diagnostics
 * and fuzzy drift, and writes only the winning candidate atomically.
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

  interface ScoredCandidate {
    id: string;
    text: string;
    spans: TrackedSpan[];
    fuzzyCount: number;
    newDiagCount: number;
    diags: Awaited<ReturnType<typeof diagnoseInMemory>>;
    diffSize: number;
  }

  const survivors: ScoredCandidate[] = [];
  const errors: string[] = [];

  for (const cand of candidates) {
    let current = before;
    const spans: TrackedSpan[] = [];
    let fuzzyCount = 0;
    let failed = false;

    for (const [i, e] of cand.edits.entries()) {
      const r = applyOne(current, e, i + 1, path);
      if ('error' in r) {
        errors.push(`[${cand.id}] ${r.error}`);
        failed = true;
        break;
      }
      trackSpan(spans, i + 1, r, e.new_str);
      current = r.text;
      if (r.note) fuzzyCount++;
    }
    if (failed) continue;

    const syntax = await preWriteSyntaxCheck(ctx, abs, current);
    if (!syntax.ok) {
      errors.push(`[${cand.id}] ${syntax.error}`);
      continue;
    }

    const diags = await diagnoseInMemory(ctx, abs, before, current);
    survivors.push({
      id: cand.id,
      text: current,
      spans,
      fuzzyCount,
      newDiagCount: diags.length,
      diags,
      diffSize: Math.abs(current.length - before.length),
    });
  }

  if (survivors.length === 0) {
    const shown = errors.slice(0, 2);
    const rest = errors.slice(2).map((e) => (e.split('\n')[0] ?? '').slice(0, 120));
    return {
      winnerId: 'none',
      output: fail(
        `All ${candidates.length} edit candidates failed validation:\n${shown.join('\n---\n')}${
          rest.length ? `\n… +${rest.length} more:\n${rest.join('\n')}` : ''
        }`,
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
  // Guard-consistent: a tournament never writes a candidate that introduces new type errors,
  // even when it is the least-bad survivor. Disk stays byte-identical.
  if (winner.newDiagCount > 0) {
    return {
      winnerId: 'none',
      output: fail(
        renderGuardRejection(
          winner.diags,
          winner.text,
          `Best candidate "${winner.id}" still introduces new type errors; no candidate was written.`,
        ),
      ),
      evaluated: candidates.length,
    };
  }
  await writeFile(abs, winner.text);
  recordEdit(ctx, abs);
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
  if (finalDiskText !== winner.text) reanchorSpans(winner.spans, finalDiskText);

  return {
    winnerId: winner.id,
    evaluated: candidates.length,
    output: ok(
      renderEditDigest(
        `edited ${path} via candidate "${winner.id}" (${survivors.length}/${candidates.length} passed AST gate)`,
        winner.spans,
        tail,
        digestSnippet(winner.spans, finalDiskText, winner.text),
      ),
    ),
  };
}

const strReplaceSchema = z.strictObject({
  path: z.string(),
  old_str: z
    .string()
    .min(1)
    .describe('Text to replace; must occur once (whitespace/indent drift is tolerated)'),
  new_str: z.string(),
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
  description: 'Replace one exact, unique snippet in a file. Prefer this over rewriting files.',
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
  run: (input, ctx) => applyEdits(input.path, [input], ctx),
};

const multiSchema = z.strictObject({ path: z.string(), edits: z.array(editSchema).min(1).max(30) });

export const multiEditTool: Tool<typeof multiSchema> = {
  name: 'multi_edit',
  description: 'Apply several str_replace edits to one file atomically (all or nothing), in order.',
  schema: multiSchema,
  readOnly: false,
  // Models often repeat `path` inside each edit instead of once at the top: hoist it.
  normalize: (input) => {
    if (typeof input !== 'object' || input === null) return input;
    const i = input as { path?: unknown; edits?: unknown };
    if (!Array.isArray(i.edits)) return input;
    const inner = i.edits.find(
      (e): e is { path: string } =>
        typeof e === 'object' && e !== null && typeof (e as { path?: unknown }).path === 'string',
    );
    return {
      ...i,
      path: i.path ?? inner?.path,
      edits: i.edits.map((e: unknown) => {
        if (typeof e !== 'object' || e === null) return e;
        return Object.fromEntries(
          Object.entries(e)
            .filter(([k]) => k !== 'path')
            .map(([k, v]) => [EDIT_KEY_ALIASES[k] ?? k, v]),
        );
      }),
    };
  },
  run: (input, ctx) => applyEdits(input.path, input.edits, ctx),
};

const writeSchema = z.strictObject({ path: z.string(), content: z.string() });

export const writeFileTool: Tool<typeof writeSchema> = {
  name: 'write_file',
  description: `Create a new file (including when renaming, moving, or splitting modules), or overwrite a file shorter than ${WRITE_MAX_LINES} lines. To modify existing files with more than ${WRITE_MAX_LINES} lines, use str_replace or multi_edit.`,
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
    let existed = false;
    try {
      const existing = await readFile(abs, 'utf8');
      before = existing;
      existed = true;
      if (existing.split('\n').length > WRITE_MAX_LINES) {
        return fail(
          `${input.path} has more than ${WRITE_MAX_LINES} lines; use str_replace or multi_edit instead of rewriting it`,
        );
      }
    } catch {
      // new file
    }
    const syntaxCheck = await preWriteSyntaxCheck(ctx, abs, input.content);
    if (!syntaxCheck.ok) return fail(syntaxCheck.error);
    const guard = await preWriteDiagnosticGuard(ctx, abs, before, input.content, {
      isNewFile: !existed,
    });
    if (!guard.ok) return fail(guard.error);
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
    return ok(
      `wrote ${input.path} (${input.content.split('\n').length} lines, ${Buffer.byteLength(input.content, 'utf8')} bytes)${tail}`,
    );
  },
};

/** Note a successful edit: the file joins `edited`, and every edit (repeat ones too) is counted. */
export function recordEdit(ctx: ToolContext, abs: string): void {
  invalidateDiagnosisCache();
  const rel = ctx.jail.relative(abs);
  ctx.edited.add(rel);
  ctx.onEdit?.(rel);
  // Stagnation streaks: an edit is a state change — ok streaks reset, error streaks
  // count it (the same failure after edits is the edit→test loop the hint names).
  trackerFor(ctx).noteEdit();
}
