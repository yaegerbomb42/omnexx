import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import {
  registerChild,
  unregisterChild,
  type ChildEntry,
  type ChildKind,
} from '../core/process-registry.js';
import { scrubEnv } from '../security/env-scrub.js';

/**
 * PtyBridge spawns a sandboxed command under a pseudo-terminal and exposes the
 * tiny, terminal-like surface a worker needs: `write`, `resize`, `onData` and
 * `onExit`. It is the Step 8.5 bridge between an interactive child process and
 * the rest of Omnexx.
 *
 * Backend: when `node-pty` is installed it is used (a real PTY: stdout and
 * stderr share one stream, resize is honoured, the process is tied to a PTY
 * session). Otherwise a `child_process` fallback is used: the child is spawned
 * detached (its own process group, so it can be torn down as a unit) and its
 * stdout/stderr are merged into a single data stream, mirroring a terminal.
 *
 * Every live bridge is registered with the process registry so the supervisor
 * can reap it; `dispose()` sends the term/kill sequence to the whole process
 * group and unregisters it.
 */

/** What a PTY session reports when it ends. */
export interface PtyExitInfo {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** True when the bridge killed the process because a `waitForExit` deadline lapsed. */
  timedOut?: boolean;
}

/** Exit code reported for a process the bridge killed at a `waitForExit` deadline. */
export const PTY_TIMEOUT_EXIT_CODE = 124;

/**
 * Map a signal death to the conventional shell exit code `128 + signo`. A null
 * signal with no exit code (spawn failure) maps to 1 — a failure is never
 * reported as success.
 */
export function exitCodeForSignal(signal: NodeJS.Signals | null): number {
  if (signal === null) return 1;
  const signo = osConstants.signals[signal];
  return typeof signo === 'number' ? 128 + signo : 1;
}

/** Reverse signal map (signo → name) for backends that report numeric signals. */
const SIGNAL_NAME_BY_NUMBER: ReadonlyMap<number, NodeJS.Signals> = new Map(
  Object.entries(osConstants.signals).map(([name, signo]) => [signo, name as NodeJS.Signals]),
);

function signalNameFromNumber(signo: number | undefined): NodeJS.Signals | null {
  if (signo === undefined || signo === 0) return null;
  return SIGNAL_NAME_BY_NUMBER.get(signo) ?? null;
}

/**
 * The narrow contract the bridge needs from a terminal backend. The producer
 * (node-pty or child_process) is hidden behind this so the rest of PtyBridge is
 * backend-agnostic and testable with a spy.
 */
export interface PtyBackend {
  readonly pid: number;
  readonly exitCode: number | null;
  write(data: string): void;
  /** Signal end-of-input on the child's stdin (pipe close, or EOT on a real pty). */
  endInput(): void;
  resize(cols: number, rows: number): void;
  onData(cb: (chunk: string) => void): () => void;
  onExit(cb: (info: PtyExitInfo) => void): () => void;
  kill(signal?: NodeJS.Signals): void;
}

/** Factory that produces the backend for a PtyBridge. Injected in tests. */
export type PtyBackendFactory = (options: PtyBridgeOptions) => PtyBackend;

/** Minimal process-registry surface PtyBridge depends on. Injected in tests. */
export interface PtyRegistry {
  register(entry: ChildEntry): void;
  unregister(pid: number): void;
}

export interface PtyBridgeOptions {
  /** The command to run inside the pseudo-terminal. */
  command: string;
  /** Arguments passed to the command. */
  args?: readonly string[];
  /** Working directory for the spawned process. */
  cwd?: string;
  /** Extra environment merged over the scrubbed base environment. */
  env?: NodeJS.ProcessEnv;
  /**
   * Pass the full parent environment (secrets included) instead of the
   * scrubbed base. Explicit opt-in only; the default scrubs like `daemonEnv`.
   */
  envPassthrough?: boolean;
  /** Initial terminal width in columns (used when a real pty is available). */
  cols?: number;
  /** Initial terminal height in rows. */
  rows?: number;
  /** Label recorded in the process registry. Defaults to `command`. */
  name?: string;
  /** How the child is classified in the process registry. Defaults to 'task'. */
  kind?: ChildKind;
  /**
   * Called at spawn with the child's pid and process-group id (both backends
   * lead their group/session, so pgid === pid). The daemon's watchdog
   * registers the pgid here so a hung sandboxed command can be group-killed
   * mid-flight. Never called for a failed spawn (pid -1).
   */
  onSpawn?: (info: { pid: number; pgid: number }) => void;
  /** Process-registry hooks; defaults to Omnexx's process-registry. */
  registry?: PtyRegistry;
  /** Backend factory; defaults to node-pty when present, else child_process. */
  backend?: PtyBackendFactory;
}

/* ----------------------------------------------------------------------------
 * Spawn target + environment resolution, shared by both backends.
 * -------------------------------------------------------------------------- */

/** Characters that make a bare command string a shell program, not a binary path. */
const SHELL_META = /[\s|&;<>()$`\\"'*?~#\n]/;

/**
 * Resolve what to actually spawn. Callers such as the bash tool hand over a
 * whole shell command string as `command` with no args; spawning that
 * directly (no shell) dies with ENOENT on the first space. When no args are
 * given and the command carries shell syntax, route it through `/bin/sh -c`
 * so shell strings work. A bare binary name/path still spawns directly.
 */
function resolveSpawnTarget(options: PtyBridgeOptions): { file: string; args: readonly string[] } {
  const args = options.args ?? [];
  if (args.length === 0 && process.platform !== 'win32' && SHELL_META.test(options.command)) {
    return { file: '/bin/sh', args: ['-c', options.command] };
  }
  return { file: options.command, args };
}

/**
 * The environment a PTY child runs with: the scrubbed allowlist environment
 * (the same `scrubEnv` base `daemonEnv` builds on — no secret-looking names
 * survive), with the caller's explicit `env` merged over it. The full parent
 * environment is passed only behind the explicit `envPassthrough` opt-in.
 */
function resolveSpawnEnv(options: PtyBridgeOptions): NodeJS.ProcessEnv {
  const base = options.envPassthrough === true ? { ...process.env } : scrubEnv(process.env);
  return { ...base, ...options.env, TERM: 'xterm-256color' };
}

/* ----------------------------------------------------------------------------
 * node-pty backend (used when the optional dependency is installed).
 * -------------------------------------------------------------------------- */

/** The tiny shape of the node-pty module we use. */
interface NodePtyLib {
  spawn(
    file: string,
    args: readonly string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      useConpty?: boolean;
    },
  ): NodePtyProcess;
}

/** The tiny shape of a node-pty process we use. */
interface NodePtyProcess {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (exitCode: number, signal?: number) => void): void;
  kill(signal?: string): void;
}

/** Load node-pty if it is installed; returns undefined otherwise. */
function loadNodePty(): NodePtyLib | undefined {
  try {
    const require = createRequire(import.meta.url);
    const mod = require('node-pty') as unknown;
    if (
      typeof mod === 'object' &&
      mod !== null &&
      typeof (mod as NodePtyLib).spawn === 'function'
    ) {
      return mod as NodePtyLib;
    }
  } catch {
    // node-pty is an optional dependency; fall back to child_process.
  }
  return undefined;
}

class NodePtyBackend implements PtyBackend {
  private readonly proc: NodePtyProcess;
  private readonly dataCbs = new Set<(chunk: string) => void>();
  private readonly exitCbs = new Set<(info: PtyExitInfo) => void>();
  private exitInfo: PtyExitInfo = { exitCode: null, signal: null };
  private exitedFlag = false;

  constructor(lib: NodePtyLib, options: PtyBridgeOptions) {
    const target = resolveSpawnTarget(options);
    this.proc = lib.spawn(target.file, target.args, {
      name: options.name ?? options.command,
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: resolveSpawnEnv(options),
      useConpty: true,
    });
    this.proc.onData((data) => {
      for (const cb of this.dataCbs) cb(data);
    });
    this.proc.onExit((code, signal) => {
      if (this.exitedFlag) return;
      this.exitedFlag = true;
      const signalName = signalNameFromNumber(signal);
      // A signal death reports exitCode null + the signal, so callers can map
      // it to 128+signo instead of mistaking it for a clean exit.
      this.exitInfo =
        signalName !== null
          ? { exitCode: null, signal: signalName }
          : { exitCode: code, signal: null };
      for (const cb of this.exitCbs) cb(this.exitInfo);
    });
  }

  get pid(): number {
    return this.proc.pid;
  }

  get exitCode(): number | null {
    return this.exitInfo.exitCode;
  }

  write(data: string): void {
    if (this.exitedFlag) return;
    try {
      this.proc.write(data);
    } catch {
      // The pty closed between the check and the write; nothing to deliver to.
    }
  }

  endInput(): void {
    // A real pty has no stdin close; EOT (^D) is the EOF the line discipline delivers.
    this.write('\x04');
  }

  resize(cols: number, rows: number): void {
    if (this.exitedFlag) return;
    try {
      this.proc.resize(cols, rows);
    } catch {
      // Same race as write(): the session is gone.
    }
  }

  onData(cb: (chunk: string) => void): () => void {
    this.dataCbs.add(cb);
    return () => {
      this.dataCbs.delete(cb);
    };
  }

  onExit(cb: (info: PtyExitInfo) => void): () => void {
    this.exitCbs.add(cb);
    return () => {
      this.exitCbs.delete(cb);
    };
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    try {
      this.proc.kill(signal);
      return;
    } catch {
      // node-pty can refuse (session already reaped); fall through to
      // signaling the process group directly — node-pty spawns a session
      // leader, so -pid reaches the whole tree.
    }
    if (this.pid > 0) {
      try {
        process.kill(-this.pid, signal);
        return;
      } catch {
        // fall through to the bare pid
      }
      try {
        process.kill(this.pid, signal);
      } catch {
        // already gone
      }
    }
  }
}

/* ----------------------------------------------------------------------------
 * child_process fallback backend (used when node-pty is absent). The child is
 * spawned detached so it leads its own process group, which the supervisor can
 * terminate as a unit. stdout and stderr are merged into one data stream,
 * matching a terminal's behaviour.
 * -------------------------------------------------------------------------- */

class ChildPtyBackend implements PtyBackend {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly dataCbs = new Set<(chunk: string) => void>();
  private readonly exitCbs = new Set<(info: PtyExitInfo) => void>();
  private exitInfo: PtyExitInfo = { exitCode: null, signal: null };
  private exitedFlag = false;

  constructor(options: PtyBridgeOptions) {
    const target = resolveSpawnTarget(options);
    const child = spawn(target.file, target.args, {
      cwd: options.cwd,
      env: resolveSpawnEnv(options),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.child = child;
    // Permanent no-op error listeners on every stdio stream: a write racing
    // the child's exit raises EPIPE asynchronously, and an 'error' event
    // with no listener crashes the whole host process. These stay attached
    // for the child's lifetime; real failures still surface via 'exit'.
    child.stdin.on('error', () => {
      /* swallow EPIPE */
    });
    child.stdout.on('error', () => {
      /* swallow EPIPE */
    });
    child.stderr.on('error', () => {
      /* swallow EPIPE */
    });
    child.stdout.on('data', (buf: Buffer) => {
      this.emitData(buf.toString('utf8'));
    });
    child.stderr.on('data', (buf: Buffer) => {
      this.emitData(buf.toString('utf8'));
    });
    child.on('error', () => {
      // Spawn failure (e.g. ENOENT) or a kill error: the process never ran
      // or is already gone. Report a plain failure — null code, no signal —
      // never a fabricated signal death. The once-guard in emitExit keeps a
      // trailing 'exit' from double-reporting.
      this.emitExit({ exitCode: null, signal: null });
    });
    child.on('exit', (code, signal) => {
      this.emitExit({ exitCode: code, signal });
    });
  }

  private emitData(chunk: string): void {
    for (const cb of this.dataCbs) cb(chunk);
  }

  private emitExit(info: PtyExitInfo): void {
    if (this.exitedFlag) return;
    this.exitedFlag = true;
    this.exitInfo = info;
    for (const cb of this.exitCbs) cb(info);
  }

  get pid(): number {
    return this.child.pid ?? -1;
  }

  get exitCode(): number | null {
    return this.exitInfo.exitCode;
  }

  write(data: string): void {
    if (this.exitedFlag) return;
    const stdin = this.child.stdin;
    if (stdin.destroyed || !stdin.writable) return;
    try {
      stdin.write(data);
    } catch {
      // Raced the child's exit; the permanent error listener absorbs EPIPE.
    }
  }

  endInput(): void {
    if (this.exitedFlag) return;
    try {
      this.child.stdin.end();
    } catch {
      // Raced the child's exit; EOF is moot once the process is gone.
    }
  }

  resize(): void {
    // No real pty in the fallback: there is nothing to resize. Kept as a
    // no-op so the bridge surface is identical regardless of backend.
  }

  onData(cb: (chunk: string) => void): () => void {
    this.dataCbs.add(cb);
    return () => {
      this.dataCbs.delete(cb);
    };
  }

  onExit(cb: (info: PtyExitInfo) => void): () => void {
    this.exitCbs.add(cb);
    return () => {
      this.exitCbs.delete(cb);
    };
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    // The child leads its own process group (detached spawn): signal the whole
    // group first, then fall back to the bare pid. A failed spawn leaves pid -1:
    // process.kill(-(-1)) would target PID 1, and process.kill(-1) would
    // broadcast to every process the caller may signal — so never group-kill
    // an invalid pid; the bare child.kill on a failed spawn is a no-op.
    if (this.pid > 0) {
      try {
        process.kill(-this.pid, signal);
        return;
      } catch {
        // fall through to the bare pid
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // already gone
    }
  }
}

const defaultBackendFactory: PtyBackendFactory = (options) => {
  const lib = loadNodePty();
  return lib !== undefined ? new NodePtyBackend(lib, options) : new ChildPtyBackend(options);
};

const builtInRegistry: PtyRegistry = {
  register(entry) {
    registerChild(entry);
  },
  unregister(pid) {
    unregisterChild(pid);
  },
};

/**
 * A pseudo-terminal bridge for a sandboxed command. Create one, call `start()`
 * (or use the `spawnPty` helper), then feed it via `write`, watch `onData`,
 * resize via `resize`, and tear it down with `dispose()`.
 */
/** Grace between SIGTERM and SIGKILL when the bridge tears a process down. */
const TERM_GRACE_MS = 3_000;
/** Bounded wait for the process to actually exit after SIGKILL. */
const KILL_WAIT_MS = 2_000;

/** True while any member of the process group led by `pid` is still alive. */
function groupAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Poll (bounded) until the process group led by `pid` has no members. */
async function waitGroupEmpty(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (groupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 25);
      timer.unref();
    });
  }
}

export class PtyBridge {
  private readonly options: PtyBridgeOptions;
  private readonly registry: PtyRegistry;
  private backend: PtyBackend | null = null;
  private disposed = false;
  private registered = false;
  private readonly dataCbs = new Set<(chunk: string) => void>();
  private readonly exitCbs = new Set<(info: PtyExitInfo) => void>();
  private _exitCode: number | null = null;
  private _exited = false;
  private _timedOut = false;
  private exitInfo: PtyExitInfo | null = null;
  private exitedPromise: Promise<void> | null = null;
  private resolveExited: (() => void) | null = null;
  private terminatePromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;

  constructor(options: PtyBridgeOptions) {
    this.options = options;
    this.registry = options.registry ?? builtInRegistry;
  }

  /** Spawn the terminal session. Idempotent; throws after `dispose()`. */
  start(): this {
    if (this.disposed) throw new Error('PtyBridge has been disposed');
    if (this.backend !== null) return this;
    const backend = (this.options.backend ?? defaultBackendFactory)(this.options);
    this.backend = backend;
    backend.onData((chunk) => {
      for (const cb of this.dataCbs) cb(chunk);
    });
    backend.onExit((info) => {
      this.handleExit(info);
    });
    // A failed spawn leaves pid -1: there is no process to track, and
    // registering it would hand the reaper an entry it must never signal.
    if (backend.pid > 0) {
      this.registry.register({
        pid: backend.pid,
        pgid: backend.pid,
        kind: this.options.kind ?? 'task',
        command: this.options.name ?? this.options.command,
        startedAt: Date.now(),
      });
      this.registered = true;
      this.options.onSpawn?.({ pid: backend.pid, pgid: backend.pid });
    }
    return this;
  }

  /** The OS pid of the spawned process (or -1 before start). */
  get pid(): number {
    return this.backend?.pid ?? -1;
  }

  /** The process exit code once it ends, else null. */
  get exitCode(): number | null {
    return this._exitCode;
  }

  /** Whether the process has ended (by exit or by dispose). */
  get exited(): boolean {
    return this._exited;
  }

  /** Write a chunk to the terminal (stdin of the child). Throws after `dispose()`. */
  write(data: string): void {
    if (this.disposed) throw new Error('PtyBridge has been disposed');
    this.start();
    if (this.backend !== null) this.backend.write(data);
  }

  /** Signal end-of-input on the child's stdin. Throws after `dispose()`. */
  endInput(): void {
    if (this.disposed) throw new Error('PtyBridge has been disposed');
    this.start();
    if (this.backend !== null) this.backend.endInput();
  }

  /** Resize the terminal. No-op when the backend has no real terminal. Throws after `dispose()`. */
  resize(cols: number, rows: number): void {
    if (this.disposed) throw new Error('PtyBridge has been disposed');
    this.start();
    if (this.backend !== null) this.backend.resize(cols, rows);
  }

  /** Subscribe to merged output chunks. Returns an unsubscribe function. */
  onData(cb: (chunk: string) => void): () => void {
    this.dataCbs.add(cb);
    return () => {
      this.dataCbs.delete(cb);
    };
  }

  /** Subscribe to the terminal closing. Returns an unsubscribe function. */
  onExit(cb: (info: PtyExitInfo) => void): () => void {
    this.exitCbs.add(cb);
    return () => {
      this.exitCbs.delete(cb);
    };
  }

  /**
   * Resolve when the terminal closes (or immediately if it already has). With
   * a finite `timeoutMs`, a lapsed deadline KILLS the process (SIGTERM, grace,
   * SIGKILL, bounded wait for the exit) and resolves with exit code 124 and
   * `timedOut: true` — a timeout is never reported as a clean exit, and the
   * process is never left running behind the caller's back.
   */
  async waitForExit(timeoutMs = Number.POSITIVE_INFINITY): Promise<PtyExitInfo> {
    if (this._exited) return this.finalInfo();
    if (timeoutMs === Number.POSITIVE_INFINITY) {
      await this.exitedPromiseOrCreate();
      return this.finalInfo();
    }
    const timerRef: { current?: ReturnType<typeof setTimeout> } = {};
    const timedOut = await Promise.race([
      this.exitedPromiseOrCreate().then(() => false),
      new Promise<boolean>((resolve) => {
        timerRef.current = setTimeout(() => {
          resolve(true);
        }, timeoutMs);
        timerRef.current.unref();
      }),
    ]);
    clearTimeout(timerRef.current);
    // `exited` (the getter), not `_exited`: the exit may have landed while
    // the race was in flight, and a clean exit must not be re-reported as
    // a timeout death.
    if (!timedOut || this.exited) return this.finalInfo();
    this._timedOut = true;
    await this.terminate();
    return this.finalInfo();
  }

  /**
   * SIGTERM the whole process group, wait a grace for a clean exit, SIGKILL
   * the group if it is still alive, wait (bounded) for the exit to land, and
   * unregister the child. Safe to call more than once; every call awaits the
   * same teardown.
   */
  dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = (async () => {
      await this.terminate();
      this.unregisterOnce();
      this.backend = null;
    })();
    return this.disposePromise;
  }

  /** The info every waiter and subscriber sees: a timeout death reports 124. */
  private finalInfo(): PtyExitInfo {
    if (this._timedOut) {
      return {
        exitCode: PTY_TIMEOUT_EXIT_CODE,
        signal: this.exitInfo?.signal ?? null,
        timedOut: true,
      };
    }
    return this.exitInfo ?? { exitCode: null, signal: null };
  }

  private exitedPromiseOrCreate(): Promise<void> {
    this.exitedPromise ??= new Promise((resolve) => {
      this.resolveExited = resolve;
    });
    return this.exitedPromise;
  }

  /** Wait up to `ms` for the exit event; resolves early when it lands. */
  private waitExited(ms: number): Promise<void> {
    if (this._exited) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      void this.exitedPromiseOrCreate().then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * SIGTERM → grace → SIGKILL → bounded wait. Runs once. Escalation is
   * keyed on GROUP liveness, not just the leader's exit: a grandchild that
   * ignores SIGTERM outlives a cooperative leader, and only a group SIGKILL
   * reaps it.
   */
  private terminate(): Promise<void> {
    this.terminatePromise ??= (async () => {
      const backend = this.backend;
      if (backend === null) return;
      const pid = backend.pid;
      backend.kill('SIGTERM');
      // Leader still running: wait for its exit. Leader already gone
      // (natural exit that left background grandchildren): give the group
      // the same grace to die on SIGTERM before escalating.
      if (!this._exited) await this.waitExited(TERM_GRACE_MS);
      else await waitGroupEmpty(pid, TERM_GRACE_MS);
      if (!this._exited || groupAlive(pid)) {
        backend.kill('SIGKILL');
        await this.waitExited(KILL_WAIT_MS);
        await waitGroupEmpty(pid, KILL_WAIT_MS);
      }
    })();
    return this.terminatePromise;
  }

  private unregisterOnce(): void {
    if (!this.registered) return;
    this.registered = false;
    const pid = this.backend?.pid;
    if (pid !== undefined && pid > 0) this.registry.unregister(pid);
  }

  private handleExit(info: PtyExitInfo): void {
    if (this._exited) return;
    this._exited = true;
    this.exitInfo = info;
    this._exitCode = info.exitCode;
    // A naturally-exited process leaves the registry at once: its pid may
    // be recycled by an unrelated process, and a lingering entry would
    // hand the reaper a pid it must never signal. dispose() unregisters
    // only what is still registered.
    this.unregisterOnce();
    const final = this.finalInfo();
    for (const cb of this.exitCbs) cb(final);
    this.resolveExited?.();
  }
}

/** Convenience: spawn and start a PtyBridge in one call. */
export function spawnPty(options: PtyBridgeOptions): PtyBridge {
  return new PtyBridge(options).start();
}
