/**
 * Step 8.6 — Sandbox execution session & wiring.
 * Bridges agent loops and tool contexts to isolated sandbox runtimes (MicroVM,
 * Container, or Shadow Worktree) and PTY streams.
 *
 * Fail-closed contract: when a runtime is configured but unavailable,
 * `execute()` throws instead of silently running the command on the host.
 * Host execution behind a configured runtime requires the explicit
 * `allowHostFallback` opt-in, and every result names the path that ran.
 * Children get a scrubbed environment by default (see `PtyBridge`); the full
 * parent environment passes only behind `envPassthrough`.
 */

import { PathJail } from '../security/paths.js';
import { assertPathInJail } from '../security/path-jail.js';
import {
  exitCodeForSignal,
  spawnPty,
  type PtyBridge,
  type PtyBridgeOptions,
} from './pty-bridge.js';
import type { ISandboxRuntime, SandboxRunOptions, SandboxRunResult } from './runtime/types.js';
import { provisionShadowWorkspace, type ShadowWorkspace } from './workspace-manager.js';

/** Thrown when a configured sandbox runtime is unavailable and host fallback is not opted in. */
export class SandboxRuntimeUnavailableError extends Error {
  readonly runtimeKind: ISandboxRuntime['kind'];

  constructor(runtimeKind: ISandboxRuntime['kind']) {
    super(
      `sandbox runtime '${runtimeKind}' is configured but unavailable; refusing to run on the host ` +
        `(set allowHostFallback on the session to permit host execution)`,
    );
    this.name = 'SandboxRuntimeUnavailableError';
    this.runtimeKind = runtimeKind;
  }
}

export interface SandboxSessionOptions {
  readonly workspaceRoot: string;
  readonly runtime?: ISandboxRuntime;
  readonly useShadow?: boolean;
  /**
   * Permit host execution when a configured runtime reports unavailable.
   * Default false: an unavailable runtime fails closed with
   * {@link SandboxRuntimeUnavailableError} instead of silently downgrading
   * isolation. (With no runtime configured at all, the host path is the
   * session's explicit configuration and always runs.)
   */
  readonly allowHostFallback?: boolean;
  /**
   * Pass the full parent environment to sandbox children instead of the
   * scrubbed default. Explicit opt-in only.
   */
  readonly envPassthrough?: boolean;
}

/** Retained-output budget for one `execute()`: head + rolling tail, middle dropped. */
const OUTPUT_HEAD_CHARS = 1_000_000;
const OUTPUT_TAIL_CHARS = 7_000_000;

/**
 * Bounded output accumulator: keeps the first {@link OUTPUT_HEAD_CHARS} and
 * the last {@link OUTPUT_TAIL_CHARS} characters, dropping (and counting) the
 * middle, so a spewing command cannot grow memory without bound.
 */
class OutputWindow {
  private head = '';
  private tail = '';
  private totalChars = 0;

  push(chunk: string): void {
    this.totalChars += chunk.length;
    if (this.head.length < OUTPUT_HEAD_CHARS) {
      const room = OUTPUT_HEAD_CHARS - this.head.length;
      this.head += chunk.slice(0, room);
      const rest = chunk.slice(room);
      if (rest !== '') this.tail = (this.tail + rest).slice(-OUTPUT_TAIL_CHARS);
    } else {
      this.tail = (this.tail + chunk).slice(-OUTPUT_TAIL_CHARS);
    }
  }

  toString(): string {
    const dropped = this.totalChars - this.head.length - this.tail.length;
    if (dropped <= 0) return this.head + this.tail;
    return `${this.head}\n[omnexx: ${dropped} characters of output truncated]\n${this.tail}`;
  }
}

export class SandboxSession {
  readonly jail: PathJail;
  readonly jailRoot: string;
  readonly runtime?: ISandboxRuntime;
  private readonly shadow?: ShadowWorkspace;
  private readonly allowHostFallback: boolean;
  private readonly envPassthrough: boolean;
  private activePty: PtyBridge | null = null;
  /** Bridges spawned by in-flight `execute()` calls, so cleanup can kill them all. */
  private readonly inFlight = new Set<PtyBridge>();
  private disposed = false;

  private constructor(
    jailRoot: string,
    options: {
      runtime?: ISandboxRuntime;
      shadow?: ShadowWorkspace;
      allowHostFallback?: boolean;
      envPassthrough?: boolean;
    },
  ) {
    this.jailRoot = jailRoot;
    this.jail = new PathJail(jailRoot);
    if (options.runtime) {
      this.runtime = options.runtime;
    }
    if (options.shadow) {
      this.shadow = options.shadow;
    }
    this.allowHostFallback = options.allowHostFallback === true;
    this.envPassthrough = options.envPassthrough === true;
  }

  static async create(options: SandboxSessionOptions): Promise<SandboxSession> {
    const wiring = {
      ...(options.runtime ? { runtime: options.runtime } : {}),
      ...(options.allowHostFallback ? { allowHostFallback: true } : {}),
      ...(options.envPassthrough ? { envPassthrough: true } : {}),
    };
    if (options.useShadow) {
      const shadow = await provisionShadowWorkspace(options.workspaceRoot);
      return new SandboxSession(shadow.path, { ...wiring, shadow });
    }
    return new SandboxSession(options.workspaceRoot, wiring);
  }

  /**
   * Asserts a path is contained strictly within this sandbox session's jail root.
   */
  assertPath(candidatePath: string, mode: 'read' | 'write' = 'write'): string {
    return assertPathInJail(candidatePath, this.jailRoot, { mode });
  }

  /**
   * Executes a command inside the sandbox runtime. A configured-but-unavailable
   * runtime fails closed (throws) unless the session opted into host fallback;
   * the result always names the execution path that ran. A timeout kills the
   * process and reports exit code 124; a signal death reports 128+signo; the
   * duration is measured, never fabricated.
   */
  async execute(options: SandboxRunOptions): Promise<SandboxRunResult> {
    if (this.disposed) {
      throw new Error('SandboxSession has been disposed');
    }
    if (this.runtime) {
      const isAvail = await this.runtime.isAvailable();
      if (isAvail) {
        const result = await this.runtime.run({
          ...options,
          cwd: options.cwd ? this.assertPath(options.cwd) : this.jailRoot,
        });
        return { ...result, executionPath: 'runtime' };
      }
      if (!this.allowHostFallback) {
        throw new SandboxRuntimeUnavailableError(this.runtime.kind);
      }
    }

    const bridgeOptions: PtyBridgeOptions = {
      command: options.command,
      ...(options.args ? { args: options.args } : {}),
      cwd: options.cwd ? this.assertPath(options.cwd) : this.jailRoot,
      ...(options.env ? { env: options.env } : {}),
      ...(this.envPassthrough ? { envPassthrough: true } : {}),
      ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
    };

    const started = Date.now();
    const bridge = spawnPty(bridgeOptions);
    this.inFlight.add(bridge);
    const output = new OutputWindow();
    bridge.onData((chunk) => {
      output.push(chunk);
    });
    if (options.onExit) {
      const onExit = options.onExit;
      bridge.onExit(() => {
        if (bridge.pid > 0) onExit({ pid: bridge.pid, pgid: bridge.pid });
      });
    }
    if (options.stdin !== undefined) {
      bridge.write(options.stdin);
      bridge.endInput();
    }

    // Abort kills the process (bridge dispose = group TERM→KILL) instead of
    // waiting out the timeout; the result reports `aborted`, never success.
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      void bridge.dispose().catch(() => undefined);
    };
    // Read through a call: `aborted` flips inside onAbort while this
    // method awaits, which control-flow narrowing cannot see.
    const isAborted = (): boolean => aborted;
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const exitInfo = await bridge.waitForExit(options.timeoutMs ?? 60_000);
      return {
        exitCode: isAborted()
          ? 124
          : exitInfo.timedOut === true
            ? 124
            : (exitInfo.exitCode ?? exitCodeForSignal(exitInfo.signal)),
        stdout: output.toString(),
        stderr: '',
        timedOut: !isAborted() && exitInfo.timedOut === true,
        ...(isAborted() ? { aborted: true } : {}),
        durationMs: Date.now() - started,
        executionPath: 'host',
        ...(bridge.pid > 0 ? { pgid: bridge.pid } : {}),
      };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      this.inFlight.delete(bridge);
      // The bridge is always torn down: a timeout already killed the process,
      // and dispose() unregisters it and awaits any straggler exit.
      await bridge.dispose();
    }
  }

  /**
   * Spawns an interactive PTY bridge session strictly anchored to this sandbox root.
   */
  spawnPty(options: Partial<PtyBridgeOptions> = {}): PtyBridge {
    if (this.disposed) {
      throw new Error('SandboxSession has been disposed');
    }
    const defaultShell =
      process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL ?? '/bin/bash');
    const bridgeOptions: PtyBridgeOptions = {
      command: options.command ?? defaultShell,
      ...(options.args ? { args: options.args } : {}),
      cwd: options.cwd ? this.assertPath(options.cwd) : this.jailRoot,
      ...(options.env ? { env: options.env } : {}),
      ...((options.envPassthrough ?? this.envPassthrough) ? { envPassthrough: true } : {}),
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      name: options.name ?? 'Omnexx: Sandbox Session',
    };

    const pty = spawnPty(bridgeOptions);
    // Replacing the interactive bridge must not leak the previous one: its
    // process would run on, registered but unreachable.
    const previous = this.activePty;
    this.activePty = pty;
    if (previous !== null) void previous.dispose().catch(() => undefined);
    return pty;
  }

  /**
   * Releases active PTY processes and tears down shadow workspace copies.
   * In-flight `execute()` bridges are disposed (and awaited) first, so no
   * sandboxed process outlives the session or holds the shadow tree open
   * while it is removed.
   */
  async cleanup(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const bridges = [...this.inFlight];
    this.inFlight.clear();
    await Promise.all(bridges.map((b) => b.dispose().catch(() => undefined)));
    if (this.activePty) {
      await this.activePty.dispose();
      this.activePty = null;
    }
    if (this.runtime) {
      await this.runtime.cleanup();
    }
    if (this.shadow) {
      await this.shadow.cleanup();
    }
  }
}
