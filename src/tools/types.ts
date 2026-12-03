import type { z } from 'zod';
import type { EventLog } from '../core/events.js';
import type { Executor } from '../core/exec.js';
import type { RunStore } from '../core/run-store.js';
import type { RunningContext } from '../core/running-context.js';
import type { PolicyContext } from '../security/command-policy.js';
import { OutsideRootError, type PathJail } from '../security/paths.js';
import type { Redactor } from '../security/redact.js';
import type { SandboxSession } from '../sandbox/session.js';
import type { SubagentResult } from '../agent/subagent.js';
import type { ContractGate } from '../core/contract.js';
import type { StagnationTracker } from '../guard/stagnation.js';

/** An agent card a helper plays: its instructions and the tools it asked for. */
export interface HelperCard {
  name: string;
  prompt: string;
  tools: readonly string[];
}

export interface ToolContext {
  /** Where `bash` runs: the host, or the run's sandbox. */
  exec?: Executor;
  /** Isolated sandbox execution session (Step 8.6). */
  sandbox?: SandboxSession;
  jail: PathJail;
  env: Record<string, string>;
  store: RunStore;
  events: EventLog;
  redactor: Redactor;
  policy: PolicyContext;
  cycle: number;
  /** 1-based model turn inside the cycle; the agent loop updates it before tools run. */
  turn?: number;
  maxCmdTimeoutMs: number;
  notesMaxTokens: number;
  today: string;
  signal?: AbortSignal;
  /** Counter for `cmd-<cycle>-<n>` log ids. */
  nextCommandId: () => string;
  /** Files the agent edited this cycle (for "no edits after K turns" and reporting). */
  edited: Set<string>;
  /**
   * Called on every successful edit, including repeat edits to a file already in `edited`: the
   * no-edits stuck signal needs edit operations, not distinct files.
   */
  onEdit?: (path: string) => void;
  /**
   * Content hashes of what `read` has already returned this cycle, by path and range. A repeat
   * read of unchanged content gets a one-line pointer instead of the same text again. Cleared
   * whenever old tool results are elided or compacted, since the earlier copy is then gone.
   */
  reads?: Map<string, string>;
  /**
   * Read-only bash result leases (`src/tools/bash-lease.ts`), created lazily by the bash
   * tool: an identical read-only command on an unchanged tree returns a 1-line pointer
   * (with the original log id, so compaction cannot strand it) instead of re-sending the
   * output. Scoped to this context object; never persisted.
   */
  bashLeases?: Map<string, string>;
  /**
   * Per-cycle stagnation tracker (guard/stagnation.ts): tools observe their calls and
   * append a soft recovery hint to the result at the 2nd repeat of a streak, one turn
   * before the hard in-cycle guard fires. Lazily created via trackerFor, like `reads`.
   */
  stagnation?: StagnationTracker;
  /**
   * Interactive chat only: ask the person at the keyboard to allow something the harness would
   * otherwise refuse (a path outside the repo, a command the policy denies). Unattended runs never
   * set it, so there nothing can be overridden.
   */
  ask?: (question: string) => Promise<boolean>;
  /** The current task's (or chat's) running context; unset where there is none. */
  runningContext?: RunningContext;
  /**
   * Runs a read-only child agent (the `task` and `agent` tools), optionally playing an agent
   * card. Unset inside a child: no recursion.
   */
  subagent?: (
    description: string,
    kind: SubagentKind,
    card?: HelperCard,
  ) => Promise<SubagentResult>;
  /**
   * Pre-flight acceptance contract gate: tracks target files, hypothesis, and verification command.
   * When active, file edits outside targetFiles are rejected.
   */
  contractGate?: ContractGate;
}

export const SUBAGENT_KINDS = ['explore', 'research', 'review'] as const;
export type SubagentKind = (typeof SUBAGENT_KINDS)[number];

export interface ToolOutput {
  content: string;
  isError?: boolean;
  /** The tool did the loop's job (e.g. the plan is written): end the loop after this turn. */
  final?: boolean;
  /** `str_replace` matched nothing. The loop copies this onto the `tool.call` event. */
  miss?: boolean;
  /** Read output answered from the re-read guard instead of the file's bytes. */
  savedTokens?: number;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** Read-only tools are the only ones the planner gets. */
  readOnly: boolean;
  /**
   * Safe to run at the same time as other concurrent calls from the same turn: it changes no
   * state at all (not even notes or the todo list). Unset means the call runs on its own.
   */
  concurrent?: boolean;
  /** Tidy model input before validation (shape slips only; meaning is still validated). */
  normalize?: (input: unknown) => unknown;
  run(input: z.infer<S>, ctx: ToolContext): Promise<ToolOutput>;
}

export const ok = (content: string): ToolOutput => ({ content });

/** `jail.resolve`, but a path outside the repo can be allowed by the person, when `ask` is set. */
export async function resolvePath(
  ctx: ToolContext,
  path: string,
  mode: 'read' | 'write',
): Promise<string> {
  try {
    return ctx.jail.resolve(path, mode);
  } catch (err) {
    if (
      err instanceof OutsideRootError &&
      ctx.ask &&
      (await ctx.ask(`${mode} ${path}? It is outside the repo.`))
    )
      return ctx.jail.resolve(path, mode, { allowOutside: true });
    throw err;
  }
}
export const fail = (content: string): ToolOutput => ({ content, isError: true });
