import type { Baseline } from '../core/run-store.js';
import { renderDiagnosticDigest, type Diagnostic } from '../tools/diagnostic-digest.js';
import type { GateResult } from './gates.js';
import type { Failure } from './parsers/types.js';
import type { GateVerdict } from './ratchet.js';

/**
 * Typed failure handling: before failing gates go back to the agent, sort them into
 * pre-existing (in the baseline), flaky (passed on a re-run), environment/tooling (a typed hint),
 * and real failures (a compact Failure Packet: test names, the first relevant assertion and
 * project stack frames, and the diff hunks touching those files). The raw log stays readable
 * through read_log; it is no longer pasted into the conversation.
 */

export type FailureKind = 'pre-existing' | 'flaky' | 'env' | 'real';

/** The whole feedback text, at most this many characters. */
export const PACKET_CHARS = 3_000;
/** Real failures listed per gate. */
const MAX_FAILURES = 6;
/** Assertion and stack lines kept per failure. */
const MAX_LINES = 6;
/** Diff hunk lines kept per touched file. */
const MAX_HUNK_LINES = 12;

interface EnvRule {
  test: RegExp;
  hint: (m: RegExpMatchArray) => string;
}

const missingCommand = (m: RegExpMatchArray): string =>
  `command \`${m[1] ?? '?'}\` is not installed or not on PATH: install it or use the project's own script (npx/npm run).`;

const ENV_RULES: readonly EnvRule[] = [
  { test: /command not found:?\s*([\w.-]+)/i, hint: missingCommand },
  { test: /([\w.-]+): (?:command )?not found/i, hint: missingCommand },
  {
    test: /(?:environment variable|env var)\s+[`'"]?([A-Z][A-Z0-9_]+)[`'"]?\s+(?:is )?(?:not set|missing|required|undefined)|missing (?:required )?(?:environment variable|env var)[:\s]+[`'"]?([A-Z][A-Z0-9_]+)/i,
    hint: (m) =>
      `environment variable ${m[1] ?? m[2] ?? '?'} is missing: give it a test default or read it optionally; don't hard-code a secret.`,
  },
  {
    test: /Cannot find (?:module|package) ['"]((?:@[\w.-]+\/)?[\w.-]+)[^'"]*['"]/,
    hint: (m) =>
      `dependency \`${m[1] ?? '?'}\` is not installed: add it to the manifest and install, or drop the import.`,
  },
  {
    test: /ModuleNotFoundError: No module named ['"]([\w.]+)['"]/,
    hint: (m) =>
      `Python module \`${m[1] ?? '?'}\` is not installed: add it to the requirements and install it.`,
  },
  {
    test: /EADDRINUSE[^\n]*?(\d{2,5})?\b|address already in use/i,
    hint: (m) =>
      `port ${m[1] ?? ''} is already in use: something from an earlier run is still listening; use a free port (PORT env) or stop it.`.replace(
        '  ',
        ' ',
      ),
  },
];

/** A typed hint when the failure text looks like an environment or tooling problem. */
export function envHint(text: string): string | undefined {
  for (const r of ENV_RULES) {
    const m = text.match(r.test);
    // A relative import that doesn't resolve is the agent's own bug, not a missing dependency.
    if (m && !(m[1]?.startsWith('.') ?? false)) return r.hint(m);
  }
  return undefined;
}

const DEP_FRAME = /node_modules|site-packages|node:internal|<anonymous>|\(internal\//;
const STACK_FRAME = /^\s*(at |File "|\S+\.\w+:\d+)/;
const FRAME_LOC =
  /([\w./@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|cs|kt|swift|c|cc|cpp|h):\d+(?::\d+)?)/;

const clipLine = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, max - 1)}…`;

/** Assertion parts pulled out of one failure message: what was checked, wanted, and got. */
export interface AssertionParts {
  /** The assertion headline (AssertionError line, pytest E line, go got/want line). */
  headline?: string;
  /** Expected value text, when the runner states one. */
  expected?: string;
  /** Received/actual value text, when the runner states one. */
  received?: string;
  /** Extra assertion detail (pytest where-provenance, the asserted source line). */
  detail: string[];
  /** Project stack frames (file:line), assertion site first. */
  frames: string[];
}

// Jest indents its diff and suffixes the headers (`- Expected  - 1`); vitest prints them
// flush-left. Both put the differing values in `-`/`+` body lines below the header.
const DIFF_HEAD = /^\s*- Expected\b/;
const DIFF_VALUE = /^\s*([+-]) (.*)$/;
const EXPECTED_LINE = /^\s*Expected:\s*(.*)$/;
const RECEIVED_LINE = /^\s*(?:Received|Actual):\s*(.*)$/;
const GOT_WANT = /\bgot (.+?),?\s+want (.+)$/;
const WANT_GOT = /\bexpected (.+?),?\s+got (.+)$/;
const LEFT_RIGHT = /^\s*left:\s*(.*)$/;
const RIGHT_LINE = /^\s*right:\s*(.*)$/;
const PY_E = /^\s*E\s+(.*)$/;
const PY_SRC = /^\s*>\s+(.*)$/;
const ASSERT_EQ = /\bassert (.+?) == (.+)$/;
const EXPECTED_TO = /\bexpected (.+?) to (?:be|equal|deeply equal|strictly equal) (.+)$/;

/** Diff value lines for one side, bounded; the differing lines are the signal. */
function diffSide(lines: readonly string[], sign: '+' | '-'): string | undefined {
  const kept: string[] = [];
  let more = false;
  for (const l of lines) {
    const m = DIFF_VALUE.exec(l);
    if (m?.[1] !== sign) continue;
    const value = (m[2] ?? '').trim();
    // The `- Expected` / `+ Received` headers (jest suffixes counts) are not values.
    if (/^(?:Expected|Received)(?:\s+[-+]\s*\d+)?$/.test(value)) continue;
    if (kept.length < 4) kept.push(value);
    else more = true;
  }
  if (!kept.length) return undefined;
  return clipLine([...kept, ...(more ? ['…'] : [])].join('\n'), 240);
}

/** A labelled value (`Expected: …`) plus its indented continuation lines. */
function labelled(lines: readonly string[], at: number, first: string): string {
  const kept = [first.trimEnd()];
  for (let i = at + 1; i < lines.length && kept.length < 4; i++) {
    const l = lines[i] ?? '';
    if (
      !/^\s{2,}\S/.test(l) ||
      STACK_FRAME.test(l) ||
      EXPECTED_LINE.test(l) ||
      RECEIVED_LINE.test(l)
    )
      break;
    kept.push(l.trim());
  }
  return clipLine(kept.join('\n'), 240);
}

/**
 * The assertion inside one failure message, as headline + expected/received + project frames.
 * Runner diffs put the differing values in `-`/`+` body lines and pytest puts the actual value
 * in `E` lines after the source context; a head-of-message slice drops both, so they are
 * extracted by shape here. Fields stay undefined when the runner states no such value.
 */
export function assertionOf(message: string): AssertionParts {
  const lines = message.split('\n').map((l) => l.trimEnd());
  const out: AssertionParts = { detail: [], frames: [] };
  for (const l of lines) {
    if (out.frames.length >= 2) break;
    if (!STACK_FRAME.test(l) || DEP_FRAME.test(l)) continue;
    const loc = FRAME_LOC.exec(l)?.[1];
    if (loc && !out.frames.includes(loc)) out.frames.push(loc);
  }
  const diffAt = lines.findIndex((l) => DIFF_HEAD.test(l));
  if (diffAt >= 0) {
    const body = lines.slice(diffAt + 1);
    const exp = diffSide(body, '-');
    if (exp !== undefined) out.expected = exp;
    const rec = diffSide(body, '+');
    if (rec !== undefined) out.received = rec;
  }
  for (const [i, l] of lines.entries()) {
    const e = EXPECTED_LINE.exec(l);
    if (e && out.expected === undefined) out.expected = labelled(lines, i, e[1] ?? '');
    const r = RECEIVED_LINE.exec(l);
    if (r && out.received === undefined) out.received = labelled(lines, i, r[1] ?? '');
    const left = LEFT_RIGHT.exec(l);
    if (left && out.received === undefined) out.received = clipLine((left[1] ?? '').trim(), 240);
    const right = RIGHT_LINE.exec(l);
    if (right && out.expected === undefined) out.expected = clipLine((right[1] ?? '').trim(), 240);
  }
  for (const l of lines) {
    const t = l.trim();
    const py = PY_E.exec(l);
    if (py) {
      const body = (py[1] ?? '').trim();
      const eq = ASSERT_EQ.exec(body);
      if (body.startsWith('AssertionError') || eq) {
        out.headline ??= clipLine(body, 200);
        if (eq) {
          out.received ??= clipLine((eq[1] ?? '').trim(), 240);
          out.expected ??= clipLine((eq[2] ?? '').trim(), 240);
        }
      } else if (body && out.detail.length < 3) {
        // `+  where 41 = total()`: the `+` is pytest's explanation marker, not signal.
        out.detail.push(clipLine(body.replace(/^\+\s+/, ''), 160));
      }
    } else if (!STACK_FRAME.test(l)) {
      if (!out.headline && t.includes('AssertionError')) out.headline = clipLine(t, 200);
      if (!out.headline && /\bassertion\b.*\bfailed\b/i.test(t)) out.headline = clipLine(t, 200);
    }
    const gw = GOT_WANT.exec(t);
    if (gw) {
      out.headline ??= clipLine(t, 200);
      out.received ??= clipLine((gw[1] ?? '').trim(), 240);
      out.expected ??= clipLine((gw[2] ?? '').trim(), 240);
    }
    const wg = WANT_GOT.exec(t);
    if (wg) {
      out.headline ??= clipLine(t, 200);
      out.expected ??= clipLine((wg[1] ?? '').trim(), 240);
      out.received ??= clipLine((wg[2] ?? '').trim(), 240);
    }
    const src = PY_SRC.exec(l);
    if (src && /\bassert\b/.test(src[1] ?? '') && out.detail.length < 3)
      out.detail.push(clipLine((src[1] ?? '').trim(), 160));
  }
  if (!out.headline) {
    // Labelled values with no AssertionError line (jest `expect(...)` blocks): the expect
    // statement itself is the headline.
    for (const l of lines) {
      const t = l.trim();
      if (!t || STACK_FRAME.test(l) || EXPECTED_LINE.test(l) || RECEIVED_LINE.test(l)) continue;
      if (/\bexpect\(|\bassert\b/.test(t)) {
        out.headline = clipLine(t, 200);
        break;
      }
    }
  }
  if (out.headline && (out.expected === undefined || out.received === undefined)) {
    const m = EXPECTED_TO.exec(out.headline);
    if (m) {
      out.received ??= clipLine((m[1] ?? '').trim(), 240);
      out.expected ??= clipLine((m[2] ?? '').trim(), 240);
    }
  }
  return out;
}

/**
 * The lines of one failure message worth sending back: the assertion (headline, expected vs
 * received, provenance) and the project frames, falling back to the message head when no
 * assertion shape is recognizable.
 */
export function relevantLines(message: string): string[] {
  const a = assertionOf(message);
  if (a.headline || a.expected !== undefined || a.received !== undefined) {
    const out: string[] = [];
    if (a.headline) out.push(a.headline);
    // Label lines only when the headline doesn't already state both values verbatim.
    const stated =
      a.headline !== undefined &&
      a.expected !== undefined &&
      a.received !== undefined &&
      a.headline.includes(a.expected) &&
      a.headline.includes(a.received);
    if (!stated) {
      if (a.expected !== undefined) out.push(`Expected: ${a.expected}`);
      if (a.received !== undefined) out.push(`Received: ${a.received}`);
    }
    out.push(...a.detail);
    for (const f of a.frames) out.push(`at ${f}`);
    return out.slice(0, MAX_LINES + 2).map((l) => l.slice(0, 200));
  }
  const lines = message.split('\n').filter((l) => l.trim());
  const head = lines.filter((l) => !STACK_FRAME.test(l)).slice(0, 3);
  const frames = lines.filter((l) => STACK_FRAME.test(l) && !DEP_FRAME.test(l)).slice(0, 3);
  return [...head, ...frames].slice(0, MAX_LINES).map((l) => l.trimEnd().slice(0, 200));
}

const FILE_IN =
  /([\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|cs|kt|swift|c|cc|cpp|h))\b/g;

/** Project files a failure points to (its location and stack frames outside dependencies). */
export function filesOf(f: Failure): string[] {
  const text = [
    f.location ?? '',
    f.id,
    ...f.message.split('\n').filter((l) => !DEP_FRAME.test(l)),
  ].join('\n');
  return [...new Set([...text.matchAll(FILE_IN)].map((m) => (m[1] ?? '').replace(/^\.\//, '')))];
}

/** The hunks of a unified diff that touch `file`, clipped. */
export function hunksFor(patch: string, file: string): string {
  const sections = patch.split(/^(?=diff --git )/m);
  const sec = sections.find(
    (s) => s.startsWith('diff --git ') && s.split('\n')[0]?.endsWith(`b/${file}`),
  );
  if (!sec) return '';
  const body = sec.split('\n').filter((l) => /^[@+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
  const kept = body.slice(0, MAX_HUNK_LINES);
  return [
    ...kept,
    ...(body.length > kept.length ? [`… (${body.length - kept.length} more)`] : []),
  ].join('\n');
}

export interface TriageInput {
  results: readonly GateResult[];
  verdicts: readonly GateVerdict[];
  baseline: Baseline | undefined;
  /** Failure ids that failed and then passed on a re-run, this run (quarantined). */
  flaky: ReadonlySet<string>;
  /** The working-tree diff, for the hunks that touch failing files. */
  patch: string;
}

export interface TriagedFailure {
  kind: FailureKind;
  gate: string;
  failure: Failure;
  hint?: string;
}

/** Sort every failure of every gate into one of the four kinds. */
export function classify(input: TriageInput): TriagedFailure[] {
  const out: TriagedFailure[] = [];
  for (const [i, r] of input.results.entries()) {
    const v = input.verdicts[i];
    const base = new Set(input.baseline?.[r.name]?.failureIds ?? []);
    for (const f of r.failures) {
      if (base.has(f.id)) out.push({ kind: 'pre-existing', gate: r.name, failure: f });
      else if (input.flaky.has(f.id)) out.push({ kind: 'flaky', gate: r.name, failure: f });
      else {
        const hint = envHint(`${f.id}\n${f.message}`);
        if (hint) out.push({ kind: 'env', gate: r.name, failure: f, hint });
        else if (v && !v.pass) out.push({ kind: 'real', gate: r.name, failure: f });
      }
    }
  }
  return out;
}

const DIAG_LOCATION = /^(.+):(\d+):(\d+)$/;
const DIAG_CODE = /^(TS\d+|[a-z@][\w@/-]*): ([\s\S]+)$/;

function asDiagnostic(f: Failure, order: number): Diagnostic | undefined {
  const loc = DIAG_LOCATION.exec(f.location ?? '');
  const code = DIAG_CODE.exec(f.message);
  if (!loc?.[1] || !code?.[1] || !code[2]) return undefined;
  return {
    file: loc[1],
    line: Number(loc[2] ?? 0),
    col: Number(loc[3] ?? 0),
    code: code[1],
    severity: 'error',
    message: code[2].replace(/\s+/g, ' ').trim(),
    order,
  };
}

function diagnosticBlock(
  real: readonly TriagedFailure[],
): { text: string; files: string[] } | undefined {
  const diags: Diagnostic[] = [];
  for (const [i, x] of real.entries()) {
    const d = asDiagnostic(x.failure, i);
    if (d) diags.push(d);
  }
  if (diags.length < 3 || diags.length * 3 < real.length * 2) return undefined;
  const files = new Set(diags.map((d) => d.file)).size;
  const digest = renderDiagnosticDigest(diags, {
    header: `${String(diags.length)} errors in ${String(files)} files, root-cause first:`,
  });
  return { text: digest.text, files: digest.shownFiles };
}

/** Render the triaged failures as the compact text the agent gets back. */
export function renderTriage(
  items: readonly TriagedFailure[],
  input: Pick<TriageInput, 'results' | 'verdicts' | 'patch'>,
): string {
  const of = (k: FailureKind) => items.filter((x) => x.kind === k);
  const out: string[] = [];
  const env = of('env');
  if (env.length) {
    const hints = [...new Set(env.map((x) => x.hint ?? ''))];
    out.push(
      `Environment/tooling (fix the setup, not the code):\n${hints.map((h) => `- ${h}`).join('\n')}`,
    );
  }
  for (const [i, r] of input.results.entries()) {
    const v = input.verdicts[i];
    if (!v || v.pass) continue;
    const real = of('real').filter((x) => x.gate === r.name);
    out.push(
      `Gate ${r.name}: ${v.reason ?? 'failed'}${real.length ? '' : ' (no parsed failures; see read_log)'}`,
    );
    if (r.stagnant) {
      out.push(
        'Re-run skipped: the tree is unchanged since this exact failure — fix the failure or change the approach; re-running will not change the result.',
      );
    }
    if (r.selection) {
      out.push(
        r.selection.fallback
          ? `Full suite ran (affected-test selection fell back: ${r.selection.reason}).`
          : `Affected tests only: ${r.selection.reason}.`,
      );
    }
    const files = new Set<string>();
    const diag = diagnosticBlock(real);
    if (diag) {
      out.push(diag.text);
      for (const f of diag.files) files.add(f);
    } else {
      for (const x of real.slice(0, MAX_FAILURES)) {
        const where = x.failure.location ? ` (${x.failure.location})` : '';
        out.push(`- ${x.failure.id}${where}\n  ${relevantLines(x.failure.message).join('\n  ')}`);
        for (const f of filesOf(x.failure)) files.add(f);
      }
      if (real.length > MAX_FAILURES) out.push(`- … ${real.length - MAX_FAILURES} more`);
    }
    for (const f of files) {
      const h = hunksFor(input.patch, f);
      if (h) out.push(`Your diff in ${f}:\n${h}`);
    }
    out.push(`Full log: read_log ${r.logFile}`);
  }
  const pre = of('pre-existing');
  if (pre.length)
    out.push(
      `${pre.length} failure(s) were already failing before this run (${pre
        .slice(0, 3)
        .map((x) => x.failure.id)
        .join(
          ', ',
        )}${pre.length > 3 ? ', …' : ''}): pre-existing, not your job unless the goal says so, and not counted against you.`,
    );
  const flaky = of('flaky');
  if (flaky.length)
    out.push(
      `Flaky, quarantined for this run (failed, then passed on a re-run): ${flaky
        .map((x) => x.failure.id)
        .slice(0, 5)
        .join(', ')}.`,
    );
  const text = out.join('\n\n');
  return text.length > PACKET_CHARS ? `${text.slice(0, PACKET_CHARS - 1)}…` : text;
}
