/**
 * Circuit-breaker + watchdog tests (`src/autonomous/circuit-breaker.ts`).
 *
 * `TaskCircuitBreaker` trips a task into quarantine on: 3 consecutive
 * identical tool errors (or 4 total), a repeated tree hash (A→B→A), 6
 * consecutive read-only turns (nudge on 5), the 25-turn ceiling, or the
 * wall-clock lease. `WatchdogMonitor` is the independent wall-clock timer
 * that SIGKILLs a stalled child process group.
 *
 * Note: the tombstone ladder is defined once in the SQLite store
 * (`TOMBSTONE_COOLDOWNS_MS`: 1h → 6h → 24h → 7d → permanent at strike 5)
 * and mirrored by `tombstoneCooldownMs` here. The daemon persists
 * tombstones via `store.tombstone()`, so the store's ladder governs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hashToolError,
  makeTombstone,
  TaskCircuitBreaker,
  tombstoneCooldownMs,
  WatchdogMonitor,
  type TurnOutcome,
} from '../../src/autonomous/circuit-breaker.js';
import { FakeClock } from './fake-clock.js';

const HOUR = 60 * 60 * 1000;
const IDENTICAL_STDERR = [
  'Error: boom — synthetic failure (identical every run)',
  '    at fail (scripts/fail.mjs:3:11)',
  '    at main (scripts/fail.mjs:7:1)',
].join('\n');

const okTurn = (over: Partial<TurnOutcome> = {}): TurnOutcome => ({
  isReadOnly: false,
  ...over,
});

describe('TaskCircuitBreaker — identical tool errors', () => {
  let clock: FakeClock;
  let breaker: TaskCircuitBreaker;

  beforeEach(() => {
    clock = new FakeClock(1_700_000_000_000);
    breaker = new TaskCircuitBreaker({ now: () => clock.now(), maxWallClockSec: 3600 });
    breaker.beginTask();
  });

  afterEach(() => {
    breaker.endTask();
  });

  it('trips on the 3rd consecutive identical error', () => {
    const failing = (): TurnOutcome => ({
      isReadOnly: false,
      toolName: 'bash',
      errorContent: IDENTICAL_STDERR,
    });
    expect(breaker.evaluateTurn(failing()).trip).toBeUndefined();
    expect(breaker.evaluateTurn(failing()).trip).toBeUndefined();
    const third = breaker.evaluateTurn(failing());
    expect(third.trip?.reason).toBe('identical_tool_errors');
    expect(third.trip?.turn).toBe(3);
    expect(third.trip?.errorHash).toMatch(/^[0-9a-f]{16}$/);
    expect(breaker.isTripped).toBe(true);
    expect(breaker.signal.aborted).toBe(true);
  });

  it('different errors do not trip; a success resets the consecutive streak', () => {
    const fail = (msg: string): TurnOutcome => ({
      isReadOnly: false,
      toolName: 'bash',
      errorContent: msg,
    });
    expect(breaker.evaluateTurn(fail('error one')).trip).toBeUndefined();
    expect(breaker.evaluateTurn(fail('error two')).trip).toBeUndefined();
    expect(breaker.evaluateTurn(fail('error one')).trip).toBeUndefined();
    expect(breaker.evaluateTurn(okTurn()).trip).toBeUndefined(); // success resets streak
    expect(breaker.evaluateTurn(fail('error one')).trip).toBeUndefined(); // 3rd total
    // 4th total identical error trips even though the streak was broken.
    const fourth = breaker.evaluateTurn(fail('error one'));
    expect(fourth.trip?.reason).toBe('identical_tool_errors');
  });

  it('line numbers in stderr do not break identity (normalised before hashing)', () => {
    expect(hashToolError('bash', 'Error at foo.ts:12\nboom')).toBe(
      hashToolError('bash', 'Error at foo.ts:99\nboom'),
    );
    expect(hashToolError('bash', 'Error at foo.ts:12\nboom')).not.toBe(
      hashToolError('bash', 'Error at foo.ts:12\nbam'),
    );
    expect(hashToolError('bash', 'same error')).not.toBe(hashToolError('edit_file', 'same error'));
    // Only the first 3 stderr lines are hashed.
    const three = 'l1\nl2\nl3\nDIFFERENT TAIL';
    const threeOther = 'l1\nl2\nl3\nOTHER TAIL';
    expect(hashToolError('bash', three)).toBe(hashToolError('bash', threeOther));
  });

  it('onTrip fires exactly once and the first trip sticks', () => {
    const trips: string[] = [];
    const b = new TaskCircuitBreaker({
      now: () => clock.now(),
      maxWallClockSec: 3600,
      onTrip: (t) => {
        trips.push(t.reason);
      },
    });
    b.beginTask();
    try {
      const failing = (): TurnOutcome => ({
        isReadOnly: false,
        toolName: 'bash',
        errorContent: IDENTICAL_STDERR,
      });
      b.evaluateTurn(failing());
      b.evaluateTurn(failing());
      b.evaluateTurn(failing());
      expect(trips).toEqual(['identical_tool_errors']);
      b.evaluateTurn(failing());
      expect(trips).toEqual(['identical_tool_errors']);
      expect(b.trip?.reason).toBe('identical_tool_errors');
    } finally {
      b.endTask();
    }
  });

  it('beginTask resets the breaker after a trip', () => {
    const failing = (): TurnOutcome => ({
      isReadOnly: false,
      toolName: 'bash',
      errorContent: IDENTICAL_STDERR,
    });
    breaker.evaluateTurn(failing());
    breaker.evaluateTurn(failing());
    breaker.evaluateTurn(failing());
    expect(breaker.isTripped).toBe(true);
    breaker.beginTask();
    expect(breaker.isTripped).toBe(false);
    expect(breaker.currentTurn).toBe(0);
    expect(breaker.evaluateTurn(failing()).trip).toBeUndefined();
  });

  it('beginTask recreates the AbortController so the breaker is reusable', () => {
    const failing = (): TurnOutcome => ({
      isReadOnly: false,
      toolName: 'bash',
      errorContent: IDENTICAL_STDERR,
    });
    const firstSignal = breaker.signal;
    breaker.evaluateTurn(failing());
    breaker.evaluateTurn(failing());
    breaker.evaluateTurn(failing());
    expect(breaker.isTripped).toBe(true);
    expect(firstSignal.aborted).toBe(true);
    breaker.beginTask();
    // A fresh, un-aborted signal: the next task's work is not cancelled by
    // the previous task's trip.
    expect(breaker.signal).not.toBe(firstSignal);
    expect(breaker.signal.aborted).toBe(false);
    expect(breaker.evaluateTurn(okTurn()).trip).toBeUndefined();
    // And an explicit abort does not poison the task after that either.
    breaker.abort('watchdog stall');
    expect(breaker.signal.aborted).toBe(true);
    breaker.beginTask();
    expect(breaker.signal.aborted).toBe(false);
  });
});

describe('TaskCircuitBreaker — tree cycles, stalls, ceilings, leases', () => {
  let clock: FakeClock;
  let breaker: TaskCircuitBreaker;

  beforeEach(() => {
    clock = new FakeClock(1_700_000_000_000);
    breaker = new TaskCircuitBreaker({ now: () => clock.now(), maxWallClockSec: 3600 });
    breaker.beginTask();
  });

  afterEach(() => {
    breaker.endTask();
  });

  it('tree-hash cycle trips on A→B→A', () => {
    expect(breaker.evaluateTurn(okTurn({ treeHash: 'aaa' })).trip).toBeUndefined();
    expect(breaker.evaluateTurn(okTurn({ treeHash: 'bbb' })).trip).toBeUndefined();
    const third = breaker.evaluateTurn(okTurn({ treeHash: 'aaa' }));
    expect(third.trip?.reason).toBe('tree_cycle');
    expect(third.trip?.detail).toMatch(/aaa/);
  });

  it('tree hashes outside the 6-entry window do not trip', () => {
    for (const h of ['1', '2', '3', '4', '5', '6', '7']) {
      expect(breaker.recordTreeHash(h)).toBeUndefined();
    }
    // '1' was evicted from the window by '7', so re-adding it does not trip;
    // '7' is still inside the window and trips.
    expect(breaker.recordTreeHash('1')).toBeUndefined();
    expect(breaker.recordTreeHash('7')?.reason).toBe('tree_cycle');
  });

  it('read-only stall nudges on turn 5 and trips on turn 6', () => {
    const readOnly: TurnOutcome = { isReadOnly: true };
    for (let i = 1; i <= 4; i++) {
      const ev = breaker.evaluateTurn(readOnly);
      expect(ev.trip).toBeUndefined();
      expect(ev.nudge).toBeUndefined();
    }
    const fifth = breaker.evaluateTurn(readOnly);
    expect(fifth.trip).toBeUndefined();
    expect(fifth.nudge).toMatch(/5 consecutive read-only turns/);
    const sixth = breaker.evaluateTurn(readOnly);
    expect(sixth.trip?.reason).toBe('read_stall');
    expect(sixth.trip?.turn).toBe(6);
  });

  it('a mutating turn resets the read-only stall counter', () => {
    const readOnly: TurnOutcome = { isReadOnly: true };
    for (let i = 0; i < 4; i++) breaker.evaluateTurn(readOnly);
    expect(breaker.evaluateTurn(okTurn()).nudge).toBeUndefined(); // mutation resets
    for (let i = 0; i < 4; i++) {
      expect(breaker.evaluateTurn(readOnly).nudge).toBeUndefined();
    }
    expect(breaker.evaluateTurn(readOnly).nudge).toMatch(/5 consecutive read-only turns/);
    expect(breaker.isTripped).toBe(false);
  });

  it('turn ceiling trips at 25; completing exactly on turn 25 ships instead', () => {
    for (let i = 1; i < 25; i++) {
      expect(breaker.evaluateTurn(okTurn()).trip).toBeUndefined();
    }
    expect(breaker.currentTurn).toBe(24);
    expect(breaker.evaluateTurn(okTurn()).trip?.reason).toBe('turn_ceiling');

    const finisher = new TaskCircuitBreaker({ now: () => clock.now(), maxWallClockSec: 3600 });
    finisher.beginTask();
    try {
      for (let i = 1; i < 25; i++) finisher.evaluateTurn(okTurn());
      const done = finisher.evaluateTurn(okTurn({ done: true }));
      expect(done.trip).toBeUndefined();
      expect(finisher.currentTurn).toBe(25);
    } finally {
      finisher.endTask();
    }
  });

  it('wall-clock lease trips via FakeClock once the lease elapses', () => {
    const leased = new TaskCircuitBreaker({
      now: () => clock.now(),
      maxWallClockSec: 60,
    });
    leased.beginTask();
    try {
      expect(leased.checkWallClock()).toBeUndefined();
      clock.advance(59_000);
      expect(leased.checkWallClock()).toBeUndefined();
      clock.advance(2000);
      expect(leased.checkWallClock()?.reason).toBe('wall_clock_lease');
      // evaluateTurn checks the lease first, before any other rule.
      expect(leased.evaluateTurn(okTurn()).trip?.reason).toBe('wall_clock_lease');
    } finally {
      leased.endTask();
    }
  });

  it('checkWallClock is a no-op before beginTask', () => {
    const fresh = new TaskCircuitBreaker({ now: () => clock.now() });
    expect(fresh.checkWallClock()).toBeUndefined();
  });
});

describe('circuit-breaker tombstones', () => {
  it('cooldown ladder is 1h → 6h → 24h → 7d → permanent', () => {
    expect(tombstoneCooldownMs(0)).toBe(1 * HOUR);
    expect(tombstoneCooldownMs(1)).toBe(1 * HOUR);
    expect(tombstoneCooldownMs(2)).toBe(6 * HOUR);
    expect(tombstoneCooldownMs(3)).toBe(24 * HOUR);
    expect(tombstoneCooldownMs(4)).toBe(7 * 24 * HOUR);
    expect(tombstoneCooldownMs(5)).toBe(-1);
    expect(tombstoneCooldownMs(99)).toBe(-1);
  });

  it('makeTombstone sets the lift time, or none when permanent', () => {
    const now = 1_700_000_000_000;
    const first = makeTombstone('task-1', 1, 'tree_cycle', 'blob1', now);
    expect(first.cooldownMs).toBe(1 * HOUR);
    expect(first.tombstonedUntilMs).toBe(now + 1 * HOUR);
    expect(first.targetBlobSha).toBe('blob1');
    const fifth = makeTombstone('task-1', 5, 'tree_cycle', 'blob1', now);
    expect(fifth.cooldownMs).toBe(-1);
    expect(fifth.tombstonedUntilMs).toBeUndefined();
  });
});

describe('WatchdogMonitor', () => {
  let clock: FakeClock;

  beforeEach(() => {
    clock = new FakeClock(1_700_000_000_000);
  });

  it('fires onStall (and SIGKILLs the registered pgid) after stallMs of silence', async () => {
    const stalls: { taskId: string | undefined; stalledForMs: number }[] = [];
    const killed: number[] = [];
    const watchdog = new WatchdogMonitor({
      stallMs: 300_000,
      now: () => clock.now(),
      killProcessGroup: (pgid) => {
        killed.push(pgid);
      },
      onStall: (info) => {
        stalls.push(info);
      },
    });
    watchdog.noteProgress('task-9');
    watchdog.registerChildProcessGroup(4242, 'task-9');

    expect(await watchdog.checkStall(clock.now() + 299_999)).toBe(false);
    expect(stalls).toEqual([]);
    clock.advance(300_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(stalls).toEqual([{ taskId: 'task-9', stalledForMs: 300_000 }]);
    expect(killed).toEqual([4242]);

    // The stall resets the progress clock: silence must build up again.
    expect(await watchdog.checkStall(clock.now())).toBe(false);
    clock.advance(300_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(stalls).toHaveLength(2);
    watchdog.stop();
  });

  it('noteProgress resets the stall clock; no pgid means no kill', async () => {
    let stalls = 0;
    const killed: number[] = [];
    const watchdog = new WatchdogMonitor({
      stallMs: 60_000,
      now: () => clock.now(),
      killProcessGroup: (pgid) => {
        killed.push(pgid);
      },
      onStall: () => {
        stalls++;
      },
    });
    watchdog.noteProgress('task-1');
    clock.advance(59_000);
    watchdog.noteProgress('task-1');
    clock.advance(59_000);
    expect(await watchdog.checkStall(clock.now())).toBe(false);
    expect(stalls).toBe(0);
    clock.advance(2000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(killed).toEqual([]);
    expect(watchdog.stalledForMs).toBe(0);
    watchdog.stop();
  });

  it('clearChildProcessGroup only clears a matching registration', async () => {
    const killed: number[] = [];
    const watchdog = new WatchdogMonitor({
      stallMs: 60_000,
      now: () => clock.now(),
      killProcessGroup: (pgid) => {
        killed.push(pgid);
      },
      onStall: () => undefined,
    });
    watchdog.noteProgress('task-1');
    watchdog.registerChildProcessGroup(1111, 'task-1');
    // A stale exit for a different (older) group must not clear the live one.
    watchdog.clearChildProcessGroup(9999);
    clock.advance(60_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(killed).toEqual([1111]);
    watchdog.stop();
  });

  it('a cleared (exited) pgid is never signaled by a later stall', async () => {
    const killed: number[] = [];
    const watchdog = new WatchdogMonitor({
      stallMs: 60_000,
      now: () => clock.now(),
      killProcessGroup: (pgid) => {
        killed.push(pgid);
      },
      onStall: () => undefined,
    });
    watchdog.noteProgress('task-1');
    watchdog.registerChildProcessGroup(2222, 'task-1');
    watchdog.clearChildProcessGroup(2222); // command exited normally
    clock.advance(60_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(killed).toEqual([]);
    watchdog.stop();
  });

  it('the stall latch resets even when onStall throws', async () => {
    let calls = 0;
    const watchdog = new WatchdogMonitor({
      stallMs: 60_000,
      now: () => clock.now(),
      killProcessGroup: () => undefined,
      onStall: () => {
        calls++;
        if (calls === 1) throw new Error('onStall exploded');
      },
    });
    watchdog.noteProgress('task-1');
    clock.advance(60_000);
    await expect(watchdog.checkStall(clock.now())).rejects.toThrow('onStall exploded');
    // Latch + progress clock were reset: a second stall can still fire.
    clock.advance(60_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(calls).toBe(2);
    watchdog.stop();
  });

  it('the killed pgid is not re-signaled on a subsequent stall', async () => {
    const killed: number[] = [];
    const watchdog = new WatchdogMonitor({
      stallMs: 60_000,
      now: () => clock.now(),
      killProcessGroup: (pgid) => {
        killed.push(pgid);
      },
      onStall: () => undefined,
    });
    watchdog.noteProgress('task-1');
    watchdog.registerChildProcessGroup(3333, 'task-1');
    clock.advance(60_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(killed).toEqual([3333]);
    clock.advance(60_000);
    expect(await watchdog.checkStall(clock.now())).toBe(true);
    expect(killed).toEqual([3333]); // not killed twice: registration cleared
    watchdog.stop();
  });

  it('start/stop are safe to call repeatedly', () => {
    const watchdog = new WatchdogMonitor({
      intervalMs: 60_000,
      stallMs: 60_000,
      now: () => clock.now(),
      onStall: () => undefined,
    });
    watchdog.start();
    watchdog.start();
    watchdog.stop();
    watchdog.stop();
  });

  it('a throwing onStall still resets the stall latch', async () => {
    let stalls = 0;
    const watchdog = new WatchdogMonitor({
      stallMs: 60_000,
      now: () => clock.now(),
      onStall: () => {
        stalls++;
        throw new Error('quarantine exploded');
      },
    });
    watchdog.noteProgress('task-1');
    clock.advance(60_000);
    await expect(watchdog.checkStall(clock.now())).rejects.toThrow('quarantine exploded');
    expect(stalls).toBe(1);
    // The latch reset: after another stallMs of silence the watchdog fires
    // again instead of staying wedged on `stalling = true` forever.
    clock.advance(60_000);
    await expect(watchdog.checkStall(clock.now())).rejects.toThrow('quarantine exploded');
    expect(stalls).toBe(2);
    watchdog.stop();
  });

  // Responsive-time accounting (the timer path, driven via tick()): stall
  // time accrues only while the event loop can run timers. A tick that
  // fires late in real time proves the loop was blocked — progress
  // heartbeats were starved alongside the tick, so the blocked excess is
  // not evidence of a hung turn. Lateness is measured on a real monotonic
  // clock (tick's second argument), never on the injected clock: tests
  // that jump a FakeClock must still see stalls. Regression for the
  // daemon-v2 stall race: synchronous work in a turn (or a loaded loop)
  // must not false-stall a healthy task, while a genuinely hung turn
  // (loop responsive, no progress) still does.
  describe('tick() responsive-time accounting', () => {
    const makeWatchdog = (stalls: { stalledForMs: number }[]): WatchdogMonitor =>
      new WatchdogMonitor({
        intervalMs: 100,
        stallMs: 400,
        now: () => clock.now(),
        onStall: (info) => {
          stalls.push(info);
        },
      });

    // Advance both clocks together (production: the injected clock is
    // real time) and tick. A single large advance simulates a blocked
    // loop: the tick due after 100ms arrives `advanceMs` late.
    const tickAfter = async (
      watchdog: WatchdogMonitor,
      real: { now: number },
      advanceMs: number,
    ): Promise<boolean> => {
      clock.advance(advanceMs);
      real.now += advanceMs;
      return watchdog.tick(clock.now(), real.now);
    };

    it('a block before the first tick does not stall (baseline is start)', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      watchdog.noteProgress('task-1');
      watchdog.start();
      // Synchronous work blocks the loop for 5s before the watchdog's
      // first tick ever fires (fast setup reaching a blocking checkpoint
      // inside the first interval — the CI failure mode). The first tick
      // must credit the blocked gap measured from start().
      clock.advance(5000);
      expect(await watchdog.tick(clock.now(), performance.now() + 5000)).toBe(false);
      expect(stalls).toEqual([]);
      watchdog.stop();
    });

    it('on-schedule ticks stall after stallMs of ticking silence', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      for (let i = 0; i < 3; i++) {
        expect(await tickAfter(watchdog, real, 100)).toBe(false);
      }
      expect(await tickAfter(watchdog, real, 100)).toBe(true);
      expect(stalls).toEqual([{ taskId: 'task-1', stalledForMs: 400 }]);
      watchdog.stop();
    });

    it('a late tick (loop blocked far past stallMs) does not stall', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      expect(await tickAfter(watchdog, real, 100)).toBe(false); // prime
      // The loop was blocked for 5s: the tick due 100ms after the prime
      // fires 5000ms later. A single gap past the whole stall budget
      // credits in full (heartbeats were starved sustainedly), so only
      // the prime tick's 100ms of silence remains.
      expect(await tickAfter(watchdog, real, 5000)).toBe(false);
      expect(watchdog.stalledForMs).toBe(100);
      expect(stalls).toEqual([]);
      watchdog.stop();
    });

    it('responsive silence after a block still stalls', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      expect(await tickAfter(watchdog, real, 100)).toBe(false); // prime
      expect(await tickAfter(watchdog, real, 5000)).toBe(false);
      // The loop is responsive again and the turn makes no progress:
      // 300 more ms of ticking silence completes the 400ms stall budget
      // (100 remained after the fully-credited block).
      expect(await tickAfter(watchdog, real, 100)).toBe(false);
      expect(await tickAfter(watchdog, real, 100)).toBe(false);
      expect(await tickAfter(watchdog, real, 100)).toBe(true);
      expect(stalls).toHaveLength(1);
      watchdog.stop();
    });

    it('late ticks credit their full gap (starvation is not silence)', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      expect(await tickAfter(watchdog, real, 100)).toBe(false); // prime
      // Each tick arrives 50ms late (150ms wall per 100ms interval): the
      // loop was starved for part of every gap, so no silence accrues —
      // only on-time ticks prove responsiveness. (Excess-only crediting
      // false-stalled a healthy task during VERIFY under CI load.)
      for (let i = 0; i < 6; i++) {
        expect(await tickAfter(watchdog, real, 150)).toBe(false);
      }
      expect(stalls).toEqual([]);
      // On-time ticks resume accruing: 100 remained from the prime, so
      // three more on-time ticks complete the 400ms budget.
      expect(await tickAfter(watchdog, real, 100)).toBe(false);
      expect(await tickAfter(watchdog, real, 100)).toBe(false);
      expect(await tickAfter(watchdog, real, 100)).toBe(true);
      watchdog.stop();
    });

    it('sustained starvation (every gap past stallMs) never accumulates a stall', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      expect(await tickAfter(watchdog, real, 100)).toBe(false); // prime
      // Under load, heartbeats and ticks starve together: every tick
      // arrives 1200ms after the previous (past the 400ms budget).
      // Excess-only crediting accumulated one interval of silence per
      // tick and false-stalled a healthy task on CI.
      for (let i = 0; i < 6; i++) {
        expect(await tickAfter(watchdog, real, 1200)).toBe(false);
      }
      expect(stalls).toEqual([]);
      watchdog.stop();
    });

    it('progress noted after a block resets the responsive clock', async () => {
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      expect(await tickAfter(watchdog, real, 100)).toBe(false); // prime
      expect(await tickAfter(watchdog, real, 5000)).toBe(false);
      watchdog.noteProgress('task-1');
      for (let i = 0; i < 3; i++) {
        expect(await tickAfter(watchdog, real, 100)).toBe(false);
      }
      expect(await tickAfter(watchdog, real, 100)).toBe(true);
      watchdog.stop();
    });

    it('an injected-clock jump with on-schedule real ticks still stalls', async () => {
      // FakeClock-driven embedders (daemon tests) jump the injected clock
      // past the stall window while real ticks fire on schedule: the jump
      // is silence, not a blocked loop, and must stall.
      const stalls: { stalledForMs: number }[] = [];
      const watchdog = makeWatchdog(stalls);
      const real = { now: 0 };
      watchdog.noteProgress('task-1');
      expect(await tickAfter(watchdog, real, 100)).toBe(false); // prime
      clock.advance(5000); // injected clock jumps; real time does not
      real.now += 100;
      expect(await watchdog.tick(clock.now(), real.now)).toBe(true);
      expect(stalls).toHaveLength(1);
      watchdog.stop();
    });
  });
});
