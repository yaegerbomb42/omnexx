import type { OmnexxConfig } from '../config/schema.js';
import type { PlanNode } from '../core/plan.js';
import type { FileChange } from '../git/repo.js';
import { blobAt, hashWorkingFile } from '../git/repo.js';
import { errorHeadline, StreakEngine, type CallOutcome } from './stagnation.js';

export type StuckSignal =
  'consecutive_rejections' | 'repeated_signature' | 'task_cycles' | 'oscillation' | InCycleSignal;

/** Signals the agent loop raises mid-cycle (plan §3.10); each ends the cycle early. */
export const IN_CYCLE_SIGNALS = [
  'repeated_tool_call',
  'no_edits',
  'token_burn',
  'poisoned_request',
  /** Nothing happened for stuck.max_silence: a hung model call or command. */
  'hung',
] as const;
export type InCycleSignal = (typeof IN_CYCLE_SIGNALS)[number];

export function isInCycleSignal(s: string): s is InCycleSignal {
  return (IN_CYCLE_SIGNALS as readonly string[]).includes(s);
}

export interface InCycleLimits {
  repeatedToolCall: number;
  noEditTurns: number;
  /** Absolute token threshold for burn, or undefined until there's enough cycle history. */
  burnTokens: number | undefined;
}

/**
 * Tracks one cycle's tool calls and edits. `afterTurn` returns a finding once a limit is hit.
 *
 * Calls are compared by stagnation signature (see stagnation.ts), not byte identity:
 * cosmetic variance collapses (search token families, normalized commands), so a loop
 * with trivially varied queries still accumulates a streak. Outcomes matter as much as
 * identity: re-reading a file that changed between reads (different result) resets the
 * streak. Errored calls count under their error signature — retrying after a change
 * resets it, but the identical failure repeated (including across edits that never
 * change it) is a loop, and the finding says which kind it is and what to do instead.
 * The tools layer surfaces the same streaks one repeat earlier as soft hints.
 */
export class InCycleWatch {
  private readonly engine = new StreakEngine();
  private lastEditTurn = 0;
  private lastEdits = 0;

  constructor(
    private readonly limits: InCycleLimits,
    private readonly editCount: () => number,
  ) {}

  afterTurn(
    turn: number,
    cycleTokens: number,
    calls: readonly { name: string; input: unknown; result?: string; isError?: boolean }[],
  ): (StuckFinding & { signal: InCycleSignal }) | undefined {
    const edits = this.editCount();
    if (edits > this.lastEdits) {
      this.lastEdits = edits;
      this.lastEditTurn = turn;
      // Files changed: re-checking is work, not a loop — ok streaks reset. Error
      // streaks survive and count the edit: the same failure afterwards is the loop.
      this.engine.noteEdit();
    }
    for (const c of calls) {
      const outcome: CallOutcome = c.isError
        ? 'error'
        : c.name === 'search' && isEmptySearchResult(c.result)
          ? 'empty'
          : 'ok';
      const info = this.engine.observe({
        name: c.name,
        input: c.input,
        ...(c.result !== undefined ? { result: c.result } : {}),
        outcome,
      });
      if (info.count >= this.limits.repeatedToolCall) {
        return { signal: 'repeated_tool_call', detail: repeatDetail(info, c.result) };
      }
      if (info.alternation) {
        return {
          signal: 'repeated_tool_call',
          detail: `alternating ${info.alternation.aLabel} / ${info.alternation.bLabel} with no state change; pick one path instead of switching back and forth`,
        };
      }
    }
    if (turn - this.lastEditTurn >= this.limits.noEditTurns)
      return {
        signal: 'no_edits',
        detail: `${turn - this.lastEditTurn} turns without editing a file`,
      };
    const burn = this.limits.burnTokens;
    if (burn !== undefined && edits === 0 && cycleTokens > burn)
      return {
        signal: 'token_burn',
        detail: `${cycleTokens} tokens with no edit, over the ${burn}-token burn limit`,
      };
    return undefined;
  }
}

/** The search tool's zero-result body (optionally behind its invalid-regex note). */
function isEmptySearchResult(result: string | undefined): boolean {
  if (result === undefined) return false;
  const t = result.trim();
  return t === 'no matches' || (t.startsWith('(not a valid regex') && t.endsWith('no matches'));
}

/** Specific finding detail: the pattern, the count, and the concrete next move. */
function repeatDetail(
  info: { count: number; outcome: CallOutcome; editsSince: number; label: string },
  result: string | undefined,
): string {
  if (info.outcome === 'empty')
    return `${info.label} returned 0 results ${info.count} times (minor variations counted as the same search); broaden the pattern or drop the path filter`;
  if (info.outcome === 'error') {
    const head = errorHeadline(result ?? '');
    return info.editsSince > 0
      ? `same failure after ${info.editsSince} edit${info.editsSince === 1 ? '' : 's'}: ${head} — the edits are not affecting it; read the failing assertion and question the fix's assumption`
      : `${info.label} failed identically ${info.count} times: ${head}; nothing changed between runs, fix the cause or change the command`;
  }
  return `${info.label} returned identical output ${info.count} times with no edits between; act on what you have or target something different`;
}

export interface IdleCycleInput {
  verdict: 'accept' | 'reject';
  /** Files changed vs lastGreen at verify time. */
  diffFiles: number;
  /** The cycle was cut short by a budget cap: an interruption, not stuckness. */
  budgetCut: boolean;
  /** A task check ran and failed: new information for the next attempt, not idleness. */
  checksFailed: boolean;
}

/**
 * Run-level doom-loop detector: a cycle is idle when it was rejected with no diff, no
 * budget interruption, and no failing check. An accepted cycle is progress (a task
 * completed, or a commit landed), and a cycle with a diff attempted real work, even if
 * rejected — so neither counts. The supervisor ends the run as `stuck` after
 * `stuck.max_idle_cycles` consecutive idle cycles.
 */
export function isIdleCycle(o: IdleCycleInput): boolean {
  return o.verdict === 'reject' && o.diffFiles === 0 && !o.budgetCut && !o.checksFailed;
}

/** Burn threshold from earlier cycles' token totals; needs at least 3 of them. */
export function burnThreshold(history: readonly number[], factor: number): number | undefined {
  if (history.length < 3) return undefined;
  const sorted = [...history].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return Math.round(median * factor);
}

export interface StuckFinding {
  signal: StuckSignal;
  detail: string;
}

/**
 * A→B→A detection by content hash (plan §3.10): the candidate puts every file it changes back
 * to the exact blob it had at an earlier green commit, undoing what was accepted since then.
 */
export async function detectOscillation(
  cwd: string,
  lastGreen: string,
  earlierGreens: readonly string[],
  changes: readonly FileChange[],
): Promise<StuckFinding | undefined> {
  if (!changes.length) return undefined;
  const now = new Map<string, string | undefined>();
  const atLast = new Map<string, string | undefined>();
  for (const c of changes) {
    now.set(c.path, c.status === 'D' ? undefined : await hashWorkingFile(cwd, c.path));
    atLast.set(c.path, await blobAt(cwd, lastGreen, c.path));
  }
  for (const g of earlierGreens) {
    if (g === lastGreen) continue;
    let reverts = true;
    for (const c of changes) {
      const then = await blobAt(cwd, g, c.path);
      if (then !== now.get(c.path) || then === atLast.get(c.path)) {
        reverts = false;
        break;
      }
    }
    if (reverts) {
      return {
        signal: 'oscillation',
        detail: `diff restores ${changes.map((c) => c.path).join(', ')} to their content at ${g.slice(0, 10)}, undoing accepted work`,
      };
    }
  }
  return undefined;
}

/** Signals over one task's history, evaluated after RECORD. */
export function taskStuckSignals(task: PlanNode, stuck: OmnexxConfig['stuck']): StuckFinding[] {
  const out: StuckFinding[] = [];
  if (task.consecutiveRejections >= stuck.max_consecutive_rejections) {
    out.push({
      signal: 'consecutive_rejections',
      detail: `${task.consecutiveRejections} rejections in a row`,
    });
  }
  const last = task.failureSignatures.at(-1);
  if (last) {
    const same = task.failureSignatures.filter((s) => s === last).length;
    if (same >= stuck.max_same_signature)
      out.push({ signal: 'repeated_signature', detail: `same failure ${same} times` });
  }
  const onRung = task.attempts - task.rungStartedAt;
  if (onRung >= stuck.max_task_cycles && task.status !== 'done') {
    out.push({ signal: 'task_cycles', detail: `${onRung} cycles without finishing` });
  }
  return out;
}
