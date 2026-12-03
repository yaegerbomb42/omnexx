/**
 * Doom-loop circuit breaker for the think-first loop.
 *
 * After every execute pass the loop records a state node: the checked tree, which checks failed,
 * the individual failing tests (where a parser names them), and the diff size. Nodes are scored
 * (passing tests, then fewer failing checks, then a smaller diff). The breaker trips when two
 * passes in a row lower the score, or when a pass lands on a failure set seen before but not just
 * now (oscillation: fixing A breaks B, fixing B breaks A). The loop then rewinds the tree to the
 * best node, replaces the turns since with a short tombstone and re-thinks.
 */

import { compareCodeUnits } from '../providers/cache-pinning.js';

/** What one check measured, for scoring (all optional parts default to zero / empty). */
export interface PassState {
  /** Tests that passed, summed over gates whose parser counts them. */
  passed: number;
  /** Checks (gates, anti-cheat rules, task checks) that failed. */
  failingChecks: number;
  /** Ids of individual failures (tests, diagnostics): the "bitvector" of what is red. */
  failIds: readonly string[];
  /** Diagnostics (type/lint errors) among the failures. */
  diagnostics: number;
  /** Changed lines in the diff against the cycle's start. */
  diffSize: number;
}

export interface StateNode extends PassState {
  tree: string;
  pass: boolean;
  /** Conversation length right after the pass that produced this node. */
  messageCount: number;
  /** Agent's summary of that pass (what it tried), for the tombstone. */
  summary: string;
  /** Sorted, joined failure ids: equal keys mean the same set of things is red. */
  key: string;
}

export type TripReason = 'score-drop' | 'oscillation';

export interface Trip {
  reason: TripReason;
  best: StateNode;
  /** Nodes after the best one: what was tried since. */
  since: readonly StateNode[];
}

/** Consecutive score drops that trip the breaker. */
export const DROPS_TO_TRIP = 2;
/** Upper bound on the tombstone, in characters (~150 tokens). */
export const TOMBSTONE_CHARS = 600;

export const failKey = (ids: readonly string[]): string =>
  [...new Set(ids)].sort((a, b) => a.localeCompare(b)).join('\n');

/** Lexicographic score: positive when `a` is better than `b`. */
export function compareScore(a: PassState, b: PassState): number {
  return a.passed - b.passed || b.failingChecks - a.failingChecks || b.diffSize - a.diffSize;
}

/** The best node so far; the earliest wins a tie (less churn to undo). */
export function bestNode(nodes: readonly StateNode[]): StateNode | undefined {
  return nodes.reduce<StateNode | undefined>(
    (best, n) => (!best || compareScore(n, best) > 0 ? n : best),
    undefined,
  );
}

function tripReason(nodes: readonly StateNode[]): TripReason | undefined {
  const cur = nodes.at(-1);
  if (!cur || cur.pass) return undefined;
  // A failure set seen before, but not on the previous pass (an immediate repeat is the loop's
  // existing "same failure twice" re-think): the agent is going in circles.
  if (cur.key && nodes.slice(0, -2).some((n) => !n.pass && n.key === cur.key)) return 'oscillation';
  const tail = nodes.slice(-(DROPS_TO_TRIP + 1));
  if (tail.length < DROPS_TO_TRIP + 1) return undefined;
  const dropping = tail.slice(1).every((n, i) => {
    const prev = tail[i];
    return prev !== undefined && compareScore(n, prev) < 0;
  });
  return dropping ? 'score-drop' : undefined;
}

/** Whether the latest node trips the breaker, and where to rewind to. */
export function checkTrip(nodes: readonly StateNode[]): Trip | undefined {
  const reason = tripReason(nodes);
  if (!reason) return undefined;
  const best = bestNode(nodes);
  if (!best || best === nodes.at(-1)) return undefined;
  return { reason, best, since: nodes.slice(nodes.indexOf(best) + 1) };
}

const oneLine = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** A compact note that replaces the pruned turns: what was tried, what it broke, don't repeat. */
export function tombstone(trip: Trip): string {
  const best = trip.best;
  const bestIds = new Set(best.failIds);
  const broke = [...new Set(trip.since.flatMap((n) => n.failIds))].filter((id) => !bestIds.has(id));
  const why =
    trip.reason === 'oscillation'
      ? 'it went in circles (a failure set came back)'
      : 'the checks got worse twice in a row';
  const tried = trip.since.map((n) => oneLine(n.summary, 90)).filter(Boolean);
  const parts = [
    `[harness] Rewound ${trip.since.length} pass(es) to the best tree so far because ${why}.`,
    tried.length ? `Tried: ${tried.join(' / ')}.` : '',
    broke.length ? `It broke: ${broke.slice(0, 5).join(', ')}.` : '',
    "Don't repeat this approach.",
  ];
  const text = parts.filter(Boolean).join(' ');
  return text.length > TOMBSTONE_CHARS ? `${text.slice(0, TOMBSTONE_CHARS - 1)}…` : text;
}

/** A failed action, fingerprinted by what was run and what came back, so identical failures are recognized. */
export interface ActionFingerprint {
  readonly tool: string;
  readonly args: string;
  readonly result: string;
}

/** What to try instead of doing the same thing again. */
export type TripStrategy = 'different-approach' | 'wider-read' | 'subagent';

/** Strategies tried in order as a fingerprint repeats past the trip threshold. */
export const TRIP_STRATEGIES: readonly TripStrategy[] = [
  'different-approach',
  'wider-read',
  'subagent',
];

/** The identical (tool, args, result) failure twice is a coincidence; the third is a pattern. */
export const REPEAT_TRIP = 3;

/** Average tokens (input + output) one failed action attempt burns; used for waste math. */
export const AVG_ATTEMPT_TOKENS = 1500;

/** A strategy change forced when an action keeps failing identically. */
export interface StrategyChange {
  /** The exact (tool, args, result) fingerprint that kept coming back. */
  readonly fingerprint: string;
  /** How many times the failure has repeated so far. */
  readonly repeats: number;
  /** What the loop should try instead of doing the same thing again. */
  readonly strategy: TripStrategy;
}

const fingerprintOf = (a: ActionFingerprint): string => `${a.tool}\u0000${a.args}\u0000${a.result}`;

/**
 * One structured dead end: a tool call that already failed with these exact arguments.
 * Entries key on (toolName, argsHash, targetPath); the normalized error signature is
 * what the model sees in block messages and the pinned trajectory header.
 */
export interface DeadEndEntry {
  toolName: string;
  /** Repo-relative target path extracted from the call args ('' when none). */
  targetPath: string;
  /** Normalized error signature (see {@link normalizeErrorSig}). */
  errorSig: string;
  /** Stable hash of the call arguments; identical args hash identically. */
  argsHash: string;
  /** Real failures plus short-circuits recorded against this entry. */
  count: number;
  /** Short-circuits since the last real execution (escape hatch counter). */
  shortCircuits: number;
  /** Loop turn of the last real failure. */
  lastTurn: number;
}

/** Structured-entry capacity; oldest entries (by lastTurn) evict beyond this. */
export const DEAD_END_CAP = 32;
/** Short-circuits per entry before one real execution is allowed again. */
export const DEAD_END_SHORT_CIRCUIT_LIMIT = 3;
/** Failures matching this are recorded but never short-circuited (transient causes). */
const TRANSIENT_ERROR_RE = /timeout|timed out|econn|rate.?limit/;

/**
 * Normalize an error message into a stable signature: first lines only, lowercased,
 * absolute paths reduced to basenames, `:line:col` stripped, standalone numbers folded
 * to `#`, whitespace collapsed, capped at 120 chars. The same failure at a different
 * line or with a different count produces the same signature.
 */
export function normalizeErrorSig(raw: string): string {
  const head = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ')
    .toLowerCase();
  const basenamed = head.replace(/(?:[a-z]:)?(?:\/[^\s:'"()[\]]+)+/g, (m) => {
    const segments = m.split('/').filter(Boolean);
    return segments.at(-1) ?? m;
  });
  return basenamed
    .replace(/:\d+:\d+/g, '')
    .replace(/:\d+\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** JSON with recursively sorted object keys (mirrors providers' stableJsonStringify). */
function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') {
    // JSON.stringify yields undefined only for these inputs.
    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') {
      return 'undefined';
    }
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

/** Short stable hash of a tool call's arguments (the `args` half of a fingerprint). */
export function deadEndArgsHash(input: unknown): string {
  let h = 0x811c9dc5;
  const text = stableStringify(input);
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const PATH_FIELDS = [
  'path',
  'file',
  'file_path',
  'filepath',
  'filePath',
  'target',
  'filename',
] as const;

const normalizeRelPath = (p: string): string =>
  p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');

/**
 * The repo-relative path a tool call targets, or '' when none is extractable. Reads the
 * usual path fields (and the first entry of a batched `files` list); for shell tools,
 * takes the first path-like token of the command, resolved against `cwd` when given.
 */
export function extractTargetPath(toolName: string, input: unknown, cwd?: string): string {
  if (typeof input !== 'object' || input === null) return '';
  const rec = input as Record<string, unknown>;
  for (const field of PATH_FIELDS) {
    const v = rec[field];
    if (typeof v === 'string' && v.trim()) return normalizeRelPath(v.trim());
  }
  if (Array.isArray(rec.files)) {
    for (const f of rec.files) {
      if (typeof f === 'string' && f.trim()) return normalizeRelPath(f.trim());
      if (typeof f === 'object' && f !== null) {
        const p = (f as Record<string, unknown>).path;
        if (typeof p === 'string' && p.trim()) return normalizeRelPath(p.trim());
      }
    }
  }
  if (toolName === 'bash' || toolName === 'shell' || toolName === 'run') {
    const cmd = rec.command;
    if (typeof cmd !== 'string') return '';
    for (const raw of cmd.split(/\s+/)) {
      const token = raw.replace(/^['"(`]+|['"`) ,;]+$/g, '');
      if (!token || token.startsWith('-') || token.includes('://')) continue;
      if (!token.includes('/') && !/\.[a-z]{1,5}$/i.test(token)) continue;
      if (/^[a-z_][a-z0-9_]*=/i.test(token)) continue; // env assignment, not a path
      const norm = token.replace(/\\/g, '/');
      if (norm.startsWith('/')) {
        if (!cwd) return '';
        const root = cwd.replace(/\\/g, '/').replace(/\/$/, '');
        return norm.startsWith(`${root}/`) ? norm.slice(root.length + 1) : '';
      }
      return normalizeRelPath(norm);
    }
  }
  return '';
}

/** Extra wording appended to a block message once an entry passes the trip threshold. */
const STRATEGY_SUFFIX: Partial<Record<TripStrategy, string>> = {
  'wider-read': ' Read the target and its neighbors before retrying.',
  subagent: ' Consider delegating this to a subagent (task tool).',
};

/**
 * Ledger of failing-action fingerprints. Detects the identical (tool, args, result) failure
 * repeating and forces a strategy change on the third occurrence, so the loop stops hammering a
 * dead end. The fingerprint is O(1) per record, so it never adds meaningful latency or context.
 *
 * Extended with structured dead-end entries (the negative-constraint ledger): `check`
 * short-circuits a repeat of an already-failed call before it executes, keyed on
 * (tool, argsHash, targetPath) with a normalized error signature. Callers pass
 * `args = deadEndArgsHash(input)` and `result = normalizeErrorSig(error)` so fingerprints
 * stay stable across line numbers and counts. Entries persist across cycles (constructor
 * seeding + {@link DoomLedger.toJSON}) and render into the pinned trajectory header.
 */
export class DoomLedger {
  private readonly counts = new Map<string, number>();
  private readonly deadEnd = new Set<string>();
  private list: DeadEndEntry[] = [];

  constructor(entries: readonly DeadEndEntry[] = []) {
    for (const e of entries) {
      this.list.push({ ...e });
      const fp = fingerprintOf({ tool: e.toolName, args: e.argsHash, result: e.errorSig });
      this.counts.set(fp, e.count);
      if (e.count >= REPEAT_TRIP) this.deadEnd.add(fp);
    }
  }

  /**
   * Record a failed action. Returns a strategy change once it has repeated three times.
   * With `meta`, also upserts the structured entry the short-circuit matches on.
   */
  record(
    action: ActionFingerprint,
    meta?: { targetPath?: string; turn?: number },
  ): StrategyChange | undefined {
    const fingerprint = fingerprintOf(action);
    const n = (this.counts.get(fingerprint) ?? 0) + 1;
    this.counts.set(fingerprint, n);
    if (n === REPEAT_TRIP) this.deadEnd.add(fingerprint);
    if (meta) {
      const targetPath = meta.targetPath ?? '';
      const existing = this.find(action.tool, action.args, targetPath);
      if (existing) {
        existing.errorSig = normalizeErrorSig(action.result);
        existing.count += 1;
        existing.shortCircuits = 0;
        if (meta.turn !== undefined) existing.lastTurn = meta.turn;
      } else {
        this.list.push({
          toolName: action.tool,
          targetPath,
          errorSig: normalizeErrorSig(action.result),
          argsHash: action.args,
          count: 1,
          shortCircuits: 0,
          lastTurn: meta.turn ?? 0,
        });
        if (this.list.length > DEAD_END_CAP) {
          let oldest = 0;
          for (let i = 1; i < this.list.length; i += 1) {
            if ((this.list[i]?.lastTurn ?? 0) < (this.list[oldest]?.lastTurn ?? 0)) oldest = i;
          }
          this.list.splice(oldest, 1);
        }
      }
    }
    if (n < REPEAT_TRIP) return undefined;
    const strategy =
      TRIP_STRATEGIES[(n - REPEAT_TRIP) % TRIP_STRATEGIES.length] ?? 'different-approach';
    return { fingerprint, repeats: n, strategy };
  }

  /** The structured entry for a call identity, if one is recorded. */
  find(tool: string, argsHash: string, targetPath: string): DeadEndEntry | undefined {
    return this.list.find(
      (e) => e.toolName === tool && e.argsHash === argsHash && e.targetPath === targetPath,
    );
  }

  /**
   * Pre-execution check: the block message when this exact call already failed, else
   * undefined (execute normally). Blocking increments the entry; after
   * {@link DEAD_END_SHORT_CIRCUIT_LIMIT} blocks one real execution is allowed (state may
   * have changed) and the block counter resets. Transient failures never block.
   */
  check(tool: string, argsHash: string, targetPath: string): string | undefined {
    const entry = this.find(tool, argsHash, targetPath);
    if (!entry) return undefined;
    if (TRANSIENT_ERROR_RE.test(entry.errorSig)) return undefined;
    if (entry.shortCircuits >= DEAD_END_SHORT_CIRCUIT_LIMIT) {
      entry.shortCircuits = 0;
      return undefined;
    }
    entry.shortCircuits += 1;
    entry.count += 1;
    const suffix =
      entry.count >= REPEAT_TRIP
        ? (STRATEGY_SUFFIX[
            TRIP_STRATEGIES[(entry.count - REPEAT_TRIP) % TRIP_STRATEGIES.length] ??
              'different-approach'
          ] ?? '')
        : '';
    return (
      `dead-end recorded: ${tool} on ${targetPath || '(no path)'} already failed ` +
      `(${entry.errorSig}) ×${String(entry.count)} — change approach: different arguments, ` +
      `a different tool, or read the target first${suffix}`
    );
  }

  /** A success with this call identity clears its dead end (and its fingerprints). */
  resolve(tool: string, argsHash: string, targetPath: string): void {
    this.list = this.list.filter(
      (e) => !(e.toolName === tool && e.argsHash === argsHash && e.targetPath === targetPath),
    );
    const prefix = `${tool}\u0000${argsHash}\u0000`;
    for (const fp of [...this.counts.keys()]) {
      if (fp.startsWith(prefix)) this.counts.delete(fp);
    }
    for (const fp of [...this.deadEnd]) {
      if (fp.startsWith(prefix)) this.deadEnd.delete(fp);
    }
  }

  /**
   * Clear shell verification dead-ends and entries for `targetPath` after a successful workspace write,
   * since editing source files can make previously failing tests/checks pass.
   */
  clearAfterWrite(targetPath?: string): void {
    const shellTools = new Set(['bash', 'shell', 'run']);
    const dropKey = (e: DeadEndEntry): boolean =>
      shellTools.has(e.toolName) || (Boolean(targetPath) && e.targetPath === targetPath);
    const dropped = this.list.filter(dropKey);
    if (!dropped.length) return;
    this.list = this.list.filter((e) => !dropKey(e));
    for (const e of dropped) {
      const prefix = `${e.toolName}\u0000${e.argsHash}\u0000`;
      for (const fp of [...this.counts.keys()]) {
        if (fp.startsWith(prefix)) this.counts.delete(fp);
      }
      for (const fp of [...this.deadEnd]) {
        if (fp.startsWith(prefix)) this.deadEnd.delete(fp);
      }
    }
  }

  /** Structured entries, most recent first. */
  get entries(): readonly DeadEndEntry[] {
    return [...this.list].sort((a, b) => b.lastTurn - a.lastTurn);
  }

  /** The `n` most recent entries (pinned-header rendering). */
  recent(n = 8): DeadEndEntry[] {
    return this.entries.slice(0, n).map((e) => ({ ...e }));
  }

  /** Serializable entries for run-state persistence. */
  toJSON(): DeadEndEntry[] {
    return this.list.map((e) => ({ ...e }));
  }

  /** How many times this exact failure has been recorded. */
  repeats(action: ActionFingerprint): number {
    return this.counts.get(fingerprintOf(action)) ?? 0;
  }

  /** Fingerprints that hit the trip threshold: confirmed dead ends. */
  get deadEnds(): readonly string[] {
    return [...this.deadEnd].sort(compareCodeUnits);
  }

  /** Attempts a breaker would have spared past its trip thresholds, across all fingerprints. */
  prevented(): number {
    let saved = 0;
    for (const count of this.counts.values()) {
      if (count > REPEAT_TRIP) saved += count - REPEAT_TRIP;
    }
    return saved;
  }
}

/**
 * Tokens the breaker spends on repeated failing attempts: each fingerprint is paid for up to the
 * trip threshold, after which a change is forced.
 */
export function repeatedTokens(actions: readonly ActionFingerprint[]): number {
  const counts = new Map<string, number>();
  let tokens = 0;
  for (const action of actions) {
    const fingerprint = fingerprintOf(action);
    const n = (counts.get(fingerprint) ?? 0) + 1;
    counts.set(fingerprint, n);
    if (n <= REPEAT_TRIP) tokens += AVG_ATTEMPT_TOKENS;
  }
  return tokens;
}

/** Tokens spent on all attempts without any breaker (the raw waste). */
export function baselineTokens(actions: readonly ActionFingerprint[]): number {
  return actions.length * AVG_ATTEMPT_TOKENS;
}
