import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * Repeated identical failure short-circuit for the edit tools.
 *
 * When a model re-issues an identical failing edit (same tool, same arguments) and the
 * target file has not changed since the failure, re-running the full path — fuzzy matching,
 * closest-region ranking, syntax/diagnostic gates — can only produce the same failure, at
 * full token price, with no new signal to break the loop. This guard records each failure
 * under (tool, target file, args hash, file fingerprint); an identical retry on an
 * unchanged file returns a compact note instead: the attempt count, a one-line summary of
 * the prior failure, and an explicit recovery direction. The third identical attempt
 * escalates to a re-orientation instruction.
 *
 * Precision is per file: the fingerprint is a content hash of the target file, so an
 * external change to that file (user edit, another process) resets the guard, while a
 * successful edit to a *different* file does not — the loop-level deterministic-fail cache
 * (src/agent/loop.ts) clears on any successful mutation and has no fingerprint, so this
 * tool-layer guard covers what it cannot: write_file (absent from its tool set), retries
 * after unrelated edits, external file changes, path-spelling variants (`./src/a.ts` vs
 * `src/a.ts` resolve to the same key), and every non-loop invocation path. The two compose:
 * the loop cache is the coarse net, this is the precise one.
 *
 * Successful calls are never short-circuited, and any successful edit to a file clears its
 * entries. First failures are untouched: their payloads are byte-identical to the unguarded
 * tools. State is per-run, attached lazily to the tool context.
 */

export interface RepeatEntry {
  /** Absolute path of the target file (for per-file clearing on success). */
  abs: string;
  /** Content fingerprint of the target file when the failure was recorded. */
  fingerprint: string;
  /** Identical attempts so far, including the recorded failure. */
  attempts: number;
  /** One-line summary of the recorded failure. */
  summary: string;
  /** The recorded failure was a str_replace miss (preserved on short-circuit results). */
  miss: boolean;
}

export interface RepeatGuardState {
  entries: Map<string, RepeatEntry>;
  /** Full tool-path executions that passed the guard (short-circuits excluded). */
  fullRuns: number;
  /** Identical retries answered from the guard instead of re-running. */
  shortCircuits: number;
  disabled: boolean;
}

/** Entries kept per run; the oldest is evicted past this (a run rarely loops on many edits). */
export const MAX_REPEAT_ENTRIES = 64;
const SUMMARY_CHARS = 160;

/** Recovery direction per tool, appended to the attempt-2 note. */
const RECOVERY_HINTS: Readonly<Record<string, string>> = {
  str_replace:
    'build the corrected edit from the closest lines shown in the previous result, or re-read the region first',
  multi_edit:
    'build the corrected edit from the closest lines shown in the previous result, or re-read the region first',
  replace_lines: 're-read the range with anchors: true to get fresh line tags, then retry',
  write_file: 'fix the reported problem in the content before retrying',
};

export function createRepeatGuardState(): RepeatGuardState {
  return {
    entries: new Map(),
    fullRuns: 0,
    shortCircuits: 0,
    disabled: process.env.OMNEXX_REPEAT_GUARD === 'off',
  };
}

/** The run's guard state, created on first use (contexts are per-run and mutable). */
export function repeatGuardState(ctx: { repeatGuard?: RepeatGuardState }): RepeatGuardState {
  ctx.repeatGuard ??= createRepeatGuardState();
  return ctx.repeatGuard;
}

/** Content fingerprint of a target file: exact, so any byte change resets the guard. */
export function fileFingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Fingerprint for a target file that does not exist yet (write_file creates). */
export const ABSENT_FINGERPRINT = 'absent';

/** Stable hash of a tool call's arguments (object key order does not matter). */
export function argsHash(args: unknown): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex').slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** The failure's first informative line, clipped (miss payloads open with a `miss: true` tag). */
export function summarizeFailure(content: string): string {
  const line =
    content
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && l !== 'miss: true') ?? 'the call failed';
  return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS - 1)}…` : line;
}

function entryKey(tool: string, abs: string, hash: string): string {
  // Normalize so path spellings (./src/a.ts vs src/a.ts) collide even if a caller
  // hands over a non-canonical absolute path.
  return `${tool}\0${resolve(abs)}\0${hash}`;
}

export interface RepeatHit {
  content: string;
  miss: boolean;
}

/**
 * Answer an identical retry from the guard, or return undefined to run the full path.
 * A fingerprint mismatch means the file changed since the failure: the entry is dropped
 * and the call runs for real.
 */
export function checkRepeat(
  state: RepeatGuardState,
  tool: string,
  abs: string,
  hash: string,
  fingerprint: string,
  displayPath: string,
): RepeatHit | undefined {
  if (state.disabled) return undefined;
  const key = entryKey(tool, abs, hash);
  const entry = state.entries.get(key);
  if (!entry) return undefined;
  if (entry.fingerprint !== fingerprint) {
    state.entries.delete(key);
    return undefined;
  }
  entry.attempts++;
  state.shortCircuits++;
  return { content: renderRepeatNote(tool, displayPath, entry), miss: entry.miss };
}

/** Record a full-path failure so an identical retry on the unchanged file short-circuits. */
export function recordRepeatFailure(
  state: RepeatGuardState,
  tool: string,
  abs: string,
  hash: string,
  fingerprint: string,
  content: string,
  miss: boolean,
): void {
  if (state.disabled) return;
  state.entries.set(entryKey(tool, abs, hash), {
    abs: resolve(abs),
    fingerprint,
    attempts: 1,
    summary: summarizeFailure(content),
    miss,
  });
  while (state.entries.size > MAX_REPEAT_ENTRIES) {
    const oldest = state.entries.keys().next().value;
    if (oldest === undefined) break;
    state.entries.delete(oldest);
  }
}

/** A successful edit to a file resets its repeat counters (the file's state moved on). */
export function clearRepeatForFile(state: RepeatGuardState | undefined, abs: string): void {
  if (!state) return;
  const target = resolve(abs);
  for (const [key, entry] of state.entries) {
    if (entry.abs === target) state.entries.delete(key);
  }
}

function renderRepeatNote(tool: string, displayPath: string, entry: RepeatEntry): string {
  const head = `repeated failure: this exact ${tool} call already failed on ${displayPath} and the file is unchanged, so it was not re-run (attempt ${entry.attempts}). Previous failure: ${entry.summary}`;
  if (entry.attempts >= 3) {
    return `${head} Stop retrying this edit — re-orient first (outline ${displayPath}, or read_symbol the target), then make a different edit.`;
  }
  const hint = RECOVERY_HINTS[tool] ?? 'change the approach before retrying';
  return `${head} Change the approach: ${hint} — the same arguments will fail the same way.`;
}
