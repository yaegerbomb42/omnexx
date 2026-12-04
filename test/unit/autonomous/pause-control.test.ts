/**
 * Pause-control protocol (`src/autonomous/pause-control.ts`): the CLI-side
 * request/ack/escalation logic. Signals go only to a lock whose host +
 * boot id verify; a pause that never confirms escalates to SIGSTOP and
 * says so; a pause that cannot take effect is never reported as success.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  requestDaemonPause,
  requestDaemonResume,
  requestDaemonStop,
  verifyDaemonLock,
  writeDaemonControlAck,
} from '../../../src/autonomous/pause-control.js';
import type { AutonomousPaths } from '../../../src/autonomous/state.js';
import { readBootId } from '../../../src/daemon/boot-id.js';

async function pathsWithLock(
  lock: { host: string; bootId: string } | null,
): Promise<AutonomousPaths> {
  const dir = await mkdtemp(join(tmpdir(), 'omnexx-pause-ctl-'));
  mkdirSync(join(dir, '.omnexx'), { recursive: true });
  const paths: AutonomousPaths = {
    repoRoot: dir,
    dbPath: join(dir, '.omnexx', 'autonomous.db'),
    lockPath: join(dir, '.omnexx', 'daemon.lock'),
    controlPath: join(dir, '.omnexx', 'daemon-control.json'),
    logPath: join(dir, '.omnexx', 'logs', 'daemon.log'),
    reviewQueuePath: join(dir, '.omnexx', 'review-queue.json'),
    worktreeDir: join(dir, '.omnexx', 'worktrees'),
  };
  if (lock) {
    writeFileSync(
      paths.lockPath,
      JSON.stringify({
        pid: process.pid,
        host: lock.host,
        bootId: lock.bootId,
        startedAt: Date.now(),
      }),
    );
  }
  return paths;
}

const verifiedLock = async (): Promise<{ host: string; bootId: string }> => ({
  host: hostname(),
  bootId: await readBootId(),
});

describe('verifyDaemonLock', () => {
  it('accepts this host + boot, rejects mismatches', async () => {
    const bootId = await readBootId();
    const base = { pid: process.pid, host: hostname(), bootId, startedAt: 0 };
    await expect(verifyDaemonLock(base)).resolves.toBe(true);
    await expect(verifyDaemonLock({ ...base, host: 'some-other-host' })).resolves.toBe(false);
    if (bootId !== 'unknown') {
      await expect(verifyDaemonLock({ ...base, bootId: 'not-this-boot' })).resolves.toBe(false);
    }
  });
});

describe('requestDaemonPause', () => {
  it('returns parked on ack without signaling', async () => {
    const paths = await pathsWithLock(await verifiedLock());
    const kills: string[] = [];
    setTimeout(() => {
      writeDaemonControlAck(paths.controlPath, {
        action: 'pause',
        state: 'parked',
        taskId: null,
        at: Date.now(),
      });
    }, 50);
    const result = await requestDaemonPause(
      paths,
      { timeoutMs: 2_000, pollMs: 10 },
      { kill: (_pid, signal) => kills.push(signal) },
    );
    expect(result.outcome).toBe('parked');
    expect(kills).toEqual([]);
  });

  it('escalates to SIGSTOP when no ack arrives (verified lock)', async () => {
    const paths = await pathsWithLock(await verifiedLock());
    const kills: string[] = [];
    const result = await requestDaemonPause(
      paths,
      { timeoutMs: 150, pollMs: 10 },
      { kill: (_pid, signal) => kills.push(signal) },
    );
    expect(result.outcome).toBe('sigstop');
    expect(kills).toEqual(['SIGSTOP']);
    expect(result.detail).toMatch(/SIGSTOP/);
  });

  it('never signals an unverified lock and reports failure', async () => {
    const paths = await pathsWithLock({ host: 'some-other-host', bootId: await readBootId() });
    const kills: string[] = [];
    const result = await requestDaemonPause(
      paths,
      { timeoutMs: 150, pollMs: 10 },
      { kill: (_pid, signal) => kills.push(signal) },
    );
    expect(result.outcome).toBe('failed');
    expect(kills).toEqual([]);
  });

  it('reports not-running without a lock', async () => {
    const paths = await pathsWithLock(null);
    const result = await requestDaemonPause(paths, { timeoutMs: 50, pollMs: 10 });
    expect(result.outcome).toBe('not-running');
  });
});

describe('requestDaemonResume / requestDaemonStop', () => {
  it('resume SIGCONTs a verified lock and confirms on ack', async () => {
    const paths = await pathsWithLock(await verifiedLock());
    const kills: string[] = [];
    setTimeout(() => {
      writeDaemonControlAck(paths.controlPath, {
        action: 'resume',
        state: 'resumed',
        taskId: null,
        at: Date.now(),
      });
    }, 50);
    const result = await requestDaemonResume(
      paths,
      { timeoutMs: 2_000, pollMs: 10 },
      { kill: (_pid, signal) => kills.push(signal) },
    );
    expect(result.outcome).toBe('resumed');
    expect(kills).toEqual(['SIGCONT']);
  });

  it('stop refuses to signal an unverified lock', async () => {
    const paths = await pathsWithLock({ host: 'some-other-host', bootId: await readBootId() });
    const kills: string[] = [];
    const result = await requestDaemonStop(paths, {
      kill: (_pid, signal) => kills.push(signal),
    });
    expect(result.signaled).toBe(false);
    expect(kills).toEqual([]);
  });
});
