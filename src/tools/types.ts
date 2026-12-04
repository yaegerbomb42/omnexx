import { stat } from 'node:fs/promises';
import type { z } from 'zod';
import type { SymbolLease } from '../agent/ast-context.js';
import type { EventLog } from '../core/events.js';
import type { Executor } from '../core/exec.js';
import type { RunStore } from '../core/run-store.js';
import type { RunningContext } from '../core/running-context.js';
import type { PolicyContext } from '../security/command-policy.js';
import { OutsideRootError, type PathJail } from '../security/paths.js';
import type { Redactor } from '../security/redact.js';
import type { SandboxSession } from '../sandbox/session.js';
import type { BashReplayState } from '../guard/bash-replay.js';
import type { SubagentResult } from '../agent/subagent.js';
import type { ContractGate } from '../core/contract.js';
import type { RepeatGuardState } from '../guard/repeat-failure.js';

/** An agent card a helper plays: its instructions and the tools it asked for. */
export interface HelperCard {
  name: string;
  prompt: string;
  tools: readonly string[];
}

export interface ToolContext {
  /** Where `bash` runs: the host, or the run's sandbox. */
  exec?: Executor;
  /**
   * Isolated sandbox execution session (Step 8.6). When set, `bash` routes
   * through the sandbox in preference to `exec` — attaching a session is how
   * a run opts into sandboxed execution, and the host executor must not
   * shadow it.
   */
  sandbox?: SandboxSession;
  /**
   * Live child tracking for the daemon watchdog: `bash` reports every spawned
   * child's pid/pgid at spawn and drops it at exit, so a hung command can be
   * group-killed mid-flight (and a dead child's pgid is never signaled).
   */
  onChildSpawn?: ((info: { pid: number; pgid: number }) => void) | undefined;
  onChildExit?: ((info: { pid: number; pgid: number }) => void) | undefined;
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
   * Per-cycle symbol-hash lease for the AST slice packer (`src/agent/ast-context.ts`):
   * symbols already packed this cycle answer with a one-line pointer. Reset wherever the
   * reads cache is pruned (compaction), since the earlier pack may have been elided.
   */
  symbolLease?: SymbolLease;
  /**
   * Read-only bash replay state (bounded result cache + per-session cwd/epoch), created lazily
   * by the bash tool. Scoped to the run like `reads`: a replayed body was redacted by this
   * run's redactor, so it must never cross runs.
   */
  bashReplay?: BashReplayState;
  /**
   * Per-run repeated-failure guard for the edit tools: an identical failing edit on an
   * unchanged file short-circuits with a compact note instead of re-running. Created lazily
   * by the tools on first use; cleared per file on every successful edit.
   */
  repeatGuard?: RepeatGuardState;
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

/**
 * The kind of special file at `abs` ('FIFO', 'socket', 'block device', 'character device'),
 * or undefined when it is a regular file, a directory, or cannot be stat'ed. Reading a FIFO
 * or device blocks until a writer appears — potentially forever — so text tools check this
 * before `readFile` and fail fast instead of wedging the turn. Directories and stat errors
 * return undefined so the caller's existing `readFile` error path (EISDIR, ENOENT with
 * did-you-mean) stays byte-identical.
 */
export async function specialFileLabel(abs: string): Promise<string | undefined> {
  const info = await stat(abs).catch(() => undefined);
  if (!info || info.isFile() || info.isDirectory()) return undefined;
  if (info.isFIFO()) return 'FIFO';
  if (info.isSocket()) return 'socket';
  if (info.isBlockDevice()) return 'block device';
  if (info.isCharacterDevice()) return 'character device';
  return 'special file';
}
export const fail = (content: string): ToolOutput => ({ content, isError: true });
