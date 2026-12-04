import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isSecretPath } from '../security/paths.js';
import { runPreflight } from '../verify/preflight.js';
import { walk } from './did-you-mean.js';
import { recordEdit } from './edit.js';
import { onHost, preWriteSyntaxCheck } from './post-edit.js';
import { planHeuristicRename } from './rename-heuristic.js';
import {
  findOccurrences,
  langOf,
  maskCode,
  prevSig,
  type MaskedText,
  type Occurrence,
} from './rename-mask.js';
import { isTsKeyword, renameTs, type TsRenamePlan } from './rename-ts.js';
import {
  IDENT_RE,
  type FileRenamePlan,
  type RenameOutcome,
  type RenamePlan,
  type SkippedRef,
} from './rename-types.js';
import { SKIP_DIRS } from './search.js';
import { TS_EXTENSIONS } from './ts-check.js';
import { hasRepoTypescript } from './ts-worker.js';
import { fail, ok, type Tool, type ToolContext, type ToolOutput } from './types.js';

/**
 * rename_symbol: rename a definition and every verified reference in one atomic call.
 * TypeScript/JavaScript renames are verified by the language service (findRenameLocations +
 * set-level diagnostics); other languages use conservative scope/import analysis. The full edit
 * set is computed and validated in memory first — any failure writes nothing, and a mid-commit
 * IO failure rolls back from the in-memory before-texts.
 */

const schema = z.strictObject({
  symbol: z.string().min(1).describe('Symbol to rename'),
  newName: z.string().min(1).describe('New name'),
  path: z.string().optional().describe('Definition file'),
});

const TS_TIMEOUT_MS = 20_000;
const MAX_SCAN_FILES = 3000;
const MAX_SCAN_BYTES = 1_000_000;
const MAX_RESULT_CHARS = 6000;

interface TsScanFile {
  rel: string;
  occurrences: Occurrence[];
  masked: MaskedText;
}

interface TsScan {
  files: Map<string, TsScanFile>;
  /** Absolute paths with at least one code occurrence (extra language-service roots). */
  candidates: string[];
  unverifiable: string[];
}

async function scanTsFiles(ctx: ToolContext, symbol: string): Promise<TsScan> {
  const root = ctx.jail.root;
  const all = (await walk(root))
    .filter((rel) => TS_EXTENSIONS.test(rel))
    .filter((rel) => !rel.split('/').some((seg) => SKIP_DIRS.has(seg)))
    .filter((rel) => !isSecretPath(rel));
  const files = new Map<string, TsScanFile>();
  const candidates: string[] = [];
  const unverifiable: string[] = [];
  for (const rel of all.slice(MAX_SCAN_FILES)) {
    const text = await readFile(join(root, rel), 'utf8').catch(() => undefined);
    if (text?.includes(symbol)) unverifiable.push(rel);
  }
  for (const rel of all.slice(0, MAX_SCAN_FILES)) {
    const abs = join(root, rel);
    const st = await stat(abs).catch(() => undefined);
    if (!st) continue;
    if (st.size > MAX_SCAN_BYTES) {
      const text = await readFile(abs, 'utf8').catch(() => undefined);
      if (text?.includes(symbol)) unverifiable.push(rel);
      continue;
    }
    const text = await readFile(abs, 'utf8').catch(() => undefined);
    if (!text?.includes(symbol)) continue;
    const masked = maskCode(text, 'ts');
    const occurrences = findOccurrences(text, masked, symbol);
    if (!occurrences.length) continue;
    files.set(rel, { rel, occurrences, masked });
    if (occurrences.some((o) => !o.maskedKind)) candidates.push(abs);
  }
  return { files, candidates, unverifiable };
}

/** Classify the occurrences the language service did not rename, and refuse uncovered files. */
function tsPlanToRenamePlan(ts: TsRenamePlan, scan: TsScan): RenameOutcome {
  const searched = new Set(ts.searchedFiles);
  const renamedByFile = new Map(ts.files.map((f) => [f.rel, new Set(f.renamedStarts ?? [])]));
  const skipped: SkippedRef[] = [];
  const uncovered: string[] = [];
  for (const file of scan.files.values()) {
    const renamed = renamedByFile.get(file.rel);
    for (const occ of file.occurrences) {
      if (renamed?.has(occ.start)) continue;
      if (occ.maskedKind) {
        skipped.push({
          file: file.rel,
          line: occ.line,
          reason:
            occ.maskedKind === 'comment'
              ? 'in comment'
              : occ.maskedKind === 'regex'
                ? 'in regex literal'
                : 'in string literal',
        });
        continue;
      }
      if (!searched.has(file.rel)) {
        if (!uncovered.includes(file.rel)) uncovered.push(file.rel);
        continue;
      }
      const prev = prevSig(file.masked.masked, occ.start);
      const isProperty =
        prev === '.' && !file.masked.masked.slice(0, occ.start).trimEnd().endsWith('...');
      skipped.push({
        file: file.rel,
        line: occ.line,
        reason: isProperty ? 'property access' : 'different binding',
      });
    }
  }
  if (uncovered.length) {
    return {
      kind: 'refused',
      reason:
        'the name also occurs in files outside the type-checked program; renaming could silently miss a reference',
      details: uncovered.slice(0, 10),
    };
  }
  skipped.sort((x, y) => (x.file === y.file ? x.line - y.line : x.file < y.file ? -1 : 1));
  return {
    kind: 'plan',
    engine: 'typescript',
    defFile: ts.def.file,
    defLine: ts.def.line,
    defKind: ts.def.kind,
    files: ts.files,
    skipped,
    checkedFiles: ts.checkedFiles,
  };
}

async function planRename(
  ctx: ToolContext,
  symbol: string,
  newName: string,
  pathScope?: string,
): Promise<RenameOutcome> {
  const root = ctx.jail.root;
  if (onHost(ctx) && hasRepoTypescript(root)) {
    const scan = await scanTsFiles(ctx, symbol);
    if (scan.unverifiable.length) {
      return {
        kind: 'refused',
        reason:
          'some files containing the name are too large or beyond the scan cap to verify; renaming could silently miss a reference',
        details: scan.unverifiable.slice(0, 10),
      };
    }
    const ts = await renameTs(
      root,
      {
        symbol,
        newName,
        ...(pathScope ? { path: pathScope } : {}),
        candidates: scan.candidates,
      },
      TS_TIMEOUT_MS,
    );
    if (ts) {
      // A TypeScript "missing" falls through: the definition may be Python/Go/Rust.
      if (ts.kind !== 'missing') {
        if (isTsKeyword(newName)) {
          return {
            kind: 'refused',
            reason: `'${newName}' is a TypeScript keyword`,
            details: [],
          };
        }
        if (ts.kind === 'plan') return tsPlanToRenamePlan(ts.plan, scan);
        return ts;
      }
    }
  }
  return planHeuristicRename(ctx, symbol, newName, pathScope);
}

type CommitResult = { ok: true; tails: string[] } | { ok: false; error: string };

async function commitPlan(ctx: ToolContext, plan: RenamePlan): Promise<CommitResult> {
  if (ctx.contractGate) {
    for (const f of plan.files) {
      const check = ctx.contractGate.validateEdit(f.rel);
      if (!check.ok) {
        return { ok: false, error: check.error ?? `edit rejected by contract gate: ${f.rel}` };
      }
    }
  }
  // TypeScript plans were already validated set-wide by the language service.
  if (plan.engine === 'heuristic') {
    for (const f of plan.files) {
      const check = await preWriteSyntaxCheck(ctx, f.abs, f.after);
      if (!check.ok) return { ok: false, error: check.error };
    }
  }
  for (const f of plan.files) {
    const now = await readFile(f.abs, 'utf8').catch(() => undefined);
    if (now !== f.before) {
      return {
        ok: false,
        error: `${f.rel} changed during the rename; nothing was written — retry`,
      };
    }
  }
  const written: FileRenamePlan[] = [];
  for (const f of plan.files) {
    try {
      await writeFile(f.abs, f.after);
      written.push(f);
    } catch (err) {
      const restored: string[] = [];
      const failedRestore: string[] = [];
      for (const w of written) {
        try {
          await writeFile(w.abs, w.before);
          restored.push(w.rel);
        } catch {
          failedRestore.push(w.rel);
        }
      }
      const base = `write failed for ${f.rel}: ${err instanceof Error ? err.message : String(err)}`;
      const rollback = failedRestore.length
        ? `rollback restored ${restored.length} file(s) but FAILED to restore: ${failedRestore.join(', ')} — those files still contain the new name`
        : `rolled back ${restored.length} file(s); nothing was renamed`;
      return { ok: false, error: `${base}; ${rollback}` };
    }
  }
  for (const f of plan.files) {
    recordEdit(ctx, f.abs);
  }
  const preResults = await Promise.all(
    plan.files.map((f) =>
      runPreflight({
        root: ctx.jail.root,
        file: f.abs,
        before: f.before,
        after: f.after,
        operation: 'rename_symbol',
        ctx,
      }),
    ),
  );
  const tails: string[] = [];
  for (let i = 0; i < plan.files.length; i++) {
    const f = plan.files[i];
    const pre = preResults[i];
    if (f && pre?.tailNote) tails.push(`${f.rel}: ${pre.tailNote}`);
  }
  return { ok: true, tails };
}

function renderPlan(plan: RenamePlan, symbol: string, newName: string, tails: string[]): string {
  const totalRefs = plan.files.reduce((n, f) => n + f.refCount, 0);
  const lines: string[] = [];
  lines.push(
    `renamed ${symbol} → ${newName} (${
      plan.engine === 'typescript'
        ? 'verified by the TypeScript language service'
        : 'verified by scope/import analysis'
    })`,
  );
  lines.push(`definition: ${plan.defFile}:${plan.defLine} (${plan.defKind})`);
  lines.push(`${totalRefs} reference(s) in ${plan.files.length} file(s):`);
  for (const f of plan.files.slice(0, 30)) {
    lines.push(`  ${f.rel}: ${f.refCount}${f.isDef ? ' (definition)' : ''}`);
  }
  if (plan.files.length > 30) lines.push(`  … and ${plan.files.length - 30} more file(s)`);
  if (plan.skipped.length) {
    lines.push(`left untouched (${plan.skipped.length}):`);
    for (const s of plan.skipped.slice(0, 20)) {
      lines.push(`  ${s.file}:${s.line} — ${s.reason}`);
    }
    if (plan.skipped.length > 20) lines.push(`  … and ${plan.skipped.length - 20} more`);
  }
  if (plan.engine === 'typescript') {
    lines.push(
      `validation: type-checked ${plan.checkedFiles ?? plan.files.length} file(s) with the full rename applied, no new errors`,
    );
  } else {
    const unchecked = plan.files.some((f) => {
      const lang = langOf(f.rel);
      return lang === 'go' || lang === 'rs';
    });
    lines.push(
      unchecked
        ? 'validation: syntax-checked every edited file where a checker is available (Go/Rust unchecked)'
        : 'validation: syntax-checked every edited file',
    );
  }
  lines.push(...tails);
  let out = lines.join('\n');
  if (out.length > MAX_RESULT_CHARS) out = `${out.slice(0, MAX_RESULT_CHARS)}\n… (truncated)`;
  return out;
}

function renderRefusal(outcome: Exclude<RenameOutcome, RenamePlan>, symbol: string): ToolOutput {
  switch (outcome.kind) {
    case 'missing':
      return fail(
        `no definition of '${symbol}' found${
          outcome.suggestions.length ? `; did you mean: ${outcome.suggestions.join(', ')}` : ''
        }`,
      );
    case 'ambiguous':
      return fail(
        `'${symbol}' has ${outcome.candidates.length} definitions; pass path to pick one:\n${outcome.candidates
          .map((c) => `  ${c.file}:${c.line}  ${c.text}`)
          .join('\n')}`,
      );
    case 'refused':
      return fail(
        `rename refused: ${outcome.reason}${
          outcome.details.length ? `\n${outcome.details.map((d) => `  ${d}`).join('\n')}` : ''
        }`,
      );
    case 'invalid':
      return fail(
        `rename would introduce ${outcome.diags.length} new error(s); nothing was written:\n${outcome.diags
          .slice(0, 10)
          .map((d) => `  ${d.file}:${d.line} ${d.code} ${d.message}`)
          .join('\n')}`,
      );
  }
}

export const renameSymbolTool: Tool<typeof schema> = {
  name: 'rename_symbol',
  description: 'Rename a symbol everywhere (definition + verified references), atomically.',
  schema,
  readOnly: false,
  async run(input, ctx) {
    const symbol = input.symbol.trim();
    const newName = input.newName.trim();
    if (!IDENT_RE.test(symbol)) return fail(`'${symbol}' is not an identifier`);
    if (!IDENT_RE.test(newName)) return fail(`'${newName}' is not a valid identifier`);
    if (symbol === newName) return fail(`'${symbol}' already has that name`);
    let pathScope: string | undefined;
    if (input.path) {
      try {
        ctx.jail.resolve(input.path, 'read');
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      pathScope = input.path.replace(/^\.\//, '').replace(/\/$/, '');
    }
    const outcome = await planRename(ctx, symbol, newName, pathScope);
    if (outcome.kind !== 'plan') return renderRefusal(outcome, symbol);
    const commit = await commitPlan(ctx, outcome);
    if (!commit.ok) return fail(commit.error);
    return ok(renderPlan(outcome, symbol, newName, commit.tails));
  },
};
