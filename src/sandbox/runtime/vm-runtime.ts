/**
 * Apple Silicon / Lima & Colima MicroVM Runtime (Step 8.4).
 * Provides hypervisor-isolated sandbox execution on macOS with fallback to container/worktree.
 *
 * Hardening: the probe is cached (TTL) and time-bounded, the configured
 * driver is honored by the default probe (a lima setup is not probed via
 * colima), and `run` forwards timeout/cwd/env/stdin/signal to the exec —
 * a hung `colima ssh` can no longer hang the caller forever. The client
 * process is spawned detached so its process group can be killed on
 * timeout/abort and reported to the daemon watchdog via onSpawn.
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { ISandboxRuntime, SandboxRunOptions, SandboxRunResult } from './types.js';

const execFileAsync = promisify(execFile);

/** Probe results are cached this long; VM availability changes rarely. */
const PROBE_TTL_MS = 30_000;
/** A probe that takes longer than this is treated as unavailable. */
const PROBE_TIMEOUT_MS = 5_000;
/** Default exec timeout when the caller sets none. */
const DEFAULT_RUN_TIMEOUT_MS = 60_000;
/** Grace between SIGTERM and SIGKILL of the client process group. */
const KILL_GRACE_MS = 3_000;

export class VmUnavailableError extends Error {
  constructor(message = 'MicroVM runtime is unavailable') {
    super(message);
    this.name = 'VmUnavailableError';
  }
}

/** Per-exec knobs forwarded to the VM client process. */
export interface VmRunBinaryOptions {
  readonly timeoutMs?: number;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
  readonly onSpawn?: (info: { pid: number; pgid: number }) => void;
  readonly onExit?: (info: { pid: number; pgid: number }) => void;
}

export type RunBinary = (
  argv: readonly string[],
  opts?: VmRunBinaryOptions,
) => Promise<SandboxRunResult>;

export interface VmProbeResult {
  readonly available: boolean;
  readonly driver?: 'colima' | 'lima';
  readonly instance: string;
  readonly reason?: string;
}

export type VmProbe = () => Promise<VmProbeResult>;

export function formatColimaExec(command: string, args: readonly string[] = []): string[] {
  return ['colima', 'ssh', '--', command, ...args];
}

export function formatLimactlExec(
  instance: string,
  command: string,
  args: readonly string[] = [],
): string[] {
  return ['limactl', 'shell', instance, '--', command, ...args];
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone (or never a group leader): nothing to kill.
  }
}

/**
 * Default exec: spawn the VM client detached (its own process group, so a
 * timeout/abort can kill the whole tree and the watchdog can track it),
 * enforce the timeout, deliver stdin, and report spawn/exit.
 */
export async function defaultRunBinary(
  argv: readonly string[],
  opts: VmRunBinaryOptions = {},
): Promise<SandboxRunResult> {
  const binary = argv[0];
  if (!binary) {
    throw new Error('Empty argv passed to runBinary');
  }
  const args = argv.slice(1);
  const start = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  return new Promise<SandboxRunResult>((resolve) => {
    const child = spawn(binary, args, {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
    });
    const pid = child.pid;
    if (pid !== undefined) opts.onSpawn?.({ pid, pgid: pid });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const stop = (): void => {
      if (pid === undefined) return;
      graceTimer = setTimeout(() => {
        killGroup(pid, 'SIGKILL');
      }, KILL_GRACE_MS);
      graceTimer.unref();
      killGroup(pid, 'SIGTERM');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref();
    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (buf: Buffer) => {
      stdout += buf.toString('utf8');
    });
    child.stderr.on('data', (buf: Buffer) => {
      stderr += buf.toString('utf8');
    });
    // Permanent no-op error listeners: EPIPE on stdin must never crash us.
    child.stdin.on('error', () => {
      /* swallow EPIPE */
    });
    child.stdout.on('error', () => {
      /* swallow EPIPE */
    });
    child.stderr.on('error', () => {
      /* swallow EPIPE */
    });
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();

    const settle = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (pid !== undefined) {
        killGroup(pid, 'SIGKILL');
        opts.onExit?.({ pid, pgid: pid });
      }
      resolve({
        exitCode: timedOut || aborted ? 124 : exitCode,
        stdout,
        stderr,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        durationMs: Date.now() - start,
        ...(pid !== undefined ? { pgid: pid } : {}),
      });
    };
    child.on('error', (err) => {
      stderr += String(err);
      settle(1);
    });
    child.on('exit', (code) => {
      settle(code ?? 1);
    });
  });
}

/** Default probe for the configured driver (a lima setup is probed via limactl). */
function makeDefaultProbe(driver: 'colima' | 'lima', instance: string): VmProbe {
  return async (): Promise<VmProbeResult> => {
    try {
      if (driver === 'lima') {
        const { stdout } = await execFileAsync('limactl', ['list', instance], {
          encoding: 'utf8',
          timeout: PROBE_TIMEOUT_MS,
        });
        return stdout.includes('Running')
          ? { available: true, driver: 'lima', instance }
          : { available: false, instance, reason: `lima instance ${instance} is not running` };
      }
      const { stdout } = await execFileAsync('colima', ['status'], {
        encoding: 'utf8',
        timeout: PROBE_TIMEOUT_MS,
      });
      if (stdout.includes('colima is running')) {
        return { available: true, driver: 'colima', instance: 'default' };
      }
      return { available: false, instance: 'default', reason: 'colima is not running' };
    } catch {
      return {
        available: false,
        instance,
        reason: `${driver} binary not found or probe failed`,
      };
    }
  };
}

export interface VmRuntimeOptions {
  readonly runBinary?: RunBinary;
  readonly probe?: VmProbe;
  readonly fallback?: ISandboxRuntime;
  readonly driver?: 'colima' | 'lima';
  readonly instance?: string;
  /** Probe cache TTL (ms). Default 30_000. */
  readonly probeTtlMs?: number;
}

export class VmRuntime implements ISandboxRuntime {
  readonly kind = 'vm' as const;
  private readonly runBinary: RunBinary;
  private readonly probe: VmProbe;
  private readonly fallback: ISandboxRuntime | undefined;
  private readonly driver: 'colima' | 'lima';
  private readonly instance: string;
  private readonly driverExplicit: boolean;
  private readonly instanceExplicit: boolean;
  private readonly probeTtlMs: number;
  private probeCache: { at: number; result: VmProbeResult } | undefined;
  private probeInFlight: Promise<VmProbeResult> | undefined;

  constructor(options: VmRuntimeOptions = {}) {
    this.runBinary = options.runBinary ?? defaultRunBinary;
    this.driver = options.driver ?? 'colima';
    this.instance = options.instance ?? 'default';
    this.driverExplicit = options.driver !== undefined;
    this.instanceExplicit = options.instance !== undefined;
    this.probe = options.probe ?? makeDefaultProbe(this.driver, this.instance);
    this.fallback = options.fallback;
    this.probeTtlMs = options.probeTtlMs ?? PROBE_TTL_MS;
  }

  /** Probe with TTL caching + in-flight dedupe: availability is checked per execute. */
  private async probeCached(): Promise<VmProbeResult> {
    const now = Date.now();
    if (this.probeCache && now - this.probeCache.at < this.probeTtlMs) {
      return this.probeCache.result;
    }
    this.probeInFlight ??= this.probe()
      .then((result) => {
        this.probeCache = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        this.probeInFlight = undefined;
      });
    return this.probeInFlight;
  }

  async isAvailable(): Promise<boolean> {
    const result = await this.probeCached();
    return result.available;
  }

  async run(options: SandboxRunOptions): Promise<SandboxRunResult> {
    const probeResult = await this.probeCached();
    if (!probeResult.available) {
      if (this.fallback) {
        return this.fallback.run(options);
      }
      throw new VmUnavailableError(probeResult.reason ?? 'MicroVM runtime is unavailable');
    }

    // An explicitly configured driver/instance wins over probe detection:
    // the operator's choice is authoritative.
    const effectiveDriver = this.driverExplicit ? this.driver : (probeResult.driver ?? this.driver);
    const effectiveInstance = this.instanceExplicit
      ? this.instance
      : probeResult.instance || this.instance;
    const argv =
      effectiveDriver === 'colima'
        ? formatColimaExec(options.command, options.args ?? [])
        : formatLimactlExec(effectiveInstance, options.command, options.args ?? []);

    // Forward the run knobs: timeout/cwd/env/stdin/signal and live child
    // tracking all reach the client exec (they were silently dropped).
    // Network denial is not enforceable per-exec on colima/lima (the VM's
    // network is operator-configured); allowNetwork is documented, not faked.
    return this.runBinary(argv, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
      ...(options.onExit !== undefined ? { onExit: options.onExit } : {}),
    });
  }

  async cleanup(): Promise<void> {
    if (this.fallback) {
      await this.fallback.cleanup();
    }
  }
}
