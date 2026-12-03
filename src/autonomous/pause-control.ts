/**
 * Turn-boundary operator pause for the autonomous daemon.
 *
 * The old `daemon pause` SIGSTOPped the daemon pid: freezing mid-write
 * (SQLite WAL lock held, ledger tmp litter, git index.lock contention),
 * wedging `daemon stop` (SIGTERM stays pending on a stopped process),
 * detonating the wall-clock lease on resume (frozen time counts), and
 * risking a signal to a recycled pid (the lock was checked for liveness
 * only). This module replaces it with a cooperative protocol:
 *
 * 1. The CLI writes `pause` to the control file (durable intent).
 * 2. The daemon polls the control file per turn and at phase boundaries;
 *    mid-turn it aborts the current turn through a dedicated pause signal
 *    (distinct from a breaker trip — no tombstone strike), checkpoints
 *    via `governor.freezeTask`, parks the task at PAUSED_BUDGET, and
 *    writes an ack (`<control>.ack`) confirming the park.
 * 3. The CLI waits for the ack with a bounded timeout. Only when the ack
 *    never arrives does it escalate to SIGSTOP — and only after verifying
 *    the lock's host + boot id, so a recycled pid is never signaled. The
 *    escalation is reported as such; a pause that did not take effect is
 *    never reported as success.
 *
 * Resume mirrors it: control `resume` (+ SIGCONT when a prior escalation
 * froze the process), daemon requeues the operator-parked task and acks.
 */
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { readBootId } from '../daemon/boot-id.js';
import { writeFileAtomicSync } from '../core/atomic.js';
import {
  findTask,
  readDaemonLock,
  readLastActivity,
  writeDaemonControl,
  type AutonomousPaths,
  type DaemonLock,
} from './state.js';

/** Abort reason for the daemon's dedicated operator-pause signal. */
export class OperatorPauseError extends Error {
  constructor() {
    super('operator pause requested');
    this.name = 'OperatorPauseError';
  }
}

export interface DaemonControlAck {
  action: 'pause' | 'resume';
  /** `parked`: the daemon is paused (task checkpointed). `resumed`: unparked. */
  state: 'parked' | 'resumed';
  taskId: string | null;
  /** Epoch ms the daemon wrote the ack. */
  at: number;
}

export const daemonControlAckPath = (controlPath: string): string => `${controlPath}.ack`;

/** Daemon side: confirm a pause/resume took effect. Best-effort, never throws. */
export function writeDaemonControlAck(controlPath: string, ack: DaemonControlAck): void {
  try {
    writeFileAtomicSync(daemonControlAckPath(controlPath), `${JSON.stringify(ack, null, 2)}\n`);
  } catch {
    // The ack is a confirmation channel; the task status in the store is
    // the durable record. A failed ack write degrades to the CLI's
    // status-poll fallback, never to a daemon crash.
  }
}

/** CLI side: the daemon's latest ack, or null when none/unreadable. */
export function readDaemonControlAck(controlPath: string): DaemonControlAck | null {
  try {
    const parsed = JSON.parse(
      readFileSync(daemonControlAckPath(controlPath), 'utf8'),
    ) as Partial<DaemonControlAck>;
    if (
      (parsed.action === 'pause' || parsed.action === 'resume') &&
      (parsed.state === 'parked' || parsed.state === 'resumed') &&
      typeof parsed.at === 'number'
    ) {
      return {
        action: parsed.action,
        state: parsed.state,
        taskId: typeof parsed.taskId === 'string' ? parsed.taskId : null,
        at: parsed.at,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether the lock's pid is verifiably THIS host's daemon from THIS boot.
 * `readDaemonLock` checks liveness only; before signaling we additionally
 * require the recorded host and boot id to match — a pid recycled after a
 * reboot (or a lock copied from another machine) must never be signaled.
 */
export async function verifyDaemonLock(
  lock: DaemonLock,
  deps: { host?: string; bootId?: string } = {},
): Promise<boolean> {
  const host = deps.host ?? hostname();
  if (lock.host !== '' && lock.host !== host) return false;
  const bootId = deps.bootId ?? (await readBootId());
  if (lock.bootId !== '' && bootId !== 'unknown' && lock.bootId !== bootId) return false;
  return true;
}

export interface PauseControlDeps {
  /** Signal a pid (injectable for tests). Defaults to process.kill. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readBootId?: () => Promise<string>;
  host?: string;
}

export interface PauseRequestResult {
  outcome: 'parked' | 'sigstop' | 'not-running' | 'failed';
  taskId: string | null;
  detail: string;
}

export interface ResumeRequestResult {
  outcome: 'resumed' | 'requested-unconfirmed' | 'not-running';
  detail: string;
}

const ACTIVE_STATUSES = ['PLANNING', 'IMPLEMENTING', 'VERIFYING'];

async function activeTaskId(paths: AutonomousPaths): Promise<string | null> {
  const last = await readLastActivity(paths);
  if (!last) return null;
  const active = await findTask(paths, last.taskId);
  return active && ACTIVE_STATUSES.includes(active.status) ? active.id : null;
}

/**
 * Request a turn-boundary pause and wait for the daemon to confirm it.
 * Escalates to SIGSTOP (verified lock only) when no ack arrives within
 * `timeoutMs`. Never reports success for a pause that did not take effect.
 */
export async function requestDaemonPause(
  paths: AutonomousPaths,
  options: { timeoutMs?: number; pollMs?: number } = {},
  deps: PauseControlDeps = {},
): Promise<PauseRequestResult> {
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollMs = options.pollMs ?? 250;

  const lock = readDaemonLock(paths.lockPath);
  if (lock === null) {
    return { outcome: 'not-running', taskId: null, detail: 'daemon is not running' };
  }
  const verified = await verifyDaemonLock(lock, {
    ...(deps.host !== undefined ? { host: deps.host } : {}),
    ...(deps.readBootId ? { bootId: await deps.readBootId() } : {}),
  });
  const taskId = await activeTaskId(paths);
  const requestedAt = now();
  writeDaemonControl(paths.controlPath, 'pause', taskId ?? undefined);

  const deadline = requestedAt + timeoutMs;
  for (;;) {
    const ack = readDaemonControlAck(paths.controlPath);
    if (ack && ack.action === 'pause' && ack.state === 'parked' && ack.at >= requestedAt) {
      return {
        outcome: 'parked',
        taskId: ack.taskId ?? taskId,
        detail: ack.taskId
          ? `task ${ack.taskId} checkpointed and parked at a turn boundary`
          : 'daemon parked at a turn boundary',
      };
    }
    // Status fallback: the ack write is best-effort, but the store status
    // is durable — a task parked at PAUSED_BUDGET confirms the pause.
    if (taskId !== null) {
      const task = await findTask(paths, taskId);
      if (task?.status === 'PAUSED_BUDGET') {
        return {
          outcome: 'parked',
          taskId,
          detail: `task ${taskId} checkpointed and parked at a turn boundary`,
        };
      }
    }
    if (now() >= deadline) break;
    await sleep(pollMs);
  }

  // No confirmation within the bound. Escalate only to a verified pid.
  if (!verified) {
    return {
      outcome: 'failed',
      taskId,
      detail:
        `daemon did not confirm the pause within ${Math.round(timeoutMs / 1000)}s and the ` +
        'lock does not verify (host/boot mismatch), so no signal was sent; ' +
        'the pause request remains in the control file',
    };
  }
  try {
    kill(lock.pid, 'SIGSTOP');
  } catch (err) {
    return {
      outcome: 'failed',
      taskId,
      detail: `daemon did not confirm the pause and SIGSTOP to pid ${lock.pid} failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  return {
    outcome: 'sigstop',
    taskId,
    detail:
      `daemon did not confirm a turn-boundary pause within ${Math.round(timeoutMs / 1000)}s; ` +
      `escalated to SIGSTOP on pid ${lock.pid} (process frozen — resume with \`omnexx daemon resume\`)`,
  };
}

/**
 * Request a resume: control file first, SIGCONT when a verified lock
 * exists (harmless when the process was never stopped, required after a
 * SIGSTOP escalation), then wait briefly for the daemon's ack.
 */
export async function requestDaemonResume(
  paths: AutonomousPaths,
  options: { timeoutMs?: number; pollMs?: number } = {},
  deps: PauseControlDeps = {},
): Promise<ResumeRequestResult> {
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 250;

  const requestedAt = now();
  writeDaemonControl(paths.controlPath, 'resume');
  const lock = readDaemonLock(paths.lockPath);
  if (lock === null) {
    return {
      outcome: 'not-running',
      detail: 'resume recorded in the control file; daemon is not running',
    };
  }
  const verified = await verifyDaemonLock(lock, {
    ...(deps.host !== undefined ? { host: deps.host } : {}),
    ...(deps.readBootId ? { bootId: await deps.readBootId() } : {}),
  });
  if (verified) {
    try {
      kill(lock.pid, 'SIGCONT');
    } catch {
      // Already gone or never stopped; the control file still governs.
    }
  }
  const deadline = requestedAt + timeoutMs;
  for (;;) {
    const ack = readDaemonControlAck(paths.controlPath);
    if (ack && ack.action === 'resume' && ack.state === 'resumed' && ack.at >= requestedAt) {
      return { outcome: 'resumed', detail: 'daemon resumed' };
    }
    if (now() >= deadline) break;
    await sleep(pollMs);
  }
  return {
    outcome: 'requested-unconfirmed',
    detail: verified
      ? 'resume requested (control file + SIGCONT); daemon has not confirmed yet'
      : 'resume requested via control file; lock does not verify (host/boot mismatch), no signal sent',
  };
}

/**
 * Request a stop: control file + SIGTERM to a verified pid only. Returns
 * false when the lock does not verify (no signal sent; the control file
 * still stops a polling daemon).
 */
export async function requestDaemonStop(
  paths: AutonomousPaths,
  deps: PauseControlDeps = {},
): Promise<{ signaled: boolean; running: boolean; detail: string }> {
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  writeDaemonControl(paths.controlPath, 'stop');
  const lock = readDaemonLock(paths.lockPath);
  if (lock === null) {
    return { signaled: false, running: false, detail: 'daemon was not running' };
  }
  const verified = await verifyDaemonLock(lock, {
    ...(deps.host !== undefined ? { host: deps.host } : {}),
    ...(deps.readBootId ? { bootId: await deps.readBootId() } : {}),
  });
  if (!verified) {
    return {
      signaled: false,
      running: true,
      detail:
        'lock does not verify (host/boot mismatch); stop recorded in the control file, no signal sent',
    };
  }
  try {
    kill(lock.pid, 'SIGTERM');
    return { signaled: true, running: true, detail: `SIGTERM to pid ${lock.pid}` };
  } catch {
    return { signaled: false, running: true, detail: 'daemon pid already gone' };
  }
}
