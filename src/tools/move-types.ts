/**
 * The contract between move_symbol's language engines (move-ts, move-py) and its
 * orchestrator: an engine either refuses with a reason (nothing is written) or
 * returns the complete set of files to write, computed and validated in memory.
 */

/** One file the move would write. `before` is the exact text the plan was computed from. */
export interface PlannedFile {
  /** Repo-relative path, forward slashes. */
  path: string;
  abs: string;
  /** Current text on disk; '' when the file is created by the move. */
  before: string;
  after: string;
  created?: boolean;
  /** One-liners describing what changes in this file, for the result summary. */
  notes: string[];
}

export type MovePlan =
  | {
      ok: true;
      files: PlannedFile[];
      /** What moved: 'function', 'class', 'const', ... */
      kind: string;
      /** How the set was validated, e.g. 'type-checked: 0 new diagnostics'. */
      validation: string;
    }
  | { ok: false; refusal: string };

export interface MoveRequest {
  symbol: string;
  /** Repo-relative path of the file defining the symbol. */
  from: string;
  /** Repo-relative path of the destination file (may not exist yet). */
  to: string;
  fromAbs: string;
  toAbs: string;
  /** Keep a re-export of the symbol in `from` so existing importers keep working. */
  shim: boolean;
}

export const refuse = (refusal: string): MovePlan => ({ ok: false, refusal });
