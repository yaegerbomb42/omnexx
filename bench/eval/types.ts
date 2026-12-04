import type { RunEvent } from '../efficiency.ts';

/** Verification outcome for a single eval task. */
export interface VerifyResult {
  passed: boolean;
  reason?: string;
}

/** A self-contained multi-step coding task for trajectory & token-efficiency evaluation. */
export interface EvalTask {
  id: string;
  description: string;
  goal: string;
  /** The visible check a real run gates on in `--mode omnexx` (e.g. `node test/x.test.mjs`). */
  gate?: string;
  /** Populate `workDir` with the initial project files. */
  setup(workDir: string): Promise<void>;
  /** Verify the final state of `workDir` after the agent finishes. */
  verify(workDir: string): Promise<VerifyResult>;
  /** Reference solution + trajectory events used in `--mode sim` for repeatable offline runs. */
  simulate?(workDir: string): Promise<{
    events: RunEvent[];
    tokens_in: number;
    tokens_out: number;
    cached: number;
    usd: number;
  }>;
}

/** Per-task evaluation result with trajectory and token-efficiency metrics. */
export interface EvalTaskResult {
  taskId: string;
  passed: boolean;
  reason?: string;
  tokens_in: number;
  tokens_out: number;
  cached: number;
  total_tokens: number;
  turns: number;
  tool_calls: number;
  calls_per_turn: number;
  /** File slices read (batched reads count per slice). */
  reads: number;
  /** Reads repeating an already-read slice with no intervening mutation of that path. */
  rereads: number;
  /** rereads / reads; the trajectory A/B gate requires this not to worsen. */
  reread_rate: number;
  /** Tokens the redundant-read guard saved by short-circuiting unchanged re-reads. */
  guard_saved_tokens: number;
  wall_ms: number;
  usd: number;
  error?: string;
  /** omnexx mode: cache reads / all input tokens. */
  cache_hit_rate?: number;
  /** omnexx mode: the copied run folder (state.json, events.jsonl). */
  run_dir?: string;
  /** omnexx mode: where verify ran (the run's worktree). */
  verify_dir?: string;
}

/** Aggregate evaluation summary across all tasks in a run. */
export interface EvalSummary {
  mode: 'sim' | 'omnexx';
  total: number;
  passed: number;
  pass_rate: number;
  total_tokens: number;
  total_tokens_in: number;
  total_tokens_out: number;
  total_cached: number;
  total_turns: number;
  avg_turns: number;
  total_reads: number;
  total_rereads: number;
  /** total_rereads / total_reads across tasks; 0 when nothing was read. */
  reread_rate: number;
  total_guard_saved_tokens: number;
  total_wall_ms: number;
  avg_wall_ms: number;
  total_usd: number;
  results: EvalTaskResult[];
}
