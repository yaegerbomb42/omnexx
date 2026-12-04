import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { registerChild, unregisterChild } from '../core/process-registry.js';
import { runShell } from '../core/exec.js';
import { rangeHash } from './anchors.js';
import { checkTs, checkTsBatch, TS_EXTENSIONS, type Diag } from './ts-check.js';
import type { ToolContext } from './types.js';

interface TsParseDiag {
  start: number;
  code: number;
  messageText: string | { messageText: string };
}

interface TsCompiler {
  createSourceFile: (
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ) => {
    parseDiagnostics: readonly TsParseDiag[];
    getLineAndCharacterOfPosition: (pos: number) => { line: number; character: number };
  };
  ScriptTarget: { Latest: number };
  ScriptKind?: {
    JS: number;
    JSX: number;
    TS: number;
    TSX: number;
  };
  flattenDiagnosticMessageText: (diag: string | { messageText: string }, sep: string) => string;
}

const tsCacheByRoot = new Map<string, TsCompiler | null>();
let fallbackTs: TsCompiler | null | undefined;

function getTs(root: string): TsCompiler | null {
  const cached = tsCacheByRoot.get(root);
  if (cached !== undefined) return cached;
  try {
    const req = createRequire(join(root, 'package.json'));
    const ts = req('typescript') as TsCompiler;
    tsCacheByRoot.set(root, ts);
    return ts;
  } catch {
    if (fallbackTs === undefined) {
      try {
        fallbackTs = createRequire(import.meta.url)('typescript') as TsCompiler;
      } catch {
        fallbackTs = null;
      }
    }
    tsCacheByRoot.set(root, fallbackTs);
    return fallbackTs;
  }
}

function scriptKindFor(ts: TsCompiler, abs: string): number | undefined {
  if (!ts.ScriptKind) return undefined;
  const ext = extname(abs).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Render a 20-line anchored snippet centered around `focusLine` (1-based).
 * When `errorMarker` is provided, annotates the offending line with `>` and an inline column pointer.
 */
export function renderAnchoredSnippet(
  text: string,
  focusLine: number,
  windowLines = 20,
  errorMarker?: { column?: number; message?: string },
): string {
  const lines = text.split('\n');
  const total = lines.length;
  const clampedFocus = Math.max(1, Math.min(focusLine, total));
  const half = Math.floor(windowLines / 2);
  let start = Math.max(1, clampedFocus - half);
  const end = Math.min(total, start + windowLines - 1);
  if (end - start + 1 < windowLines) {
    start = Math.max(1, end - windowLines + 1);
  }

  const out: string[] = [];
  for (let ln = start; ln <= end; ln++) {
    const raw = lines[ln - 1] ?? '';
    const isFocus = errorMarker !== undefined && ln === clampedFocus;
    const prefix = isFocus ? '>' : ' ';
    out.push(`${prefix}${String(ln).padStart(5)} | ${raw}`);
    if (isFocus && errorMarker.message) {
      const col = Math.max(1, errorMarker.column ?? 1);
      const caretPad = ' '.repeat(Math.min(col - 1, 100));
      out.push(`       | ${caretPad}^── ${errorMarker.message}`);
    }
  }
  return out.join('\n');
}

/** Changed regions shown in an edit confirmation before the rest are counted. */
const MAX_CONFIRM_HUNKS = 8;
/** Added lines shown per region before the middle is counted. */
const MAX_CONFIRM_LINES = 6;
/** Hard character budget for the whole confirmation body. */
export const MAX_CONFIRM_CHARS = 1_200;
/** A confirmed line longer than this is clipped; `read` has it whole. */
const MAX_CONFIRM_LINE_CHARS = 160;
/** LCS table ceiling for the diff middle; past it the middle is one region. */
const MAX_DIFF_CELLS = 250_000;
/** Unchanged lines a changed region may span and still count as one region. */
const HUNK_GAP = 2;

interface EditHunk {
  /** First changed line in the after text (1-based); for a pure deletion, the line now at the gap. */
  start: number;
  /** Last changed line in the after text; `start - 1` for a pure deletion. */
  end: number;
  added: { line: number; text: string }[];
  removed: number;
}

/** Line diff of the trimmed middles: hunks of removed/added lines, gaps ≤ HUNK_GAP merged. */
function diffHunks(before: readonly string[], after: readonly string[]): EditHunk[] {
  let pre = 0;
  while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre++;
  let suf = 0;
  while (
    suf < before.length - pre &&
    suf < after.length - pre &&
    before[before.length - 1 - suf] === after[after.length - 1 - suf]
  )
    suf++;
  const bMid = before.slice(pre, before.length - suf);
  const aMid = after.slice(pre, after.length - suf);
  if (bMid.length === 0 && aMid.length === 0) return [];
  if (bMid.length * aMid.length > MAX_DIFF_CELLS)
    return [
      {
        start: pre + 1,
        end: pre + aMid.length,
        added: aMid.map((text, k) => ({ line: pre + k + 1, text })),
        removed: bMid.length,
      },
    ];

  // LCS lengths over the middles, then backtrack into equal/remove/add ops.
  const dp: number[][] = Array.from({ length: bMid.length + 1 }, () =>
    new Array<number>(aMid.length + 1).fill(0),
  );
  const at = (i: number, j: number): number => dp[i]?.[j] ?? 0;
  for (let i = bMid.length - 1; i >= 0; i--) {
    const row = dp[i];
    if (!row) continue;
    for (let j = aMid.length - 1; j >= 0; j--)
      row[j] = bMid[i] === aMid[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  }
  interface Op {
    kind: 'eq' | 'del' | 'add';
    afterLine: number;
    text: string;
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < bMid.length && j < aMid.length) {
    if (bMid[i] === aMid[j]) {
      ops.push({ kind: 'eq', afterLine: pre + j + 1, text: '' });
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      ops.push({ kind: 'del', afterLine: pre + j + 1, text: '' });
      i++;
    } else {
      ops.push({ kind: 'add', afterLine: pre + j + 1, text: aMid[j] ?? '' });
      j++;
    }
  }
  while (i < bMid.length) {
    ops.push({ kind: 'del', afterLine: pre + j + 1, text: '' });
    i++;
  }
  while (j < aMid.length) {
    ops.push({ kind: 'add', afterLine: pre + j + 1, text: aMid[j] ?? '' });
    j++;
  }

  const hunks: EditHunk[] = [];
  let cur: EditHunk | undefined;
  let gap = 0;
  for (const op of ops) {
    if (op.kind === 'eq') {
      if (cur) gap++;
      continue;
    }
    if (!cur || gap > HUNK_GAP) {
      cur = { start: op.afterLine, end: op.afterLine - 1, added: [], removed: 0 };
      hunks.push(cur);
    }
    gap = 0;
    if (op.kind === 'add') {
      cur.added.push({ line: op.afterLine, text: op.text });
      cur.end = op.afterLine;
    } else cur.removed++;
  }
  return hunks;
}

const clipConfirmLine = (l: string): string =>
  l.length > MAX_CONFIRM_LINE_CHARS
    ? `${l.slice(0, MAX_CONFIRM_LINE_CHARS)}… [${l.length} chars]`
    : l;

/**
 * What an edit actually changed on disk, minimally: per changed region its after-span, line
 * counts, the `replace_lines` hash for the new span, and the added lines (capped). Unchanged
 * context the model already read is not re-sent; formatter adjustments appear as their own
 * regions. Anything past the caps is counted, and `read` recovers it in one call.
 */
export function renderEditConfirmation(before: string, after: string): string {
  const afterLines = after.split('\n');
  const hunks = diffHunks(before.split('\n'), afterLines);
  if (hunks.length === 0) return 'no textual change on disk (formatter normalized it back)';
  const out: string[] = [];
  let omittedLines = 0;
  let chars = 0;
  for (const h of hunks.slice(0, MAX_CONFIRM_HUNKS)) {
    if (h.added.length === 0) {
      const at = h.start > afterLines.length ? 'at end of file' : `before line ${String(h.start)}`;
      const header = `deleted ${String(h.removed)} line${h.removed === 1 ? '' : 's'} ${at}`;
      out.push(header);
      chars += header.length + 1;
      continue;
    }
    const header = `lines ${String(h.start)}-${String(h.end)} (+${String(h.added.length)}/-${String(h.removed)}) hash ${rangeHash(afterLines, h.start, h.end)}`;
    out.push(header);
    chars += header.length + 1;
    const shown: { rendered: string; stands: number }[] =
      h.added.length <= MAX_CONFIRM_LINES
        ? h.added.map((a) => ({
            rendered: `  ${String(a.line).padStart(5)} | ${clipConfirmLine(a.text)}`,
            stands: 1,
          }))
        : [
            ...h.added.slice(0, 3).map((a) => ({
              rendered: `  ${String(a.line).padStart(5)} | ${clipConfirmLine(a.text)}`,
              stands: 1,
            })),
            {
              rendered: `  … +${String(h.added.length - 4)} more added lines`,
              stands: h.added.length - 4,
            },
            {
              rendered: `  ${String(h.added[h.added.length - 1]?.line ?? h.end).padStart(5)} | ${clipConfirmLine(h.added[h.added.length - 1]?.text ?? '')}`,
              stands: 1,
            },
          ];
    for (const s of shown) {
      if (chars + s.rendered.length + 1 <= MAX_CONFIRM_CHARS) {
        out.push(s.rendered);
        chars += s.rendered.length + 1;
      } else omittedLines += s.stands;
    }
  }
  const moreHunks = hunks.length - Math.min(hunks.length, MAX_CONFIRM_HUNKS);
  if (moreHunks > 0)
    out.push(`… +${String(moreHunks)} more changed regions (read the file to see them)`);
  if (omittedLines > 0)
    out.push(`… +${String(omittedLines)} more changed lines (read the file to see them)`);
  return out.join('\n');
}

/**
 * Persistent background Python AST worker so `.py` syntax gates execute in ~0.8ms
 * via stdio JSON-RPC instead of paying 50ms+ process startup per edit.
 */
const PY_DAEMON_SCRIPT = String.raw`import ast, json, sys
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        req = json.loads(raw)
        compile(req.get("src", ""), req.get("path", "<memory>"), "exec", ast.PyCF_ONLY_AST)
        sys.stdout.write('{"ok":true}\n')
    except SyntaxError as e:
        sys.stdout.write(json.dumps({
            "ok": False,
            "line": e.lineno or 1,
            "col": e.offset or 1,
            "msg": e.msg or "invalid syntax"
        }) + "\n")
    except Exception as e:
        sys.stdout.write(json.dumps({"ok": True}) + "\n")
    sys.stdout.flush()
`;

class PythonAstDaemon {
  private proc: ChildProcess | null = null;
  private buffer = '';
  private pending:
    ((res: { ok: boolean; line?: number; col?: number; msg?: string }) => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  check(
    abs: string,
    text: string,
    timeoutMs = 250,
  ): Promise<{ ok: boolean; line?: number; col?: number; msg?: string }> {
    const next = this.queue.then(
      () => this.runOnce(abs, text, timeoutMs),
      () => this.runOnce(abs, text, timeoutMs),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  private ensureWorker(): ChildProcess | null {
    if (this.proc?.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    try {
      const p = spawn('python3', ['-u', '-c', PY_DAEMON_SCRIPT], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      p.unref();
      if (p.pid !== undefined)
        // Not detached: it shares the supervisor's group, so register pgid = pid and the
        // group kill falls through to a direct kill of the daemon itself.
        registerChild({
          pid: p.pid,
          pgid: p.pid,
          kind: 'daemon',
          command: 'python3 (post-edit AST daemon)',
          startedAt: Date.now(),
        });
      p.stdout.on('data', (chunk: Buffer) => {
        this.buffer += chunk.toString('utf8');
        const nl = this.buffer.indexOf('\n');
        if (nl >= 0) {
          const line = this.buffer.slice(0, nl);
          this.buffer = this.buffer.slice(nl + 1);
          const cb = this.pending;
          this.pending = null;
          if (cb) {
            try {
              cb(JSON.parse(line) as { ok: boolean; line?: number; col?: number; msg?: string });
            } catch {
              cb({ ok: true });
            }
          }
        }
      });
      const reset = () => {
        if (this.proc === p) this.proc = null;
        if (p.pid !== undefined) unregisterChild(p.pid);
        const cb = this.pending;
        this.pending = null;
        if (cb) cb({ ok: true });
      };
      p.once('exit', reset);
      p.once('error', reset);
      this.proc = p;
      return p;
    } catch {
      return null;
    }
  }

  private runOnce(
    abs: string,
    text: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; line?: number; col?: number; msg?: string }> {
    const worker = this.ensureWorker();
    const workerStdin = worker?.stdin;
    if (!worker || !workerStdin) return Promise.resolve({ ok: true });

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending = null;
        try {
          worker.kill('SIGKILL');
        } catch {
          // ignore
        }
        this.proc = null;
        resolve({ ok: true });
      }, timeoutMs);

      this.pending = (res) => {
        clearTimeout(timer);
        resolve(res);
      };

      workerStdin.write(`${JSON.stringify({ path: abs, src: text })}\n`);
    });
  }
}

const pyDaemon = new PythonAstDaemon();

/**
 * Pre-write syntax gate (<5ms): checks AST/parse validity in memory before disk mutation.
 * Returns a 20-line anchored echo snippet on failure so the agent can self-correct without `read_file`.
 */
export async function preWriteSyntaxCheck(
  ctx: ToolContext,
  abs: string,
  text: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!onHost(ctx)) return { ok: true };
  const root = ctx.jail.root;
  const ext = extname(abs).toLowerCase();

  // 1. TypeScript / JavaScript in-memory parser (~0.4-1.8ms with setParentNodes = false)
  if (TS_EXTENSIONS.test(abs)) {
    const ts = getTs(root);
    if (!ts) return { ok: true };
    try {
      const sf = ts.createSourceFile(
        abs,
        text,
        ts.ScriptTarget.Latest,
        false,
        scriptKindFor(ts, abs),
      );
      const err = sf.parseDiagnostics[0];
      if (err) {
        const { line, character } = sf.getLineAndCharacterOfPosition(err.start);
        const line1 = line + 1;
        const col1 = character + 1;
        const msg = ts.flattenDiagnosticMessageText(err.messageText, ' ');
        const snippet = renderAnchoredSnippet(text, line1, 20, {
          column: col1,
          message: `TS${String(err.code)} ${msg}`,
        });
        return {
          ok: false,
          error: `Syntax error in proposed edit at line ${String(line1)}, col ${String(col1)}: TS${String(err.code)} ${msg}. Mutation discarded without writing to disk.\n\n${snippet}`,
        };
      }
    } catch {
      return { ok: true };
    }
    return { ok: true };
  }

  // 2. Python in-memory AST daemon (~0.5-1.4ms over persistent stdio pipe)
  if (ext === '.py' || ext === '.pyi') {
    const res = await pyDaemon.check(abs, text, 300);
    if (!res.ok) {
      const line1 = res.line ?? 1;
      const col1 = res.col ?? 1;
      const msg = res.msg ?? 'invalid syntax';
      const snippet = renderAnchoredSnippet(text, line1, 20, {
        column: col1,
        message: `SyntaxError: ${msg}`,
      });
      return {
        ok: false,
        error: `Syntax error in proposed edit at line ${String(line1)}: ⚠ line ${String(line1)}: SyntaxError ${msg}. Mutation discarded without writing to disk.\n\n${snippet}`,
      };
    }
    return { ok: true };
  }

  // 3. JSON in-memory syntax gate (<0.2ms)
  if (ext === '.json') {
    try {
      JSON.parse(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const posMatch = /position\s+(\d+)/i.exec(msg);
      let line1 = 1;
      let col1 = 1;
      if (posMatch?.[1]) {
        const offset = Number(posMatch[1]);
        const head = text.slice(0, offset);
        const parts = head.split('\n');
        line1 = parts.length;
        col1 = (parts[parts.length - 1]?.length ?? 0) + 1;
      }
      const snippet = renderAnchoredSnippet(text, line1, 20, {
        column: col1,
        message: `JSONError: ${msg}`,
      });
      return {
        ok: false,
        error: `Syntax error in proposed edit at line ${String(line1)}: ${msg}. Mutation discarded without writing to disk.\n\n${snippet}`,
      };
    }
  }

  return { ok: true };
}

/** A formatter that takes longer than this is abandoned; the edit stands unformatted. */
export const FORMAT_TIMEOUT_MS = 2_000;
/** Diagnostics slower than this are skipped silently. */
export const DIAG_TIMEOUT_MS = 1_500;
/** At most this many new problems are listed in an edit result. */
const MAX_DIAGS = 3;
const MAX_DIAG_CHARS = 160;

const PRETTIER_EXT = /\.(?:[cm]?[jt]sx?|json|css|scss|less|md|ya?ml|html|vue)$/;
const PRETTIER_CONFIGS = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.prettierrc.json5',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.toml',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
];

export interface PostEditOptions {
  formatTimeoutMs?: number;
  diagTimeoutMs?: number;
  /** Skip the disk-mutating formatter: a caller (e.g. preflight) already formatted in memory. */
  skipFormat?: boolean;
}

/** Formatter and checks run repo code on the host: only when tools run on the host, not in a sandbox. */
export function onHost(ctx: ToolContext): boolean {
  return ctx.exec === undefined || ctx.exec === runShell;
}

function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env: Record<string, string>,
  input?: string,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd, timeout: timeoutMs, env }, (err, _out, stderr) => {
      resolve({ ok: !err, stderr });
    });
    child.on('error', () => {
      resolve({ ok: false, stderr: '' });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

function hasPrettierConfig(root: string): boolean {
  if (PRETTIER_CONFIGS.some((f) => existsSync(join(root, f)))) return true;
  try {
    return 'prettier' in (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as object);
  } catch {
    return false;
  }
}

function hasRuffConfig(root: string): boolean {
  if (existsSync(join(root, 'ruff.toml')) || existsSync(join(root, '.ruff.toml'))) return true;
  try {
    return readFileSync(join(root, 'pyproject.toml'), 'utf8').includes('[tool.ruff');
  } catch {
    return false;
  }
}

/** The project's formatter for this file, if one is configured: [command, args]. */
export function formatterFor(root: string, abs: string): [string, string[]] | undefined {
  const prettier = join(root, 'node_modules', '.bin', 'prettier');
  if (PRETTIER_EXT.test(abs) && existsSync(prettier) && hasPrettierConfig(root))
    return [prettier, ['--write', '--log-level=warn', abs]];
  if (extname(abs) === '.py' && hasRuffConfig(root)) return ['ruff', ['format', '--quiet', abs]];
  if (extname(abs) === '.go') return ['gofmt', ['-w', abs]];
  return undefined;
}

async function pythonSyntax(abs: string, text: string, ms: number): Promise<Diag[]> {
  const res = await pyDaemon.check(abs, text, ms);
  if (res.ok) return [];
  return [{ line: res.line ?? 1, code: 'SyntaxError', message: res.msg ?? 'invalid syntax' }];
}

const key = (d: Diag): string => `${d.file ?? ''}:${d.code}:${d.message}`;

/** The problems in `after` that `before` did not have (by code and message). */
export function newDiags(before: readonly Diag[], after: readonly Diag[]): Diag[] {
  const seen = new Map<string, number>();
  for (const d of before) seen.set(key(d), (seen.get(key(d)) ?? 0) + 1);
  return after.filter((d) => {
    const n = seen.get(key(d)) ?? 0;
    if (n > 0) seen.set(key(d), n - 1);
    return n === 0;
  });
}

export function renderDiags(diags: readonly Diag[]): string {
  if (!diags.length) return '';
  const rows = diags.slice(0, MAX_DIAGS).map((d) => {
    const loc = d.file ? `${d.file}:${String(d.line)}` : `line ${String(d.line)}`;
    const row = `⚠ ${loc}: ${d.code} ${d.message}`;
    return row.length > MAX_DIAG_CHARS ? `${row.slice(0, MAX_DIAG_CHARS - 1)}…` : row;
  });
  const more = diags.length > MAX_DIAGS ? `\n(+${String(diags.length - MAX_DIAGS)} more)` : '';
  return `\n${rows.join('\n')}${more}`;
}

async function diagnose(
  root: string,
  abs: string,
  before: string,
  after: string,
  ms: number,
): Promise<Diag[]> {
  if (TS_EXTENSIONS.test(abs)) {
    const pair = await checkTs(root, abs, before, after, ms);
    return pair ? newDiags(pair.before, pair.after) : [];
  }
  if (extname(abs) !== '.py') return [];
  const a = await pythonSyntax(abs, after, ms);
  if (!a.length) return [];
  return newDiags(await pythonSyntax(abs, before, ms), a);
}

/** In-memory diagnostic comparison for candidate tournament scoring before disk writes. */
export async function diagnoseInMemory(
  ctx: ToolContext,
  abs: string,
  before: string,
  after: string,
  timeoutMs = DIAG_TIMEOUT_MS,
): Promise<Diag[]> {
  if (!onHost(ctx)) return [];
  return diagnose(ctx.jail.root, abs, before, after, timeoutMs);
}

/**
 * Module-resolution diagnostics: legitimate mid-refactor states (the referenced module lands in a
 * later edit), so they warn after the write via preflight instead of blocking it.
 */
const NON_BLOCKING_DIAG_CODES: ReadonlySet<string> = new Set(['TS2307', 'TS7016', 'TS2792']);

/** Fix directions for the diagnostics an edit most often introduces; anything else gets the generic line. */
const DIAG_FIX_HINTS: Readonly<Record<string, string>> = {
  TS2304: 'the name is not defined here — check spelling, or add the missing import/declaration',
  TS2552: 'the name is not defined here — check spelling, or add the missing import/declaration',
  TS2322: 'the assigned value does not match the declared type — align one side',
  TS2345: 'an argument does not match the parameter type — check the call against the signature',
  TS2554: 'wrong number of arguments — check the callee signature',
  TS2339: 'the property does not exist on that type — check the name or the type shape',
  TS7006: 'implicit any — annotate the parameter type',
  TS18048: 'possibly undefined — guard or narrow before use',
  TS2532: 'possibly undefined — guard or narrow before use',
  TS2367: 'the comparison can never hold — check the operand types',
  TS2353: 'object literal has an unknown property — remove it or extend the type',
  TS2741: 'a required property is missing — add it',
  TS2739: 'required properties are missing — add them',
  TS1005: 'syntax shape is off at this point — check brackets/commas around it',
};

const MAX_GUARD_DIAGS = 5;

export interface PreWriteGuard {
  /** Net-new diagnostics in the edited file itself: the patch must not reach disk. */
  blocking: Diag[];
  /** Net-new diagnostics that do not block (reverse importers, module resolution); preflight surfaces them after the write, as before. */
  warnings: Diag[];
}

/**
 * Pre-write diagnostic guard: compare the candidate text against the current file in memory and
 * split net-new diagnostics into blocking (in the edited file) and warnings. Reverse-importer
 * breakage never blocks — renaming an export is a legitimate first step whose call sites are
 * fixed by later edits. Fails open (nothing blocking) whenever the checker cannot run or times
 * out, preserving the previous write-then-warn behavior.
 */
export async function guardPreWriteDiagnostics(
  ctx: ToolContext,
  abs: string,
  before: string,
  after: string,
  timeoutMs = DIAG_TIMEOUT_MS,
): Promise<PreWriteGuard> {
  const diags = await diagnoseInMemory(ctx, abs, before, after, timeoutMs);
  const blocking = diags.filter(isBlockingDiag);
  const warnings = diags.filter((d) => !blocking.includes(d));
  return { blocking, warnings };
}

/**
 * A diagnostic blocks a write only when it is a net-new type error in the written file itself:
 * breakage in importing files and module-resolution errors stay warnings (normal mid-task).
 */
export function isBlockingDiag(d: Diag): boolean {
  return d.file === undefined && !NON_BLOCKING_DIAG_CODES.has(d.code);
}

/** One blocking diagnostic as `line L: TSxxxx message — fix direction`. */
function guardDiagRow(d: Diag): string {
  const hint = DIAG_FIX_HINTS[d.code] ?? 'adjust the edit at this line';
  const row = `line ${String(d.line)}: ${d.code} ${d.message} — ${hint}`;
  return row.length > MAX_DIAG_CHARS ? `${row.slice(0, MAX_DIAG_CHARS - 1)}…` : row;
}

/** Blocking diagnostics with fix directions, capped (no snippet: tournaments aggregate several). */
export function renderBlockingDiags(blocking: readonly Diag[]): string {
  const rows = blocking.slice(0, MAX_GUARD_DIAGS).map(guardDiagRow);
  const more =
    blocking.length > MAX_GUARD_DIAGS
      ? `\n(+${String(blocking.length - MAX_GUARD_DIAGS)} more)`
      : '';
  return `${rows.join('\n')}${more}`;
}

/**
 * The rejection a tool returns instead of writing: what broke, where, and how to fix it, with the
 * offending lines shown — the model can repair the edit in the same turn, no re-read or verify
 * round-trip needed.
 */
export function renderGuardRejection(
  path: string,
  blocking: readonly Diag[],
  after: string,
): string {
  const first = blocking[0];
  const snippet = first ? renderAnchoredSnippet(after, first.line, 7) : '';
  return (
    `edit rejected before writing: it introduces ${String(blocking.length)} new type error${blocking.length > 1 ? 's' : ''} in ${path}. ` +
    `The file on disk is unchanged. Fix the edit and re-issue it:\n${renderBlockingDiags(blocking)}\n\n${snippet}`
  );
}

/** Total chars one write-guard rejection may return, snippet included. */
export const MAX_GUARD_CHARS = 2_000;
const WRITE_GUARD_SNIPPET_LINES = 11;
const WRITE_GUARD_LINE_CHARS = 200;
const WRITE_GUARD_MAX_DIAGS = 3;

/** Short repair direction for the type errors a write most often introduces. */
const WRITE_FIX_HINTS: Readonly<Record<string, string>> = {
  TS2322: 'make the value match the declared type, or change the annotation',
  TS2345: 'make the argument match the parameter type',
  TS2339: 'the property does not exist on that type — check the name or extend the type',
  TS2304: 'define or import this name before use',
  TS2551: 'check the spelling — the message suggests a close name',
  TS2554: 'match the number of arguments the callee expects',
  TS7006: 'add a type annotation (implicit any)',
  TS18048: 'guard against undefined before use',
  TS18047: 'guard against null before use',
  TS2349: 'this value is not callable — check what it holds',
  TS2352: 'the conversion is not allowed — convert through a compatible type',
  TS2367: 'the compared types never overlap — check the comparison',
  TS2741: 'add the missing required property',
  TS2739: 'add the missing required properties',
  TS2740: 'add the missing required properties',
  TS2559: 'the object has no properties in common with the target type',
  TS2344: 'make the type argument satisfy its constraint',
  TS7053: 'indexing needs an index signature or a narrower key type',
};

/**
 * The rejection write_file returns instead of writing: the whole-file overwrite never lands, so
 * the header says nothing was written and the rows carry fix directions plus an anchored snippet
 * at the first error. Hard-capped at MAX_GUARD_CHARS.
 */
export function renderWriteGuardRejection(
  label: string,
  after: string,
  blocking: readonly Diag[],
  warnings: number,
): string {
  const n = blocking.length;
  const rows = blocking.slice(0, WRITE_GUARD_MAX_DIAGS).map((d) => {
    const hint = WRITE_FIX_HINTS[d.code] ?? 'fix this type error';
    const row = `✗ line ${String(d.line)}: ${d.code} ${d.message} — fix: ${hint}`;
    return row.length > WRITE_GUARD_LINE_CHARS
      ? `${row.slice(0, WRITE_GUARD_LINE_CHARS - 1)}…`
      : row;
  });
  const more = n > WRITE_GUARD_MAX_DIAGS ? `\n(+${String(n - WRITE_GUARD_MAX_DIAGS)} more)` : '';
  const warnNote = warnings
    ? `\n(${String(warnings)} further warning(s) — unresolved imports or importer breakage — do not block.)`
    : '';
  const first = blocking[0];
  const snippet = first
    ? `\n\n${renderAnchoredSnippet(after, Math.max(1, first.line), WRITE_GUARD_SNIPPET_LINES, {
        message: `${first.code} ${first.message}`,
      })
        .split('\n')
        .map((l) =>
          l.length > WRITE_GUARD_LINE_CHARS ? `${l.slice(0, WRITE_GUARD_LINE_CHARS - 1)}…` : l,
        )
        .join('\n')}`
    : '';
  const text =
    `write rejected: the proposed content for ${label} introduces ${String(n)} type error${n === 1 ? '' : 's'} ` +
    `the current file does not have. Nothing was written — the file on disk is unchanged. ` +
    `Fix and retry write_file:\n${rows.join('\n')}${more}${warnNote}${snippet}`;
  return text.length > MAX_GUARD_CHARS ? `${text.slice(0, MAX_GUARD_CHARS - 1)}…` : text;
}

/** Module-resolution codes that never block a write (alias used by the batch guard). */
export const MODULE_RESOLUTION_CODES: ReadonlySet<string> = NON_BLOCKING_DIAG_CODES;

/**
 * Net-new diagnostics for a whole edit set with every candidate text applied at once, so a
 * consistent cross-file change (rename + call sites) checks clean while an incomplete set
 * flags the files left behind. Null when the checker cannot run (callers fail open to
 * syntax-only and say so).
 */
export async function diagnoseBatchInMemory(
  ctx: ToolContext,
  files: readonly { abs: string; before: string; after: string }[],
  timeoutMs = DIAG_TIMEOUT_MS * 2,
): Promise<Diag[] | null> {
  if (!onHost(ctx)) return null;
  const tsFiles = files.filter((f) => TS_EXTENSIONS.test(f.abs));
  if (!tsFiles.length) return null;
  const pair = await checkTsBatch(
    ctx.jail.root,
    tsFiles.map((f) => ({ file: f.abs, before: f.before, after: f.after })),
    timeoutMs,
  );
  return pair ? newDiags(pair.before, pair.after) : null;
}

/**
 * After a successful write: format the file with the project's formatter (if configured and
 * fast) and check it. Returns text to append to the edit result: "" when there is nothing to say.
 * Never throws; a missing formatter or checker just means no note.
 */
export async function afterEdit(
  ctx: ToolContext,
  abs: string,
  before: string,
  opts: PostEditOptions = {},
): Promise<string> {
  if (!onHost(ctx)) return '';
  const root = ctx.jail.root;
  const notes: string[] = [];
  try {
    const written = await readFile(abs, 'utf8');
    const fmt = opts.skipFormat ? undefined : formatterFor(root, abs);
    let after = written;
    if (fmt) {
      const r = await run(fmt[0], fmt[1], root, opts.formatTimeoutMs ?? FORMAT_TIMEOUT_MS, ctx.env);
      after = await readFile(abs, 'utf8');
      if (r.ok && after !== written) notes.push(` Formatted with ${fmt[0].split('/').pop()}.`);
    }
    const diags = await diagnose(root, abs, before, after, opts.diagTimeoutMs ?? DIAG_TIMEOUT_MS);
    notes.push(renderDiags(diags));
  } catch {
    // The edit is already written; a failed format or check never fails it.
  }
  return notes.join('');
}
