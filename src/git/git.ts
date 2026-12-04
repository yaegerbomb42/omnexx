import { execa } from 'execa';
import { killGroup } from '../core/exec.js';
import { GitError } from '../errors.js';

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** True when the call hit its wall-clock limit and the process group was killed. */
  timedOut: boolean;
}

/** Subcommands that talk to a remote (or a network transport) and may legitimately run long. */
const REMOTE_SUBCOMMANDS = new Set([
  'push',
  'fetch',
  'pull',
  'clone',
  'ls-remote',
  'remote',
  'submodule',
]);

/** Default wall-clock limits: local ops 120s, remote ops 300s. */
export const GIT_LOCAL_TIMEOUT_MS = 120_000;
export const GIT_REMOTE_TIMEOUT_MS = 300_000;
/** Grace between SIGTERM and SIGKILL when a git call times out. */
const KILL_GRACE_MS = 5_000;

function defaultTimeoutMs(args: readonly string[]): number {
  const sub = args.find((a) => !a.startsWith('-'));
  return sub !== undefined && REMOTE_SUBCOMMANDS.has(sub)
    ? GIT_REMOTE_TIMEOUT_MS
    : GIT_LOCAL_TIMEOUT_MS;
}

/**
 * Run git with a fixed, minimal environment: no pager, no prompts, no editor, no
 * user hooks or signing that could hang an unattended run.
 *
 * Every call is wall-clock bounded (default 120s local / 300s remote; override with
 * `timeoutMs`) and runs in its own process group (`detached: true`): on timeout the
 * whole group gets SIGTERM, then SIGKILL after a grace period, so a wedged transport
 * or hook child cannot outlive the call. Mirrors core/exec runDisposableShell.
 */
export async function git(
  cwd: string,
  args: readonly string[],
  opts: {
    allowFailure?: boolean;
    input?: string;
    env?: Record<string, string>;
    /** Wall-clock limit for this call; defaults by subcommand (see above). 0 disables. */
    timeoutMs?: number;
  } = {},
): Promise<GitResult> {
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs(args);
  const child = execa('git', ['-c', 'core.pager=cat', ...args], {
    cwd,
    reject: false,
    stripFinalNewline: true,
    detached: true,
    maxBuffer: 64 * 1024 * 1024,
    ...(opts.input !== undefined ? { input: opts.input } : { stdin: 'ignore' }),
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_EDITOR: 'true',
      GIT_PAGER: 'cat',
      LC_ALL: 'C',
      ...opts.env,
    },
  });
  // Holder object: the timer callback flips this while the await below is
  // pending, which control-flow narrowing cannot see on a plain local.
  const timeout = { fired: false };
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timeout.fired = true;
          if (child.pid === undefined) return;
          const pid = child.pid;
          graceTimer = setTimeout(() => {
            killGroup(pid, 'SIGKILL');
          }, KILL_GRACE_MS);
          graceTimer.unref();
          killGroup(pid, 'SIGTERM');
        }, timeoutMs)
      : undefined;
  const result = await child;
  if (timer) clearTimeout(timer);
  if (graceTimer) clearTimeout(graceTimer);
  // Sweep any grandchildren the group leader left behind (hooks, transports).
  if (child.pid !== undefined) killGroup(child.pid, 'SIGKILL');
  const out: GitResult = {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode ?? -1,
    timedOut: timeout.fired,
  };
  if (out.exitCode !== 0 && !opts.allowFailure) {
    throw new GitError(
      timeout.fired
        ? `git ${args.join(' ')} timed out after ${timeoutMs}ms (process group killed)`
        : `git ${args.join(' ')} failed (exit ${out.exitCode}): ${out.stderr.split('\n')[0]}`,
    );
  }
  return out;
}
