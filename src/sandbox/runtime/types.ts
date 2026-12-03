/**
 * Abstract interfaces and types for Omnexx sandbox runtimes (Step 8.4).
 */

export interface SandboxRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /**
   * Which execution path produced this result: the isolated runtime, or the
   * host fallback. Set by `SandboxSession.execute`; runtimes may omit it.
   */
  readonly executionPath?: 'runtime' | 'host';
  /** True when the run was cut short by the caller's AbortSignal (not a timeout). */
  readonly aborted?: boolean;
  /** Process-group id the command ran in, when the path knows it (record only). */
  readonly pgid?: number;
}

export interface SandboxRunOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  /** Bytes delivered to the command's stdin, followed by EOF. */
  readonly stdin?: string;
  /** Aborting kills the command (group kill / bridge dispose) and reports `aborted`. */
  readonly signal?: AbortSignal;
  /**
   * Whether the command may reach the network. Runtimes that can enforce it
   * (container `--network=none`) must; `false` is the daemon default.
   */
  readonly allowNetwork?: boolean;
  /**
   * Called at spawn with the child's pid/pgid so the daemon watchdog can
   * group-kill a hung command mid-flight. Paths without a host-visible child
   * process (a VM guest) report the host client process group instead.
   */
  readonly onSpawn?: (info: { pid: number; pgid: number }) => void;
  /** Called when the command has finished; the pgid must be dropped, never signaled again. */
  readonly onExit?: (info: { pid: number; pgid: number }) => void;
}

export interface ISandboxRuntime {
  readonly kind: 'vm' | 'worktree' | 'container';
  isAvailable(): Promise<boolean>;
  run(options: SandboxRunOptions): Promise<SandboxRunResult>;
  cleanup(): Promise<void>;
}
