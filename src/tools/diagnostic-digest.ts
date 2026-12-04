/**
 * Compiler/build diagnostic digest: root-cause-first grouping of `tsc`, eslint, and
 * gcc-style diagnostics.
 *
 * A broken type in one file makes `tsc` emit dozens of cascading errors across its
 * importers. The generic output shaping kept the first three errors in output order —
 * usually symptoms from whichever file sorts first — and collapsed the rest, root cause
 * included. This digest parses every diagnostic, groups by file, collapses repeated
 * signatures to a count, and orders files so the likely root (the first diagnostic's
 * file, then files whose error signatures appear nowhere else) leads. Counts are exact:
 * shown + elided always equals the parsed total, and the full output stays in read_log.
 */

import { compareCodeUnits } from '../providers/cache-pinning.js';

const MAX_DIGEST_CHARS = 1500;
const MAX_MESSAGE_CHARS = 160;
const MIN_DIAGNOSTICS = 3;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

export interface Diagnostic {
  file: string;
  line: number;
  col: number;
  /** `TS2353`, an eslint rule id, or undefined for generic diagnostics. */
  code?: string | undefined;
  severity: 'error' | 'warning';
  message: string;
  /** Position in the raw output (0-based); the first diagnostic is never elided. */
  order: number;
}

export interface DiagnosticDigestResult {
  text: string;
  /** Diagnostics represented by shown entries (dedupe counts included). */
  shown: number;
  /** Diagnostics collapsed into elision lines. shown + elided = parsed total. */
  elided: number;
  errors: number;
  warnings: number;
  files: number;
  /** Files with at least one shown entry, in render order. */
  shownFiles: string[];
}

/** `src/a.ts(4,39): error TS2339: Property 'id' does not exist…` (tsc plain). */
const TSC_PLAIN = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;
/** `src/a.ts:4:39 - error TS2339: …` (tsc pretty; code frames follow and are skipped). */
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/;
/** `src/a.c:4:39: error: …` / `…: warning: …` (gcc/clang). */
const GENERIC = /^(.+?):(\d+):(\d+): (error|warning)(?:\[([\w-]+)\])?: (.*)$/;
/** `src/a.py:4: error: …` (no column). */
const GENERIC_NO_COL = /^(.+?):(\d+): (error|warning)(?:\[([\w-]+)\])?: (.*)$/;
/** eslint stylish message line: `  4:39  error  message  rule-id`. */
const ESLINT_MSG = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.*?)\s{2,}(\S+)\s*$/;
/** eslint stylish file header: a bare path line. */
const ESLINT_FILE = /^\S.*\.[cm]?[jt]sx?$/;
/** tsc pretty code-frame lines: `4   const o = …`, `    ~~~~`, `    ^^^^`. */
const CODE_FRAME = /^\s*(?:\d+\s*[|│]|\d+\s{2,}.*|[~^]+)\s*$/;
/** A path worth trusting as a diagnostic file (rejects `12:30:45:` log timestamps). */
const FILE_LIKE = /[./\\]/;

function severityOf(word: string): 'error' | 'warning' {
  return word === 'warning' ? 'warning' : 'error';
}

function clipMessage(message: string): string {
  const t = message.replace(/\s+/g, ' ').trim();
  return t.length <= MAX_MESSAGE_CHARS ? t : `${t.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
}

/** Dedupe key: same code + message modulo digit runs ("got 3" vs "got 4" is one fix). */
function signatureOf(d: Diagnostic): string {
  return `${d.code ?? ''}|${d.message.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()}`;
}

/**
 * Parse compiler diagnostics out of raw command output. Unrecognized lines are ignored,
 * except indented elaborations that continue the previous diagnostic's message.
 */
export function parseDiagnostics(output: string): Diagnostic[] {
  const text = output.replace(ANSI, '').replace(/\r/g, '');
  const out: Diagnostic[] = [];
  let eslintFile = '';
  let last: Diagnostic | undefined;

  const push = (d: Omit<Diagnostic, 'order'>): void => {
    last = { ...d, order: out.length };
    out.push(last);
  };

  for (const line of text.split('\n')) {
    const plain = TSC_PLAIN.exec(line);
    if (plain?.[1] && plain[2] && plain[3] && plain[4] && plain[5]) {
      push({
        file: plain[1],
        line: Number(plain[2]),
        col: Number(plain[3]),
        code: plain[5],
        severity: severityOf(plain[4]),
        message: plain[6] ?? '',
      });
      continue;
    }
    const pretty = TSC_PRETTY.exec(line);
    if (pretty?.[1] && pretty[2] && pretty[3] && pretty[4] && pretty[5]) {
      push({
        file: pretty[1],
        line: Number(pretty[2]),
        col: Number(pretty[3]),
        code: pretty[5],
        severity: severityOf(pretty[4]),
        message: pretty[6] ?? '',
      });
      continue;
    }
    const generic = GENERIC.exec(line);
    if (generic?.[1] && FILE_LIKE.test(generic[1])) {
      push({
        file: generic[1],
        line: Number(generic[2] ?? 0),
        col: Number(generic[3] ?? 0),
        ...(generic[5] ? { code: generic[5] } : {}),
        severity: severityOf(generic[4] ?? 'error'),
        message: generic[6] ?? '',
      });
      continue;
    }
    const genericNoCol = GENERIC_NO_COL.exec(line);
    if (genericNoCol?.[1] && FILE_LIKE.test(genericNoCol[1])) {
      push({
        file: genericNoCol[1],
        line: Number(genericNoCol[2] ?? 0),
        col: 0,
        ...(genericNoCol[4] ? { code: genericNoCol[4] } : {}),
        severity: severityOf(genericNoCol[3] ?? 'error'),
        message: genericNoCol[5] ?? '',
      });
      continue;
    }
    if (ESLINT_FILE.test(line.trim()) && !line.startsWith(' ')) {
      eslintFile = line.trim();
      last = undefined;
      continue;
    }
    const eslint = eslintFile ? ESLINT_MSG.exec(line) : null;
    if (eslint?.[1] && eslint[2] && eslint[3] && eslint[5]) {
      push({
        file: eslintFile,
        line: Number(eslint[1]),
        col: Number(eslint[2]),
        code: eslint[5],
        severity: severityOf(eslint[3]),
        message: eslint[4] ?? '',
      });
      continue;
    }
    // Continuation: an indented elaboration of the previous diagnostic (not a code frame).
    if (last && /^\s{2,}\S/.test(line) && !CODE_FRAME.test(line)) {
      last.message = `${last.message} ${line.trim()}`;
    }
  }
  return out;
}

interface Entry {
  rep: Diagnostic;
  count: number;
}

interface FileGroup {
  file: string;
  entries: Entry[];
  errors: number;
  warnings: number;
  /** Has an error signature no other file has — a root-cause candidate. */
  rootCandidate: boolean;
}

function groupByFile(diags: readonly Diagnostic[]): FileGroup[] {
  const sigFiles = new Map<string, Set<string>>();
  for (const d of diags) {
    if (d.severity !== 'error') continue;
    const sig = signatureOf(d);
    const set = sigFiles.get(sig) ?? new Set<string>();
    set.add(d.file);
    sigFiles.set(sig, set);
  }

  const byFile = new Map<string, Diagnostic[]>();
  for (const d of diags) {
    const list = byFile.get(d.file) ?? [];
    list.push(d);
    byFile.set(d.file, list);
  }

  const groups: FileGroup[] = [];
  for (const [file, list] of byFile) {
    const bySig = new Map<string, Entry>();
    for (const d of list) {
      const sig = `${d.severity}|${signatureOf(d)}`;
      const existing = bySig.get(sig);
      if (existing) existing.count++;
      else bySig.set(sig, { rep: d, count: 1 });
    }
    const entries = [...bySig.values()].sort((a, b) => {
      if (a.rep.order === 0) return -1;
      if (b.rep.order === 0) return 1;
      if (a.rep.severity !== b.rep.severity) return a.rep.severity === 'error' ? -1 : 1;
      return a.rep.line - b.rep.line || a.rep.col - b.rep.col || a.rep.order - b.rep.order;
    });
    groups.push({
      file,
      entries,
      errors: list.filter((d) => d.severity === 'error').length,
      warnings: list.filter((d) => d.severity === 'warning').length,
      rootCandidate: list.some(
        (d) => d.severity === 'error' && (sigFiles.get(signatureOf(d))?.size ?? 0) === 1,
      ),
    });
  }

  const firstFile = diags[0]?.file;
  const rank = (g: FileGroup): number => (g.file === firstFile ? 0 : g.rootCandidate ? 1 : 2);
  return groups.sort(
    (a, b) =>
      rank(a) - rank(b) || b.errors - a.errors || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  );
}

function renderEntry(e: Entry): string {
  const d = e.rep;
  const loc = `${d.file}:${String(d.line)}:${String(d.col)}`;
  const code = d.code ? `${d.code} ` : '';
  const sev = d.severity === 'warning' ? 'warning ' : '';
  const count = e.count > 1 ? ` (×${String(e.count)})` : '';
  return `  ${loc} ${sev}${code}${clipMessage(d.message)}${count}`;
}

/** What a file's errors are, ignoring where: the cascade fingerprint. */
function patternKey(g: FileGroup): string {
  return g.entries
    .map((e) => `${e.rep.severity}|${signatureOf(e.rep)}|${String(e.count)}`)
    .sort(compareCodeUnits)
    .join('\n');
}

function countsLabel(g: FileGroup): string {
  const e = `${String(g.errors)} error${g.errors === 1 ? '' : 's'}`;
  return g.warnings > 0 ? `${e}, ${String(g.warnings)} warning${g.warnings === 1 ? '' : 's'}` : e;
}

function renderWithCaps(
  groups: readonly FileGroup[],
  header: string,
  perFileCap: number,
  fileCap: number,
): DiagnosticDigestResult {
  const lines: string[] = header ? [header] : [];
  let shown = 0;
  const shownFiles: string[] = [];
  const visible = groups.slice(0, fileCap);
  const seenPatterns = new Map<string, string>();
  const twinsByPattern = new Map<string, FileGroup[]>();
  for (const g of visible) {
    const pattern = patternKey(g);
    if (seenPatterns.has(pattern)) {
      const list = twinsByPattern.get(pattern) ?? [];
      list.push(g);
      twinsByPattern.set(pattern, list);
    } else {
      seenPatterns.set(pattern, g.file);
    }
  }
  for (const g of visible) {
    const pattern = patternKey(g);
    if (seenPatterns.get(pattern) !== g.file) continue; // rendered with its pattern owner
    lines.push(`${g.file} (${countsLabel(g)}):`);
    const kept = g.entries.slice(0, perFileCap);
    let keptCount = 0;
    for (const e of kept) {
      lines.push(renderEntry(e));
      keptCount += e.count;
    }
    shown += keptCount;
    shownFiles.push(g.file);
    const elidedHere = g.errors + g.warnings - keptCount;
    if (elidedHere > 0) lines.push(`  … +${String(elidedHere)} more in this file`);
    const twins = twinsByPattern.get(pattern) ?? [];
    if (twins.length > 0) {
      // Identical error patterns in other files: one line carries every cascade copy;
      // their diagnostics count as shown (represented), locations stay in read_log.
      const names = twins.map((t) => t.file).join(', ');
      const each = twins.every((t) => t.errors === g.errors && t.warnings === g.warnings)
        ? ` (${countsLabel(g)} each)`
        : '';
      lines.push(`  same pattern in ${names}${each}`);
      for (const t of twins) {
        shown += t.errors + t.warnings;
        shownFiles.push(t.file);
      }
    }
  }
  const hidden = groups.slice(fileCap);
  if (hidden.length > 0) {
    const hiddenDiags = hidden.reduce((n, g) => n + g.errors + g.warnings, 0);
    lines.push(`… +${String(hidden.length)} more files (${String(hiddenDiags)} diagnostics)`);
  }
  const total = groups.reduce((n, g) => n + g.errors + g.warnings, 0);
  const errors = groups.reduce((n, g) => n + g.errors, 0);
  const warnings = total - errors;
  return {
    text: lines.join('\n'),
    shown,
    elided: total - shown,
    errors,
    warnings,
    files: groups.length,
    shownFiles,
  };
}

/**
 * Render parsed diagnostics as a root-cause-first digest (≤ 1500 chars). Shedding order
 * under pressure: fewer entries per file, then fewer files — the first file and the
 * first raw diagnostic are shed last. `header` undefined renders body only (verify
 * triage prints its own gate line).
 */
export function renderDiagnosticDigest(
  diags: readonly Diagnostic[],
  opts: { header?: string | undefined; logId?: string | undefined } = {},
): DiagnosticDigestResult {
  const groups = groupByFile(diags);
  const errors = diags.filter((d) => d.severity === 'error').length;
  const warnings = diags.length - errors;
  const label = diags.some((d) => d.code?.startsWith('TS'))
    ? 'tsc'
    : diags.some((d) => (d.code?.includes('/') ?? false) || (d.code?.includes('@') ?? false))
      ? 'eslint'
      : 'diagnostics';
  const header =
    opts.header ??
    `${label}: ${String(errors)} errors in ${String(groups.length)} files (${String(warnings)} warnings)`;
  const footer = opts.logId ? `\nread_log id="${opts.logId}"` : '';

  let result = renderWithCaps(groups, header, 3, 8);
  for (const perFileCap of [3, 2, 1]) {
    for (const fileCap of [8, 6, 4, 2, 1]) {
      result = renderWithCaps(groups, header, perFileCap, fileCap);
      if (result.text.length + footer.length <= MAX_DIGEST_CHARS) {
        return { ...result, text: result.text + footer };
      }
    }
  }
  // One file, one entry, still over: clip the entry line itself (counts stay exact).
  const room = MAX_DIGEST_CHARS - footer.length;
  const text = result.text.length > room ? `${result.text.slice(0, room - 1)}…` : result.text;
  return { ...result, text: text + footer };
}

/**
 * Bash entry point: the digest when the output carries ≥ 3 parseable diagnostics,
 * else undefined (callers fall back to generic shaping, which passes small output
 * through whole).
 */
export function diagnosticDigest(output: string, logId: string): string | undefined {
  const diags = parseDiagnostics(output);
  if (diags.length < MIN_DIAGNOSTICS) return undefined;
  return renderDiagnosticDigest(diags, { logId }).text;
}
