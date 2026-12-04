import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { registerChild, unregisterChild } from '../core/process-registry.js';
import { runShell } from '../core/exec.js';
import { checkTs, checkTsAfter, TS_EXTENSIONS, type Diag } from './ts-check.js';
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
 * Render an anchored snippet centered around `focusLine` (1-based).
 * When `errorMarker` is provided, annotates the offending line with `>` and an inline column pointer.
 * Lines are clipped so one minified line cannot blow up the result.
 */
const SNIPPET_MAX_LINE_CHARS = 200;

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
    const full = lines[ln - 1] ?? '';
    const raw =
      full.length > SNIPPET_MAX_LINE_CHARS ? `${full.slice(0, SNIPPET_MAX_LINE_CHARS)}…` : full;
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

/** Where one applied edit landed, in final-file coordinates. */
export interface EditSpanInfo {
  /** First line of the new text in the final file (1-based). */
  start: number;
  /** Last line of the new text; `start - 1` for a pure deletion. */
  end: number;
  /** First line of the replaced text in the original file. */
  wasStart: number;
  wasEnd: number;
  added: number;
  removed: number;
  note?: string;
  /** 1-based index of a later edit that replaced this span's text. */
  overwrittenBy?: number;
}

const MAX_DIGEST_SPANS = 8;

function spanText(s: EditSpanInfo): string {
  const where =
    s.added === 0
      ? `line ${String(s.start)} (was ${String(s.wasStart)}-${String(s.wasEnd)})`
      : `lines ${String(s.start)}-${String(s.end)} (was ${String(s.wasStart)}-${String(s.wasEnd)})`;
  return `${where}, +${String(s.added)}/-${String(s.removed)}`;
}

/**
 * Compact edit-result digest: changed spans + the preflight tail (formatter note and
 * new diagnostics), instead of echoing file text the model just sent. A short snippet
 * rides along only when the caller passes one (formatter or fuzzy re-indent changed
 * the landed text, so the echo carries information the model does not already have).
 */
export function renderEditDigest(
  header: string,
  spans: readonly EditSpanInfo[],
  tail: string,
  snippet?: string,
): string {
  let body: string;
  if (spans.length === 1 && spans[0]) {
    const s = spans[0];
    body = `${header}: ${spanText(s)}${s.note ? `; ${s.note}` : ''}`;
  } else {
    const rows = spans.slice(0, MAX_DIGEST_SPANS).map((s, i) => {
      const label = s.overwrittenBy
        ? `(overwritten by edit ${String(s.overwrittenBy)})`
        : spanText(s);
      return `  ${String(i + 1)}. ${label}${s.note ? `; ${s.note}` : ''}`;
    });
    if (spans.length > MAX_DIGEST_SPANS)
      rows.push(`  … +${String(spans.length - MAX_DIGEST_SPANS)} more edits`);
    body = `${header}:\n${rows.join('\n')}`;
  }
  return `${body}${tail}${snippet ? `\n\n${snippet}` : ''}`;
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
 * Returns an 11-line anchored echo snippet on failure so the agent can self-correct without `read_file`.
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
        const snippet = renderAnchoredSnippet(text, line1, 11, {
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
      const snippet = renderAnchoredSnippet(text, line1, 11, {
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
      const snippet = renderAnchoredSnippet(text, line1, 11, {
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

/**
 * Baseline diagnostics by file + pre-edit content hash. A hit skips the worker's before pass
 * (one incremental LS diagnostic pass instead of two). The hot case is the guard's own retry
 * loop: a rejected edit leaves the file unchanged, so the model's fixed retry reuses the
 * baseline. Soundness: any successful edit-tool write invalidates the whole cache (a write
 * anywhere can change reverse-importer diagnostics), so a cached baseline is only reused while
 * no tool-mediated write has happened since it was computed.
 */
const BASELINE_CACHE_MAX = 32;
const baselineCache = new Map<string, Diag[]>();
const diagCacheStats = { hits: 0, misses: 0 };

export function diagnosisCacheStats(): { hits: number; misses: number } {
  return { ...diagCacheStats };
}

export function resetDiagnosisCache(): void {
  baselineCache.clear();
  diagCacheStats.hits = 0;
  diagCacheStats.misses = 0;
}

/** Drop cached baselines after a successful edit-tool write (importer diagnostics may shift). */
export function invalidateDiagnosisCache(): void {
  baselineCache.clear();
}

function baselineKey(abs: string, before: string): string {
  return `${abs}\0${createHash('sha256').update(before).digest('hex')}`;
}

async function diagnoseTs(
  root: string,
  abs: string,
  before: string,
  after: string,
  ms: number,
): Promise<Diag[]> {
  const k = baselineKey(abs, before);
  const cached = baselineCache.get(k);
  if (cached) {
    diagCacheStats.hits++;
    const afterDiags = await checkTsAfter(root, abs, after, ms);
    return afterDiags ? newDiags(cached, afterDiags) : [];
  }
  diagCacheStats.misses++;
  const pair = await checkTs(root, abs, before, after, ms);
  if (!pair) return [];
  baselineCache.set(k, pair.before);
  if (baselineCache.size > BASELINE_CACHE_MAX) {
    const oldest = baselineCache.keys().next().value;
    if (oldest !== undefined) baselineCache.delete(oldest);
  }
  return newDiags(pair.before, pair.after);
}

async function diagnose(
  root: string,
  abs: string,
  before: string,
  after: string,
  ms: number,
): Promise<Diag[]> {
  if (TS_EXTENSIONS.test(abs)) return diagnoseTs(root, abs, before, after, ms);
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
 * Module-resolution errors never block a brand-new file: creating files in dependency order
 * (importer before importee) is legitimate, and the missing module may be the next write.
 */
const MODULE_RESOLUTION_CODES: ReadonlySet<string> = new Set([
  'TS2307',
  'TS7016',
  'TS2792',
  'TS2306',
]);

/** A guard rejection stays under this many characters: actionable in-turn, cheaper than a verify cycle. */
export const GUARD_MAX_CHARS = 600;
const GUARD_MAX_ROWS = 2;
const GUARD_ROW_CHARS = 140;

export type GuardResult = { ok: true } | { ok: false; error: string; diags: Diag[] };

/** Render a guard rejection within the char budget: header, top diagnostics, source line, hint. */
export function renderGuardRejection(
  diags: readonly Diag[],
  after: string,
  extraNote?: string,
): string {
  const n = diags.length;
  const header = `Edit rejected: introduces ${String(n)} new type error${n > 1 ? 's' : ''} — file unchanged on disk.`;
  const rows = diags.slice(0, GUARD_MAX_ROWS).map((d) => {
    const loc = d.file ? `${d.file}:${String(d.line)}` : `line ${String(d.line)}`;
    const row = `⚠ ${loc}: ${d.code} ${d.message}`;
    return row.length > GUARD_ROW_CHARS ? `${row.slice(0, GUARD_ROW_CHARS - 1)}…` : row;
  });
  if (n > GUARD_MAX_ROWS) rows.push(`(+${String(n - GUARD_MAX_ROWS)} more)`);
  const first = diags[0];
  let sourceLine = '';
  if (first && first.file === undefined && first.line >= 1) {
    const text = after.split('\n')[first.line - 1]?.trim() ?? '';
    if (text) {
      sourceLine = `\n  ${String(first.line)} | ${text.length > 100 ? `${text.slice(0, 99)}…` : text}`;
    }
  }
  const hint = 'Fix the new error(s) and re-apply. Pre-existing errors are not listed.';
  const build = (withSource: boolean, withNote: boolean): string =>
    `${[header, ...rows].join('\n')}${withSource ? sourceLine : ''}\n${hint}${withNote && extraNote ? `\n${extraNote}` : ''}`;
  let out = build(true, true);
  if (out.length > GUARD_MAX_CHARS) out = build(true, false);
  if (out.length > GUARD_MAX_CHARS) out = build(false, false);
  if (out.length > GUARD_MAX_CHARS) out = `${out.slice(0, GUARD_MAX_CHARS - 1)}…`;
  return out;
}

/**
 * Pre-write semantic guard for TS/JS edits: diagnose the candidate in memory against the
 * file's pre-edit baseline and reject the write when it introduces NEW type errors (including
 * in reverse importers), leaving disk byte-identical. Pre-existing errors never block.
 * Fail-open: no repo TypeScript, a checker timeout, or a sandbox context all pass the edit
 * through, exactly like the post-write diagnostics do today.
 */
export async function preWriteDiagnosticGuard(
  ctx: ToolContext,
  abs: string,
  before: string,
  after: string,
  opts: { isNewFile?: boolean } = {},
): Promise<GuardResult> {
  if (!TS_EXTENSIONS.test(abs)) return { ok: true };
  const diags = await diagnoseInMemory(ctx, abs, before, after);
  const blocking = opts.isNewFile
    ? diags.filter((d) => !MODULE_RESOLUTION_CODES.has(d.code))
    : diags;
  if (!blocking.length) return { ok: true };
  return { ok: false, error: renderGuardRejection(blocking, after), diags: blocking };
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
