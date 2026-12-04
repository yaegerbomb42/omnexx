import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { pidAlive } from '../../../src/core/lock.js';
import {
  defaultSessionPool,
  runArgv,
  runDisposableShell,
  ShellSession,
} from '../../../src/core/exec.js';

const env = { PATH: '/usr/bin:/bin', HOME: tmpdir() };

async function waitForDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((res) => setTimeout(res, 50));
  }
  return !pidAlive(pid);
}

describe('runDisposableShell timeout / abort', () => {
  it('cancels the delayed SIGKILL once the child has exited', async () => {
    const seen: { pid: number; sig: NodeJS.Signals | number | undefined }[] = [];
    const real = process.kill.bind(process);
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
      seen.push({ pid, sig: sig as NodeJS.Signals });
      return real(pid, sig);
    });
    try {
      const r = await runDisposableShell('sleep 5', {
        cwd: tmpdir(),
        env,
        timeoutMs: 40,
        killGraceMs: 80,
      });
      expect(r.timedOut).toBe(true);
      const afterExit = seen.length;
      await new Promise((res) => setTimeout(res, 120));
      expect(seen.length).toBe(afterExit);
      expect(seen.filter((k) => k.sig === 'SIGKILL').length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('settles with aborted=true and does not leak the child', async () => {
    const ac = new AbortController();
    const p = runDisposableShell('sleep 30', {
      cwd: tmpdir(),
      env,
      signal: ac.signal,
      timeoutMs: 10_000,
      killGraceMs: 50,
    });
    ac.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
  });

  it('honours a signal that was already aborted before the command started', async () => {
    const ac = new AbortController();
    ac.abort();
    const marker = `${tmpdir()}/omnexx-aborted-${String(process.pid)}-${String(Date.now())}`;
    const r = await runDisposableShell(`touch '${marker}'`, {
      cwd: tmpdir(),
      env,
      signal: ac.signal,
      timeoutMs: 10_000,
      killGraceMs: 50,
    });
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    // Give the shell every chance to run the command if it survived the kill.
    await new Promise((res) => setTimeout(res, 150));
    expect(existsSync(marker)).toBe(false);
  });
});

describe('SessionPool.disposeAll', () => {
  afterEach(() => {
    defaultSessionPool.disposeAll();
  });

  it('kills the persistent shells so the process can exit', async () => {
    const s = defaultSessionPool.getOrCreate(tmpdir(), 'dispose-me', env);
    const r = await s.exec('echo "PID=$$"', { cwd: tmpdir(), env, timeoutMs: 5_000 });
    const pid = Number(/PID=(\d+)/.exec(r.output)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    defaultSessionPool.disposeAll();
    // SIGKILL lands at once; the reap takes a tick.
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ESRCH');
        break;
      }
      if (i === 19) throw new Error(`shell ${pid} survived disposeAll`);
      await new Promise((res) => setTimeout(res, 50));
    }
    // The pool still works after disposal: the next command respawns the shell.
    const again = await defaultSessionPool
      .getOrCreate(tmpdir(), 'dispose-me', env)
      .exec('echo back', { cwd: tmpdir(), env, timeoutMs: 5_000 });
    expect(again.output).toContain('back');
  });
});

describe('ShellSession interrupt vs next command', () => {
  afterEach(() => {
    defaultSessionPool.disposeAll();
  });

  it('does not SIGKILL the next command with a leftover reap timer', async () => {
    const s = new ShellSession('reap-race', tmpdir(), env);
    try {
      const first = await s.exec('sleep 2', { cwd: tmpdir(), env, timeoutMs: 25 });
      expect(first.timedOut).toBe(true);
      const second = await s.exec('sleep 0.15 && echo survived', {
        cwd: tmpdir(),
        env,
        timeoutMs: 2_000,
      });
      expect(second.timedOut).toBe(false);
      expect(second.output).toContain('survived');
    } finally {
      s.dispose();
    }
  });

  it('settles a follow-up command after the shell is killed', async () => {
    const s = new ShellSession('dead-shell', tmpdir(), env);
    try {
      await Promise.race([
        s.exec('kill -9 $$', { cwd: tmpdir(), env, timeoutMs: 2_000 }),
        new Promise<never>((_, reject) =>
          setTimeout(() => {
            reject(new Error('kill -9 $$ hung'));
          }, 3_000),
        ),
      ]);
      const r = await Promise.race([
        s.exec('echo hello', { cwd: tmpdir(), env, timeoutMs: 2_000 }),
        new Promise<never>((_, reject) =>
          setTimeout(() => {
            reject(new Error('follow-up hung'));
          }, 3_000),
        ),
      ]);
      expect(r.output).toContain('hello');
    } finally {
      s.dispose();
    }
  });
});

describe('ShellSession output cap', () => {
  afterEach(() => {
    defaultSessionPool.disposeAll();
  });

  it('caps a spewing command at the head+tail budget and still finds the sentinel', async () => {
    const s = new ShellSession('spew-cap', tmpdir(), env);
    try {
      // 20 MB of output: retained output must stay within the 8 MB budget
      // (plus the truncation marker), and completion must still be detected.
      const r = await s.exec('yes | head -c 20000000', {
        cwd: tmpdir(),
        env,
        timeoutMs: 20_000,
      });
      expect(r.timedOut).toBe(false);
      expect(r.exitCode).toBe(0);
      expect(r.output.length).toBeLessThan(8_100_000);
      expect(r.output).toContain('characters of output truncated');
      // Head and tail both survive: output starts and ends with the spew.
      expect(r.output.startsWith('y\n')).toBe(true);
      expect(r.output.endsWith('y\n')).toBe(true);
    } finally {
      s.dispose();
    }
  });

  it('keeps small output byte-identical (no truncation marker)', async () => {
    const s = new ShellSession('small-output', tmpdir(), env);
    try {
      const r = await s.exec('printf "line1\\nline2\\n"', { cwd: tmpdir(), env, timeoutMs: 5_000 });
      expect(r.exitCode).toBe(0);
      expect(r.output).toBe('line1\nline2\n');
    } finally {
      s.dispose();
    }
  });
});

describe('ShellSession descendant reap on timeout', () => {
  afterEach(() => {
    defaultSessionPool.disposeAll();
  });

  it('reaps a TERM-ignoring grandchild even when the foreground dies fast', async () => {
    if (process.platform === 'win32') return;
    const s = new ShellSession('reap-grandchild', tmpdir(), env);
    try {
      // The foreground `sleep 60` dies on SIGTERM at once, so the shell
      // emits its sentinel quickly. The backgrounded grandchild ignores
      // SIGTERM (SIG_IGN survives its exec). The old settle-cancels-reap
      // behaviour leaked it; the reap must run to completion and SIGKILL it.
      const r = await s.exec('bash -c \'(trap "" TERM; exec sleep 60) & echo GC=$!; sleep 60\'', {
        cwd: tmpdir(),
        env,
        timeoutMs: 400,
      });
      expect(r.timedOut).toBe(true);
      const gc = Number(/GC=(\d+)/.exec(r.output)?.[1]);
      expect(gc).toBeGreaterThan(0);
      expect(await waitForDead(gc)).toBe(true);

      // The session shell survived the reap and still serves commands.
      const next = await s.exec('echo still-alive', { cwd: tmpdir(), env, timeoutMs: 5_000 });
      expect(next.output).toContain('still-alive');
      expect(next.timedOut).toBe(false);
    } finally {
      s.dispose();
    }
  });

  it('reaps a TERM-ignoring foreground tree on timeout', async () => {
    if (process.platform === 'win32') return;
    const s = new ShellSession('reap-foreground', tmpdir(), env);
    try {
      const r = await s.exec('bash -c \'sleep 60 & echo GC=$!; trap "" TERM; wait\'', {
        cwd: tmpdir(),
        env,
        timeoutMs: 400,
      });
      expect(r.timedOut).toBe(true);
      const gc = Number(/GC=(\d+)/.exec(r.output)?.[1]);
      expect(gc).toBeGreaterThan(0);
      expect(await waitForDead(gc)).toBe(true);
    } finally {
      s.dispose();
    }
  });
});

describe('spawn tracking (onSpawn/onExit/pgid)', () => {
  it('runDisposableShell reports spawn + exit and returns the pgid', async () => {
    const events: string[] = [];
    const r = await runDisposableShell('echo hi', {
      cwd: tmpdir(),
      env,
      timeoutMs: 5_000,
      onSpawn: (info) => events.push(`spawn:${info.pid}:${info.pgid}`),
      onExit: (info) => events.push(`exit:${info.pid}:${info.pgid}`),
    });
    expect(r.exitCode).toBe(0);
    expect(r.pgid).toBeGreaterThan(0);
    expect(events).toHaveLength(2);
    expect(events[0]).toBe(`spawn:${r.pgid}:${r.pgid}`);
    expect(events[1]).toBe(`exit:${r.pgid}:${r.pgid}`);
  });

  it('watchdog-style group kill via the onSpawn pgid terminates a hung disposable shell', async () => {
    if (process.platform === 'win32') return;
    let pgid = 0;
    const p = runDisposableShell('sleep 30', {
      cwd: tmpdir(),
      env,
      timeoutMs: 60_000,
      onSpawn: (info) => {
        pgid = info.pgid;
      },
    });
    const deadline = Date.now() + 5_000;
    while (pgid === 0 && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 10));
    }
    expect(pgid).toBeGreaterThan(0);
    process.kill(-pgid, 'SIGKILL');
    const r = await p;
    expect(r.exitCode).not.toBe(0);
    expect(await waitForDead(pgid)).toBe(true);
  });

  it('ShellSession reports the shell pgid per command and clears it on exit', async () => {
    if (process.platform === 'win32') return;
    const s = new ShellSession('spawn-track', tmpdir(), env);
    try {
      const spawns: { pid: number; pgid: number }[] = [];
      const exits: { pid: number; pgid: number }[] = [];
      const r1 = await s.exec('echo one', {
        cwd: tmpdir(),
        env,
        timeoutMs: 5_000,
        onSpawn: (info) => spawns.push(info),
        onExit: (info) => exits.push(info),
      });
      expect(r1.exitCode).toBe(0);
      expect(spawns).toHaveLength(1);
      expect(exits).toHaveLength(1);
      expect(spawns[0]?.pgid).toBe(spawns[0]?.pid);
      expect(r1.pgid).toBe(spawns[0]?.pgid);
      // Second command reuses the same shell process group.
      const r2 = await s.exec('echo two', {
        cwd: tmpdir(),
        env,
        timeoutMs: 5_000,
        onSpawn: (info) => spawns.push(info),
        onExit: (info) => exits.push(info),
      });
      expect(r2.pgid).toBe(r1.pgid);
      expect(spawns).toHaveLength(2);
      expect(exits).toHaveLength(2);
    } finally {
      s.dispose();
    }
  });

  it('runArgv reports spawn + exit and returns the pgid', async () => {
    const events: string[] = [];
    const stamp = `${String(process.pid)}-${String(Date.now())}`;
    const r = await runArgv(['echo', 'argv-hi'], {
      cwd: tmpdir(),
      env,
      timeoutMs: 5_000,
      redact: (s) => s,
      stdoutPath: `${tmpdir()}/omnexx-argv-out-${stamp}.log`,
      stderrPath: `${tmpdir()}/omnexx-argv-err-${stamp}.log`,
      onSpawn: (info) => events.push(`spawn:${info.pgid}`),
      onExit: (info) => events.push(`exit:${info.pgid}`),
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('argv-hi');
    expect(r.pgid).toBeGreaterThan(0);
    expect(events).toEqual([`spawn:${r.pgid}`, `exit:${r.pgid}`]);
  });

  it('pre-aborted ShellSession command never runs', async () => {
    if (process.platform === 'win32') return;
    const s = new ShellSession('pre-abort', tmpdir(), env);
    try {
      const marker = `${tmpdir()}/omnexx-session-aborted-${String(process.pid)}-${String(Date.now())}`;
      const ac = new AbortController();
      ac.abort();
      const r = await s.exec(`touch '${marker}'`, {
        cwd: tmpdir(),
        env,
        signal: ac.signal,
        timeoutMs: 5_000,
      });
      expect(r.exitCode).toBe(124);
      await new Promise((res) => setTimeout(res, 150));
      expect(existsSync(marker)).toBe(false);
      // The session stays usable afterwards.
      const r2 = await s.exec('echo alive', { cwd: tmpdir(), env, timeoutMs: 5_000 });
      expect(r2.exitCode).toBe(0);
      expect(r2.output).toContain('alive');
    } finally {
      s.dispose();
    }
  });
});
