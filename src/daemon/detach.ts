import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { readDaemonLock } from '../autonomous/state.js';

/** argv prefix that runs this CLI again: `[node, /path/to/dist/cli.js]`. Tests substitute their own entry. */
export const selfEntry = (): string[] => [process.execPath, process.argv[1] ?? ''];

/**
 * Start `omnexx supervise <runId>` in its own session, stdio to supervisor.log, and let go:
 * closing the terminal or SSH session doesn't touch it (plan §5.2).
 */
export function spawnDetached(
  entry: readonly string[],
  args: readonly string[],
  logPath: string,
  env: NodeJS.ProcessEnv,
): number {
  const [cmd, ...rest] = entry;
  const fd = openSync(logPath, 'a', 0o600);
  try {
    const child = spawn(cmd ?? process.execPath, [...rest, ...args], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env,
    });
    child.unref();
    return child.pid ?? -1;
  } finally {
    closeSync(fd);
  }
}

/** Run a supervisor as an attached child and resolve with its exit code (resume --all). */
export function spawnAttached(
  entry: readonly string[],
  args: readonly string[],
  logPath: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const [cmd, ...rest] = entry;
  const fd = openSync(logPath, 'a', 0o600);
  try {
    const child = spawn(cmd ?? process.execPath, [...rest, ...args], {
      stdio: ['ignore', fd, fd],
      env,
    });
    return new Promise((resolve) => {
      child.on('exit', (code, signal) => {
        resolve(code ?? (signal ? 128 : 1));
      });
      child.on('error', () => {
        resolve(1);
      });
    });
  } finally {
    closeSync(fd);
  }
}

/**
 * Poll a detached daemon child until it holds the daemon lock, exits, or the
 * window lapses. Exit during the window is a failed start; still-alive at
 * the deadline counts as started (boot reconciliation can outlast it).
 */
export async function waitForDaemonReady(
  child: ChildProcess,
  lockPath: string,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const deadline = Date.now() + timeoutMs;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
  });
  for (;;) {
    if (exitInfo) {
      return {
        ok: false,
        reason:
          exitInfo.code !== null
            ? `child exited with code ${exitInfo.code} during boot`
            : `child was killed by ${exitInfo.signal ?? 'a signal'} during boot`,
      };
    }
    const lock = readDaemonLock(lockPath);
    if (lock && lock.pid === child.pid) return { ok: true };
    if (Date.now() >= deadline) {
      return child.exitCode === null
        ? { ok: true }
        : { ok: false, reason: `child exited with code ${child.exitCode} during boot` };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
