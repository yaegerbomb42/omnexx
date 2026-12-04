import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { OmnexxError } from '../errors.js';
import { runPreflight } from '../verify/preflight.js';
import { openError } from './did-you-mean.js';
import { recordEdit } from './edit.js';
import { planMovePy } from './move-py.js';
import { planMoveTs, TS_MOVE_EXTENSIONS } from './move-ts.js';
import type { MovePlan, MoveRequest, PlannedFile } from './move-types.js';
import { preWriteSyntaxCheck } from './post-edit.js';
import { fail, ok, resolvePath, type Tool } from './types.js';

/**
 * move_symbol: move a top-level symbol between files in one call. The language engines
 * (move-ts, move-py) compute the dependency closure, rewrite the import graph, and
 * validate the whole set in memory; this orchestrator then writes the set atomically
 * (all-or-nothing with rollback) and runs the usual post-edit preflight per file.
 * Anything the engines cannot prove refuses with a reason and writes nothing.
 */

const MAX_RESULT_CHARS = 4_000;

const schema = z.strictObject({
  symbol: z.string().min(1).describe('Top-level symbol to move'),
  from: z.string().describe('File defining it'),
  to: z.string().describe('Destination file (created if missing)'),
  shim: z.boolean().optional().describe('Keep a re-export in from'),
});

export interface CommitResult {
  ok: boolean;
  error?: string;
  /** Files whose rollback restore also failed (reported, never hidden). */
  rollbackFailures: string[];
}

/**
 * Write every planned file; on any failure restore the ones already written from their
 * in-memory before-texts (created files are removed). Writers are injectable for tests.
 */
export async function commitFiles(
  files: readonly PlannedFile[],
  write: (abs: string, text: string) => Promise<void> = async (abs, text) => {
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text);
  },
  remove: (abs: string) => Promise<void> = async (abs) => {
    await rm(abs, { force: true });
  },
): Promise<CommitResult> {
  const written: PlannedFile[] = [];
  for (const f of files) {
    try {
      await write(f.abs, f.after);
      written.push(f);
    } catch (err) {
      const rollbackFailures: string[] = [];
      for (const w of written.reverse()) {
        try {
          if (w.created) await remove(w.abs);
          else await write(w.abs, w.before);
        } catch {
          rollbackFailures.push(w.path);
        }
      }
      return {
        ok: false,
        error: `writing ${f.path} failed (${err instanceof Error ? err.message : String(err)}); rolled back ${String(written.length)} file${written.length === 1 ? '' : 's'}`,
        rollbackFailures,
      };
    }
  }
  return { ok: true, rollbackFailures: [] };
}

function renderResult(
  req: MoveRequest,
  plan: Extract<MovePlan, { ok: true }>,
  tails: readonly string[],
): string {
  const created = plan.files.some((f) => f.created);
  const lines = [
    `moved ${plan.kind} ${req.symbol}: ${req.from} → ${req.to}${created ? ' (created)' : ''}`,
  ];
  for (const f of plan.files) lines.push(`${f.path}: ${f.notes.join('; ')}`);
  lines.push(`validation: ${plan.validation}`);
  for (const t of tails) if (t.trim()) lines.push(t.trim());
  const text = lines.join('\n');
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS - 1)}…` : text;
}

export const moveSymbolTool: Tool<typeof schema> = {
  name: 'move_symbol',
  description:
    'Move a top-level symbol to another file: rewrites imports, validates the set, applies atomically (TS/JS, Python).',
  schema,
  readOnly: false,
  async run(input, ctx) {
    const symbol = input.symbol.trim();
    let fromAbs: string;
    let toAbs: string;
    try {
      fromAbs = await resolvePath(ctx, input.from, 'write');
      toAbs = await resolvePath(ctx, input.to, 'write');
    } catch (err) {
      return fail(err instanceof OmnexxError ? err.message : String(err));
    }
    const from = ctx.jail.relative(fromAbs);
    const to = ctx.jail.relative(toAbs);
    if (fromAbs === toAbs) return fail(`${symbol} is already in ${from}; nothing to move`);
    let sourceText: string;
    try {
      sourceText = await readFile(fromAbs, 'utf8');
    } catch (err) {
      return fail(await openError(ctx, input.from, err));
    }
    const targetText = await readFile(toAbs, 'utf8').catch(() => null);
    const req: MoveRequest = {
      symbol,
      from,
      to,
      fromAbs,
      toAbs,
      shim: input.shim ?? false,
    };
    const isTs = TS_MOVE_EXTENSIONS.test(fromAbs);
    const isPy = fromAbs.endsWith('.py');
    if (!isTs && !isPy)
      return fail(`move_symbol supports TS/JS and Python files; ${from} is neither`);
    if (isTs !== TS_MOVE_EXTENSIONS.test(toAbs) || isPy !== toAbs.endsWith('.py'))
      return fail(`move_symbol cannot move ${symbol} across languages (${from} → ${to})`);

    const plan = isTs
      ? await planMoveTs(ctx.jail.root, req, sourceText, targetText)
      : await planMovePy(ctx.jail.root, req, sourceText, targetText);
    if (!plan.ok) return fail(`move refused: ${plan.refusal}. Nothing was written.`);

    if (ctx.contractGate) {
      for (const f of plan.files) {
        const check = ctx.contractGate.validateEdit(f.path);
        if (!check.ok)
          return fail(
            `move refused: ${check.error ?? 'rejected by contract gate'}. Nothing was written.`,
          );
      }
    }
    for (const f of plan.files) {
      const syntax = await preWriteSyntaxCheck(ctx, f.abs, f.after);
      if (!syntax.ok) return fail(`move refused: ${syntax.error}`);
    }
    // TOCTOU: the plan is only valid against the texts it was computed from.
    for (const f of plan.files) {
      const now = await readFile(f.abs, 'utf8').catch(() => null);
      if (f.created ? now !== null : now !== f.before)
        return fail(`move refused: ${f.path} changed on disk during analysis; retry the move`);
    }

    const commit = await commitFiles(plan.files);
    if (!commit.ok) {
      const rollbackNote = commit.rollbackFailures.length
        ? ` Rollback also failed for: ${commit.rollbackFailures.join(', ')} — restore those by hand.`
        : '';
      return fail(`move failed: ${commit.error ?? 'write failed'}.${rollbackNote}`);
    }
    const tails: string[] = [];
    for (const f of plan.files) {
      recordEdit(ctx, f.abs);
      const preflight = await runPreflight({
        root: ctx.jail.root,
        file: f.abs,
        before: f.before,
        after: f.after,
        operation: 'move_symbol',
        ctx,
      });
      if (preflight.tailNote) tails.push(`${f.path}: ${preflight.tailNote.trim()}`);
    }
    return ok(renderResult(req, plan, tails));
  },
};
