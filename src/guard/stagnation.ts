import { createHash } from 'node:crypto';
import { compareCodeUnits } from '../providers/cache-pinning.js';

/**
 * Stagnation signatures + soft-hint tracker (Round 14).
 *
 * The hard in-cycle guard (InCycleWatch in stuck.ts) ends a cycle when the same call
 * repeats `repeated_tool_call` times. Two gaps made that late or never:
 *  - signatures were byte-exact JSON, so a search loop with trivially varied queries
 *    ('fooBar', 'foo_bar', 'FooBar()') never accumulated a streak — only the 15-turn
 *    no-edits backstop eventually fired;
 *  - errored calls were never counted, so an identical failing command (or an
 *    edit → test-fail → edit loop that never changes the failure) looped until the
 *    same backstop.
 *
 * This module canonicalizes calls into stagnation signatures (cosmetic variance
 * collapses), derives stable error signatures, and tracks streaks so tools can
 * append a specific recovery hint to the result at the 2nd repeat — one full turn
 * before the hard guard fires at the 3rd.
 */

export type CallOutcome = 'ok' | 'empty' | 'error';

export interface ObservedCall {
  name: string;
  input: unknown;
  /** Full result text when available; used for outcome hashing and error signatures. */
  result?: string;
  outcome: CallOutcome;
}

export interface StagnationHint {
  kind: 'repeat' | 'empty' | 'error' | 'error_after_edits' | 'alternation';
  /** Streak length including the call that triggered the hint. */
  count: number;
  /** Model-facing hint, ≤200 chars: names the pattern, the count, one concrete next action. */
  text: string;
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** Stable stringify: object keys sorted code-unit order at every depth. */
export function stableStringify(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort(compareCodeUnits);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

/** Split an identifier-ish string into lowercase word tokens: camelCase, snake_case, punctuation. */
export function patternTokens(pattern: string): string[] {
  const spaced = pattern
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  const tokens = spaced.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  return [...new Set(tokens)].sort(compareCodeUnits);
}

/** Cosmetic command normalization: whitespace runs and trailing separators only. */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ').replace(/;+$/, '').trim();
}

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * The stagnation signature of a tool call: near-identical repeats share one.
 * Search patterns collapse to their token family (scope stays in the key: dropping
 * the path filter is a genuinely different search, and is the suggested recovery).
 * Long string fields (edit bodies) are hashed so keys stay small.
 */
export function callSignature(name: string, input: unknown): string {
  const rec = asRecord(input);
  if (name === 'search') {
    const tokens = patternTokens(str(rec.pattern) || str(rec.query));
    const scope = str(rec.path) || '.';
    const glob = str(rec.glob);
    return `search:${tokens.join(' ')}@${scope}${glob ? `|${glob}` : ''}`;
  }
  if (name === 'bash') {
    return `bash:${normalizeCommand(str(rec.command))}`;
  }
  const hashed = Object.fromEntries(
    Object.entries(rec).map(([k, v]) => [
      k,
      typeof v === 'string' && v.length > 120 ? `sha:${sha(v)}` : v,
    ]),
  );
  return `${name}:${stableStringify(hashed)}`;
}

/** Human-readable label for hints: the pattern/command/path the model will recognize. */
export function callLabel(name: string, input: unknown): string {
  const rec = asRecord(input);
  if (name === 'search') return `search '${clip(str(rec.pattern) || str(rec.query), 40)}'`;
  if (name === 'bash') return `\`${clip(normalizeCommand(str(rec.command)), 48)}\``;
  const path = str(rec.path);
  return path ? `${name} ${clip(path, 48)}` : name;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/**
 * Stable signature of a failure: volatile bits (durations, timestamps, line:col
 * positions that shift as edits land) are normalized away so the same failure
 * keeps one signature across fix attempts, while a different failure differs.
 */
export function errorSignature(result: string): string {
  const lines = result
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 6)
    .map((l) =>
      l
        .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m)\b/g, '<t>')
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?\b/g, '<ts>')
        .replace(/:\d+:\d+\b/g, ':<pos>')
        .replace(/\b[0-9a-f]{12,}\b/g, '<hex>')
        .replace(/\s+/g, ' '),
    );
  return sha(lines.join('\n'));
}

/** First meaningful line of a failure, for hint text. */
export function errorHeadline(result: string): string {
  const line =
    result
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('[')) ?? 'error';
  return clip(line.replace(/\s+/g, ' '), 70);
}

interface Streak {
  count: number;
  outcome: CallOutcome;
  resultHash: string;
  errSig: string;
  /** Edits observed since this streak began (error streaks only; ok streaks reset on edit). */
  editsSince: number;
  label: string;
  hinted: boolean;
}

export interface StreakInfo {
  sig: string;
  count: number;
  outcome: CallOutcome;
  editsSince: number;
  label: string;
  /** Set when the last 4 calls alternate between two signatures with no edit between. */
  alternation?: { aSig: string; bSig: string; aLabel: string; bLabel: string };
}

/**
 * The shared streak engine behind both intervention levels: tools append a soft
 * hint at the 2nd repeat (StagnationTracker), the hard InCycleWatch guard ends
 * the cycle at the configured threshold. One engine, one set of reset rules:
 *  - an edit clears ok/empty streaks (state changed; re-checking is work);
 *  - error streaks survive edits but count them — the same failure after edits
 *    is exactly the edit→test loop;
 *  - a changed result hash or changed error signature resets the streak;
 *  - a success after failures resets the error streak.
 */
export class StreakEngine {
  private readonly streaks = new Map<string, Streak>();
  private sequence: string[] = [];

  noteEdit(): void {
    for (const [key, s] of this.streaks) {
      if (s.outcome === 'error') s.editsSince += 1;
      else this.streaks.delete(key);
    }
    this.sequence = [];
  }

  observe(call: ObservedCall): StreakInfo {
    const sig = callSignature(call.name, call.input);
    const resultHash = call.result === undefined ? '' : sha(call.result);
    const errSig = call.outcome === 'error' ? errorSignature(call.result ?? '') : '';

    const existing = this.streaks.get(sig);
    const continues =
      existing?.outcome === call.outcome &&
      (call.outcome === 'error'
        ? existing.errSig === errSig
        : call.outcome === 'empty' || existing.resultHash === resultHash);
    const streak: Streak = continues
      ? existing
      : {
          count: 0,
          outcome: call.outcome,
          resultHash,
          errSig,
          editsSince: 0,
          label: callLabel(call.name, call.input),
          hinted: false,
        };
    if (!continues) this.streaks.set(sig, streak);
    streak.count += 1;

    this.sequence.push(sig);
    if (this.sequence.length > 8) this.sequence.shift();

    const info: StreakInfo = {
      sig,
      count: streak.count,
      outcome: streak.outcome,
      editsSince: streak.editsSince,
      label: streak.label,
    };
    const alt = this.alternation();
    if (alt) info.alternation = alt;
    return info;
  }

  /** Mark a streak's soft hint as delivered so it fires once per streak. */
  markHinted(sig: string): void {
    const s = this.streaks.get(sig);
    if (s) s.hinted = true;
  }

  isHinted(sig: string): boolean {
    return this.streaks.get(sig)?.hinted ?? false;
  }

  /** A-B-A-B over the last 4 observed calls with no edit between (noteEdit clears the sequence). */
  private alternation(): StreakInfo['alternation'] {
    const s = this.sequence;
    if (s.length < 4) return undefined;
    const [a, b, a2, b2] = s.slice(-4) as [string, string, string, string];
    if (a !== a2 || b !== b2 || a === b) return undefined;
    const sa = this.streaks.get(a);
    const sb = this.streaks.get(b);
    if (!sa || !sb) return undefined;
    return { aSig: a, bSig: b, aLabel: sa.label, bLabel: sb.label };
  }
}

/**
 * Per-cycle soft-hint tracker for the tools layer. Tools call `observe` after
 * producing a result and append the returned hint (if any) to that result;
 * `recordEdit` in the edit tools calls `noteEdit`. Hints fire at the 2nd repeat
 * of a streak — one turn before the hard guard's threshold.
 */
export class StagnationTracker {
  private readonly engine = new StreakEngine();

  noteEdit(): void {
    this.engine.noteEdit();
  }

  observe(call: ObservedCall): StagnationHint | undefined {
    const info = this.engine.observe(call);
    if (info.count >= 2 && !this.engine.isHinted(info.sig)) {
      this.engine.markHinted(info.sig);
      return this.hintFor(info, call);
    }
    if (info.alternation) {
      const { aSig, bSig, aLabel, bLabel } = info.alternation;
      if (!this.engine.isHinted(aSig) && !this.engine.isHinted(bSig)) {
        this.engine.markHinted(aSig);
        this.engine.markHinted(bSig);
        return {
          kind: 'alternation',
          count: 2,
          text: cap(
            `[stagnation] alternating ${aLabel} / ${bLabel} with no state change. Pick one path and commit to it, or change the approach instead of switching back and forth.`,
          ),
        };
      }
    }
    return undefined;
  }

  private hintFor(info: StreakInfo, call: ObservedCall): StagnationHint {
    const n = info.count;
    if (info.outcome === 'empty') {
      return {
        kind: 'empty',
        count: n,
        text: cap(
          `[stagnation] ${info.label} returned 0 results ${n}× (minor variations count as the same search). Broaden: drop the path filter, search one shorter distinctive token, or outline the likely file.`,
        ),
      };
    }
    if (info.outcome === 'error') {
      const head = errorHeadline(call.result ?? '');
      if (info.editsSince > 0) {
        return {
          kind: 'error_after_edits',
          count: n,
          text: cap(
            `[stagnation] same failure after ${info.editsSince} edit${info.editsSince === 1 ? '' : 's'}: ${head}. The edits are not affecting it — read the failing assertion and question the fix's assumption.`,
          ),
        };
      }
      return {
        kind: 'error',
        count: n,
        text: cap(
          `[stagnation] ${info.label} failed identically ${n}×: ${head}. Nothing changed between runs; fix the cause or change the command before re-running.`,
        ),
      };
    }
    return {
      kind: 'repeat',
      count: n,
      text: cap(
        `[stagnation] ${info.label} returned identical output ${n}× with no edits between. Nothing changed; act on what you have or target something different.`,
      ),
    };
  }
}

function cap(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 199)}…`;
}

/** Lazily attach a tracker to a tool context (mirrors the ctx.reads pattern). */
export function trackerFor(ctx: { stagnation?: StagnationTracker }): StagnationTracker {
  ctx.stagnation ??= new StagnationTracker();
  return ctx.stagnation;
}

/** Append a hint to a tool result body, when one fired. */
export function withHint(body: string, hint: StagnationHint | undefined): string {
  return hint ? `${body}\n${hint.text}` : body;
}
