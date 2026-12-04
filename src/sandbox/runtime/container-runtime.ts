/**
 * Container sandbox runtime (Step 8.4): one hardened Docker container per
 * task session, backed by the interactive path's `DockerSandbox`
 * (cap-drop ALL, no-new-privileges, read-only rootfs, pid limit, worktree
 * + scratch mounts, in-container process-group kill on timeout/abort).
 *
 * Network: the daemon's `allow_network_in_bash` knob is authoritative —
 * `false` forces `--network=none` regardless of the [docker] config's
 * network setting. Availability is probed with a TTL cache; an unavailable
 * docker daemon fails closed through `SandboxSession` (no host downgrade).
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { quote } from 'shell-quote';
import type { OmnexxConfig } from '../../config/schema.js';
import { DockerSandbox, dockerAvailable } from '../../security/sandbox-docker.js';
import type { ISandboxRuntime, SandboxRunOptions, SandboxRunResult } from './types.js';

const execFileAsync = promisify(execFile);

/** Availability probe cache TTL (ms). */
const PROBE_TTL_MS = 30_000;

export interface ContainerRuntimeOptions {
  /** Task worktree, mounted read-write at the same path inside the container. */
  readonly worktree: string;
  /** Task scratch dir, mounted read-write (command TMPDIR space). */
  readonly tmpDir: string;
  /** Main repo .git dir, mounted read-only so read-only git works. Resolved when omitted. */
  readonly gitDir?: string;
  /** [docker] config (image, cpus, memory, pids_limit, tmp_size, network). */
  readonly docker: OmnexxConfig['docker'];
  /**
   * Daemon network knob: false forces `--network=none`; true keeps the
   * [docker] network setting. Fixed at construction (the container's
   * network is set at start).
   */
  readonly allowNetwork: boolean;
  /** Container name; defaults to a per-process unique name. */
  readonly name?: string;
  /** Environment for the host-side docker client. Defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Availability probe override (tests). Defaults to dockerAvailable. */
  readonly probe?: () => Promise<boolean>;
  /** Sandbox factory override (tests). */
  readonly sandboxFactory?: (spec: ConstructorParameters<typeof DockerSandbox>[0]) => DockerSandbox;
}

let containerCounter = 0;

/** The git common dir for a worktree (main repo .git), or undefined outside a repo. */
export async function resolveGitCommonDir(worktree: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export class ContainerRuntime implements ISandboxRuntime {
  readonly kind = 'container' as const;
  private readonly options: ContainerRuntimeOptions;
  private sandbox: DockerSandbox | undefined;
  private startPromise: Promise<DockerSandbox> | undefined;
  private probeCache: { at: number; available: boolean } | undefined;
  private probeInFlight: Promise<boolean> | undefined;

  constructor(options: ContainerRuntimeOptions) {
    this.options = options;
  }

  async isAvailable(): Promise<boolean> {
    const now = Date.now();
    if (this.probeCache && now - this.probeCache.at < PROBE_TTL_MS) {
      return this.probeCache.available;
    }
    this.probeInFlight ??= (
      this.options.probe ?? (() => dockerAvailable(this.options.env ?? process.env))
    )()
      .catch(() => false)
      .then((available) => {
        this.probeCache = { at: Date.now(), available };
        return available;
      })
      .finally(() => {
        this.probeInFlight = undefined;
      });
    return this.probeInFlight;
  }

  private async ensureStarted(): Promise<DockerSandbox> {
    if (this.sandbox) return this.sandbox;
    this.startPromise ??= (async () => {
      const gitDir = this.options.gitDir ?? (await resolveGitCommonDir(this.options.worktree));
      const docker: OmnexxConfig['docker'] = {
        ...this.options.docker,
        // The daemon knob wins over the interactive docker network setting.
        network: this.options.allowNetwork ? this.options.docker.network : 'none',
      };
      const spec: ConstructorParameters<typeof DockerSandbox>[0] = {
        name: this.options.name ?? `omnexx-daemon-${process.pid}-${++containerCounter}`,
        worktree: this.options.worktree,
        tmpDir: this.options.tmpDir,
        gitDir,
        docker,
        uid: process.getuid?.() ?? 1000,
        gid: process.getgid?.() ?? 1000,
      };
      const sandbox = this.options.sandboxFactory
        ? this.options.sandboxFactory(spec)
        : new DockerSandbox(spec, this.options.env ?? process.env);
      await sandbox.start();
      this.sandbox = sandbox;
      return sandbox;
    })();
    try {
      return await this.startPromise;
    } catch (err) {
      this.startPromise = undefined;
      throw err;
    }
  }

  async run(options: SandboxRunOptions): Promise<SandboxRunResult> {
    const sandbox = await this.ensureStarted();
    // DockerSandbox.exec takes a shell command string; quote argv form.
    const command =
      options.args && options.args.length > 0
        ? quote([options.command, ...options.args])
        : options.command;
    const result = await sandbox.exec(command, {
      cwd: options.cwd ?? this.options.worktree,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
      ...(options.onExit !== undefined ? { onExit: options.onExit } : {}),
    });
    return {
      exitCode: result.exitCode,
      stdout: result.output,
      stderr: '',
      timedOut: result.timedOut,
      ...(result.aborted ? { aborted: true } : {}),
      durationMs: result.durationMs,
      // Forward the pgid when the sandbox reports one: child tracking also
      // flows through the onSpawn / onExit callbacks above (the host
      // `docker exec` pid), which is what the watchdog consumes.
      ...(result.pgid !== undefined ? { pgid: result.pgid } : {}),
    };
  }

  async cleanup(): Promise<void> {
    const sandbox = this.sandbox;
    this.sandbox = undefined;
    this.startPromise = undefined;
    if (sandbox) await sandbox.stop().catch(() => undefined);
  }
}
