import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { registerChild, unregisterChild } from './process-registry.js';

export type SessionName = 'main' | 'test' | 'repl' | (string & {});

export interface ExecOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Full untrimmed output is written here (after redaction by the caller's `redact`). */
  logPath?: string;
  redact?: (s: string) => string;
  signal?: AbortSignal;
  /** Grace period between SIGTERM and SIGKILL of the process group. */
  killGraceMs?: number;
  stdin?: string;
  /** Extra cleanup when the command is timed out or aborted (e.g. kill it inside a container). */
  onKill?: () => Promise<void>;
  /** Named persistent shell session ('main' | 'test' | 'repl'). Omit or set oneShot for disposable run. */
  session?: SessionName;
  /** Force-reset the named session before running the command. */
  resetSession?: boolean;
  /** Force a disposable one-shot subshell instead of a persistent session. */
  oneShot?: boolean;
  /**
   * Called synchronously at spawn with the child's pid and process-group id
   * (every exec path spawns detached, so pgid === pid). The daemon's
   * watchdog registers the pgid here so a hung command can be group-killed
   * mid-flight; registration after the command returns could never do that.
   */
  onSpawn?: (info: { pid: number; pgid: number }) => void;
  /**
   * Called when the command has finished (before the result resolves), with
   * the same pid/pgid `onSpawn` reported. Consumers must drop the pgid here:
   * a dead child's pgid is recyclable and must never be signaled later.
   */
  onExit?: (info: { pid: number; pgid: number }) => void;
}

export interface ExecResult {
  output: string;
  exitCode: number;
  timedOut: boolean;
  aborted?: boolean;
  durationMs: number;
  cwd?: string;
  session?: string;
  /** Process-group id the command ran in (record only; live tracking is via onSpawn/onExit). */
  pgid?: number;
}

/** Runs one shell command and waits for it: on the host, or inside the run's sandbox. */
export type Executor = (command: string, opts: ExecOptions) => Promise<ExecResult>;

/** Kill an entire process group. Ignores "no such process". */
export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') throw err;
  }
}

export interface ArgvResult {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Process-group id the program ran in (detached spawn, so pgid === pid). */
  pgid?: number;
}

/**
 * Run a program (no shell) in its own process group with a wall-clock limit; on timeout the
 * whole tree gets SIGTERM, then SIGKILL after a grace period. Used for worker backends.
 */
export async function runArgv(
  argv: readonly string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    killGraceMs?: number;
    stdin?: string;
    redact: (s: string) => string;
    stdoutPath: string;
    stderrPath: string;
    /** Live child tracking, mirroring ExecOptions: spawn/exit with the group id. */
    onSpawn?: (info: { pid: number; pgid: number }) => void;
    onExit?: (info: { pid: number; pgid: number }) => void;
  },
): Promise<ArgvResult> {
  const [file, ...args] = argv;
  const started = Date.now();
  const child = execa(file ?? 'false', args, {
    cwd: opts.cwd,
    env: opts.env,
    extendEnv: false,
    detached: true,
    reject: false,
    stripFinalNewline: false,
    maxBuffer: 64 * 1024 * 1024,
    ...(opts.stdin !== undefined ? { input: opts.stdin } : { stdin: 'ignore' }),
  });
  // Detached spawn: the child leads its own process group, so pgid === pid.
  if (child.pid !== undefined) opts.onSpawn?.({ pid: child.pid, pgid: child.pid });
  let timedOut = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid === undefined) return;
    const pid = child.pid;
    graceTimer = setTimeout(() => {
      killGroup(pid, 'SIGKILL');
    }, opts.killGraceMs ?? 5_000);
    graceTimer.unref();
    killGroup(pid, 'SIGTERM');
  }, opts.timeoutMs);
  const r = await child;
  clearTimeout(timer);
  if (graceTimer) clearTimeout(graceTimer);
  if (child.pid !== undefined) {
    killGroup(child.pid, 'SIGKILL');
    opts.onExit?.({ pid: child.pid, pgid: child.pid });
  }
  const stdout = opts.redact(typeof r.stdout === 'string' ? r.stdout : '');
  const stderr = opts.redact(typeof r.stderr === 'string' ? r.stderr : '');
  await writeFile(opts.stdoutPath, stdout, { mode: 0o600 });
  await writeFile(opts.stderrPath, stderr, { mode: 0o600 });
  return {
    exitCode: r.exitCode ?? 124,
    timedOut,
    stdout,
    stderr,
    durationMs: Date.now() - started,
    ...(child.pid !== undefined ? { pgid: child.pid } : {}),
  };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const STATE_DIR = join(tmpdir(), 'omnexx-sessions');

/** Fast pre-flight syntax check using `bash -n` so unmatched quotes never wedge a persistent session in PS2. */
function checkBashSyntax(command: string, stdin?: string): Promise<string | null> {
  if (stdin !== undefined) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = execFile('/bin/bash', ['-n'], { timeout: 250 }, (err, _stdout, stderr) => {
      if (err && stderr.trim()) {
        resolve(stderr.trim());
      } else {
        resolve(null);
      }
    });
    child.on('error', () => {
      resolve(null);
    });
    child.stdin?.end(command);
  });
}

/** Grace for TERM'd descendants to exit before survivors get SIGKILL. */
const REAP_TERM_GRACE_MS = 150;
/** Bounded wait for SIGKILL'd descendants to actually die. */
const REAP_KILL_WAIT_MS = 1_000;
/**
 * After an interrupt, if the shell still has not settled (wedged shell, or a
 * descendant escaped enumeration), kill the whole session process group.
 */
const REAP_ESCALATION_MS = 3_000;

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

/** Signal one pid, tolerating "already gone" and "not ours to signal". */
function signalPid(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    // ESRCH (gone) or EPERM (not ours): nothing more to do for this pid.
  }
}

/** Whether `pid` is a live, non-zombie process. Zombies answer kill(pid, 0) but hold nothing. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 3 (state) follows the parenthesised comm, which may contain spaces.
    const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
    if (state === 'Z') return false;
  } catch {
    // No /proc (macOS) or the process vanished mid-check.
  }
  return true;
}

/**
 * Every descendant of `rootPid` (children, grandchildren, …), enumerated from
 * one `ps` snapshot. `pkill -P` reaches only direct children, which is how
 * TERM-ignoring grandchildren used to leak. Resolves [] when `ps` fails; the
 * process-group escalation is the backstop then.
 */
function listDescendants(rootPid: number): Promise<number[]> {
  return new Promise((resolve) => {
    // Absolute path: PATH-relative lookup would let a writable PATH entry
    // shadow ps (Sonar S4036). /bin/ps exists on Linux and macOS; on
    // failure the process-group escalation remains the backstop.
    execFile('/bin/ps', ['-eo', 'pid=,ppid='], { timeout: 2_000 }, (err, stdout) => {
      if (err) {
        resolve([]);
        return;
      }
      const childrenByParent = new Map<number, number[]>();
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const ppid = Number(match[2]);
        const siblings = childrenByParent.get(ppid);
        if (siblings) siblings.push(pid);
        else childrenByParent.set(ppid, [pid]);
      }
      const out: number[] = [];
      const seen = new Set<number>([rootPid]);
      const queue = [rootPid];
      while (queue.length > 0) {
        const current = queue.pop() as number;
        for (const kid of childrenByParent.get(current) ?? []) {
          if (seen.has(kid)) continue;
          seen.add(kid);
          out.push(kid);
          queue.push(kid);
        }
      }
      resolve(out);
    });
  });
}

/** Poll until every pid is dead or the bound lapses (zombies count as dead). */
async function waitAllDead(pids: readonly number[], boundMs: number): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return;
    await sleepMs(25);
  }
}

/**
 * Reap the full descendant tree of the session shell after a timeout/abort:
 * snapshot the tree, SIGTERM it, then SIGKILL every survivor (including
 * anything the dying tree spawned during the grace). The snapshot is taken
 * BEFORE signaling, while ppid chains are still intact — after a parent
 * dies its children reparent and become unfindable by enumeration.
 *
 * Callers must await this to completion before resolving the command: the
 * session queue cannot start the next command until then, so the fresh
 * enumeration during the grace still belongs to the interrupted command and
 * can never hit a later one. Cancelling this reap at settle time is exactly
 * what used to leak TERM-ignoring grandchildren.
 */
async function reapDescendants(shellPid: number): Promise<void> {
  const targets = new Set(await listDescendants(shellPid));
  for (const pid of targets) signalPid(pid, 'SIGTERM');
  await sleepMs(REAP_TERM_GRACE_MS);
  for (const pid of await listDescendants(shellPid)) targets.add(pid);
  const survivors = [...targets].filter((pid) => isAlive(pid));
  for (const pid of survivors) signalPid(pid, 'SIGKILL');
  await waitAllDead(survivors, REAP_KILL_WAIT_MS);
  // Final sweep: anything spawned by a survivor in its last moments.
  const stragglers = (await listDescendants(shellPid)).filter((pid) => isAlive(pid));
  for (const pid of stragglers) signalPid(pid, 'SIGKILL');
  await waitAllDead(stragglers, REAP_KILL_WAIT_MS);
}

/** Retained head of one command's output; the tail window below holds the rest. */
const OUTPUT_HEAD_CHARS = 1_000_000;
/** Rolling tail retained after the head fills: head + tail = the 8 MB budget. */
const OUTPUT_TAIL_CHARS = 7_000_000;
/**
 * Sliding window scanned for the completion sentinel. The sentinel line is
 * `\n__OMNEXX_DONE_<32 hex>:<code>:<pwd>\n` — bounded well under this — so
 * scanning only the window keeps per-chunk work O(chunk) instead of
 * re-scanning an ever-growing buffer (the old O(n²) sentinel search).
 */
const SENTINEL_SCAN_CHARS = 16_384;

/**
 * Bounded accumulator for one command's output: keeps the first
 * {@link OUTPUT_HEAD_CHARS} and the last {@link OUTPUT_TAIL_CHARS}
 * characters, dropping (and counting) the middle, so a spewing command
 * (`yes`) cannot grow memory without bound. Sentinel detection runs over a
 * small sliding tail window, never the whole buffer.
 */
class OutputWindow {
  private head = '';
  private tail = '';
  private scan = '';
  private totalChars = 0;

  push(chunk: string): void {
    this.totalChars += chunk.length;
    this.scan = (this.scan + chunk).slice(-SENTINEL_SCAN_CHARS);
    if (this.head.length < OUTPUT_HEAD_CHARS) {
      const room = OUTPUT_HEAD_CHARS - this.head.length;
      this.head += chunk.slice(0, room);
      const rest = chunk.slice(room);
      if (rest !== '') this.tail = (this.tail + rest).slice(-OUTPUT_TAIL_CHARS);
    } else {
      this.tail = (this.tail + chunk).slice(-OUTPUT_TAIL_CHARS);
    }
  }

  /**
   * Find the completion sentinel in the sliding scan window. On a match,
   * returns the exit code, the shell's new cwd, and the output before the
   * sentinel (head + truncation marker + tail, reconstructed by absolute
   * character offset).
   */
  findSentinel(
    sentinelRegex: RegExp,
  ): { exitCode: number; pwd: string | undefined; output: string } | null {
    const match = sentinelRegex.exec(this.scan);
    if (!match) return null;
    const sentinelAbs = this.totalChars - this.scan.length + match.index;
    return {
      exitCode: Number(match[1] ?? 1),
      pwd: match[2]?.trim(),
      output: this.reconstruct(sentinelAbs),
    };
  }

  /** The full retained output (head + marker + tail). */
  fullOutput(): string {
    return this.reconstruct(this.totalChars);
  }

  /** Retained output up to absolute character offset `endAbs`. */
  private reconstruct(endAbs: number): string {
    const headLen = this.head.length;
    if (endAbs <= headLen) return this.head.slice(0, endAbs);
    const tailStart = this.totalChars - this.tail.length;
    const dropped = tailStart - headLen;
    const tailPart = this.tail.slice(0, Math.max(0, endAbs - tailStart));
    if (dropped <= 0) return this.head + tailPart;
    return `${this.head}\n[omnexx: ${dropped} characters of output truncated]\n${tailPart}`;
  }
}

/**
 * A single persistent, stateful bash process (SWE-ReX style) that preserves `cwd`,
 * virtualenvs (`source .venv/bin/activate`), shell functions, and exported env vars across turns.
 */
export class ShellSession {
  readonly name: string;
  readonly rootCwd: string;
  private baseEnv: Record<string, string>;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private lastCwd: string;
  private readonly cwdStatePath: string;
  private readonly envStatePath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(name: string, rootCwd: string, baseEnv: Record<string, string>) {
    this.name = name;
    this.rootCwd = rootCwd;
    this.lastCwd = rootCwd;
    this.baseEnv = { ...baseEnv };
    mkdirSync(STATE_DIR, { recursive: true });
    const cwdHash = createHash('sha256').update(rootCwd).digest('hex').slice(0, 16);
    const safeId = `${cwdHash}-${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    this.cwdStatePath = join(STATE_DIR, `${safeId}.cwd`);
    this.envStatePath = join(STATE_DIR, `${safeId}.env`);
  }

  get cwd(): string {
    return this.lastCwd;
  }

  /** Serialize command execution within the same named session so sentinel markers never interleave. */
  exec(command: string, opts: ExecOptions): Promise<ExecResult> {
    const next = this.queue.then(
      () => this.runSerialized(command, opts),
      () => this.runSerialized(command, opts),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Hard-reset the persistent process and wipe saved state back to `rootCwd`. */
  reset(newEnv?: Record<string, string>): void {
    this.killProcessGroup();
    this.lastCwd = this.rootCwd;
    if (newEnv) this.baseEnv = { ...newEnv };
    try {
      rmSync(this.cwdStatePath, { force: true });
      rmSync(this.envStatePath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }

  dispose(): void {
    this.reset();
  }

  private killProcessGroup(): void {
    const p = this.proc;
    this.proc = null;
    if (!p?.pid) return;
    unregisterChild(p.pid);
    try {
      process.kill(-p.pid, 'SIGKILL');
    } catch {
      try {
        p.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  }

  private ensureProcess(envOverride?: Record<string, string>): ChildProcessWithoutNullStreams {
    if (this.proc?.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    const mergedEnv: Record<string, string> = {
      ...process.env,
      ...this.baseEnv,
      ...(envOverride ?? {}),
      PS1: '',
      PS2: '',
      PROMPT_COMMAND: '',
      TERM: 'dumb',
    };
    const shellBin = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    const args = shellBin.endsWith('bash') ? ['--norc', '--noprofile'] : [];
    const spawnCwd = existsSync(this.lastCwd) ? this.lastCwd : this.rootCwd;

    const proc = spawn(shellBin, args, {
      cwd: spawnCwd,
      env: mergedEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Permanent no-op error listeners: a write racing the shell's death
    // raises EPIPE asynchronously, and an 'error' event with no listener
    // crashes the host process. The per-command handlers still fire.
    proc.stdin.on('error', () => undefined);
    proc.stdout.on('error', () => undefined);
    proc.stderr.on('error', () => undefined);

    // Redirect session-level stderr to stdout so all subsequent output shares a single FIFO buffer.
    const bootstrapLines: string[] = ['exec 2>&1'];
    if (existsSync(this.envStatePath)) {
      bootstrapLines.push(`. "${this.envStatePath}" >/dev/null 2>&1 || true`);
    }
    if (existsSync(this.cwdStatePath)) {
      try {
        const savedCwd = readFileSync(this.cwdStatePath, 'utf8').trim();
        if (savedCwd && existsSync(savedCwd)) {
          this.lastCwd = savedCwd;
          const escaped = savedCwd.replace(/'/g, "'\\''");
          bootstrapLines.push(`cd '${escaped}' >/dev/null 2>&1 || true`);
        }
      } catch {
        // fallback to spawnCwd
      }
    }
    try {
      proc.stdin.write(`${bootstrapLines.join('\n')}\n`);
    } catch {
      // The shell died at spawn; the exit handler below resets the session.
    }
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      if (proc.pid !== undefined) unregisterChild(proc.pid);
    });
    proc.on('error', () => {
      if (this.proc === proc) this.proc = null;
    });

    this.proc = proc;
    // A persistent shell outlives every turn: register it so run end (or a reaper after a
    // crash) kills the whole group, including servers backgrounded inside it.
    if (proc.pid !== undefined)
      registerChild({
        pid: proc.pid,
        pgid: proc.pid,
        kind: 'shell',
        command: `bash (${this.name} session)`,
        startedAt: Date.now(),
      });
    return proc;
  }

  private async runSerialized(command: string, opts: ExecOptions): Promise<ExecResult> {
    const startMs = performance.now();
    if (opts.resetSession) {
      this.reset(opts.env);
    }

    // Guard against unmatched quotes / syntax errors that would leave the persistent shell in PS2.
    const syntaxErr = await checkBashSyntax(command, opts.stdin);
    if (syntaxErr) {
      const output = opts.redact ? opts.redact(syntaxErr) : syntaxErr;
      if (opts.logPath) {
        await writeLogSafe(opts.logPath, output);
      }
      return {
        output,
        exitCode: 2,
        timedOut: false,
        durationMs: performance.now() - startMs,
        cwd: this.lastCwd,
        session: this.name,
      };
    }

    const proc = this.ensureProcess(opts.env);
    // Live child tracking: the command runs in the session shell's process
    // group (the shell is detached, so pgid === shell pid; killing the group
    // kills shell + command, and the session respawns the shell next turn).
    // Reported per command — spawn at start, exit at finalize — so a
    // watchdog registration never outlives the command it tracks.
    const shellPid = proc.pid;
    if (shellPid !== undefined) opts.onSpawn?.({ pid: shellPid, pgid: shellPid });
    const nonce = randomUUID().replace(/-/g, '');
    const sentinelPrefix = `__OMNEXX_DONE_${nonce}__`;
    const eofToken = `__OMNEXX_EOF_${nonce}__`;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    // Frame the command with an internal heredoc if `opts.stdin` was extracted by `splitHeredoc`.
    const framedCommand =
      opts.stdin !== undefined
        ? `{\n${command}\n} <<'${eofToken}' 2>&1\n${opts.stdin.endsWith('\n') ? opts.stdin : `${opts.stdin}\n`}${eofToken}`
        : `{\n${command}\n} 2>&1`;

    const payload = [
      framedCommand,
      '__omnexx_ec=$?',
      `pwd -P > "${this.cwdStatePath}" 2>/dev/null || true`,
      `export -p > "${this.envStatePath}" 2>/dev/null || true`,
      `printf '\\n${sentinelPrefix}:%d:%s\\n' "$__omnexx_ec" "$PWD"`,
      '',
    ].join('\n');

    return new Promise<ExecResult>((resolve) => {
      const output = new OutputWindow();
      let timedOut = false;
      let settled = false;
      let reapPromise: Promise<void> | null = null;
      let escalationTimer: ReturnType<typeof setTimeout> | undefined;

      const sentinelRegex = new RegExp(`(?:^|\\n)${sentinelPrefix}:(\\d+):([^\\r\\n]*)\\r?\\n?`);

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        if (escalationTimer) clearTimeout(escalationTimer);
        proc.stdout.off('data', onData);
        proc.stderr.off('data', onData);
        proc.off('exit', onExit);
        proc.stdin.off('error', onStdinError);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      };

      const finalize = async (exitCode: number, finalOutput: string, newCwd?: string) => {
        if (settled) return;
        settled = true;
        // A reap triggered by timeout/abort runs to completion BEFORE this
        // command resolves. Settling first and cancelling the reap timers
        // is what leaked TERM-ignoring grandchildren; awaiting it here is
        // safe because the session queue cannot start the next command
        // until this promise resolves, so the reap can never signal it.
        if (reapPromise) await reapPromise;
        cleanup();
        if (newCwd?.startsWith('/')) {
          this.lastCwd = newCwd;
          try {
            writeFileSync(this.cwdStatePath, `${newCwd}\n`, 'utf8');
          } catch {
            // ignore
          }
        }
        const cleaned = opts.redact ? opts.redact(finalOutput) : finalOutput;
        if (opts.logPath) {
          await writeLogSafe(opts.logPath, cleaned);
        }
        if (shellPid !== undefined) opts.onExit?.({ pid: shellPid, pgid: shellPid });
        resolve({
          output: cleaned,
          exitCode,
          timedOut,
          ...(aborted ? { aborted: true } : {}),
          durationMs: performance.now() - startMs,
          cwd: this.lastCwd,
          session: this.name,
          ...(shellPid !== undefined ? { pgid: shellPid } : {}),
        });
      };

      const onData = (chunk: Buffer) => {
        output.push(chunk.toString('utf8'));
        const found = output.findSentinel(sentinelRegex);
        if (found) {
          void finalize(found.exitCode, found.output, found.pwd);
        }
      };

      const onExit = (code: number | null) => {
        this.proc = null;
        const found = output.findSentinel(sentinelRegex);
        void finalize(
          code ?? (timedOut ? 124 : 1),
          found?.output ?? output.fullOutput(),
          found?.pwd,
        );
      };

      let aborted = false;
      let interrupted = false;
      const interruptCommand = (kind: 'timeout' | 'abort') => {
        if (kind === 'abort') aborted = true;
        else timedOut = true;
        if (interrupted) return; // timeout and abort funnel here; reap once
        interrupted = true;
        if (!proc.pid) {
          void finalize(124, output.fullOutput());
          return;
        }
        // Reap the command's whole descendant tree (TERM, then KILL the
        // survivors) while leaving the session shell itself alive to emit
        // its sentinel. finalize() awaits this reap, so a quick sentinel
        // can no longer cancel the KILL stage and leak grandchildren.
        reapPromise = reapDescendants(proc.pid);
        // Backstop: if the shell itself is wedged and never settles (a
        // descendant escaped enumeration, e.g. by setsid), kill the whole
        // session process group and respawn the shell next turn.
        escalationTimer = setTimeout(() => {
          if (!settled) {
            this.killProcessGroup();
            void finalize(124, output.fullOutput());
          }
        }, REAP_ESCALATION_MS);
        escalationTimer.unref();
      };

      const onAbort = () => {
        interruptCommand('abort');
      };

      const onStdinError = () => {
        void finalize(1, output.fullOutput());
      };

      const timeoutTimer = setTimeout(() => {
        interruptCommand('timeout');
      }, timeoutMs);
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.once('exit', onExit);
      proc.stdin.once('error', onStdinError);
      if (opts.signal) {
        if (opts.signal.aborted) {
          // Pre-aborted: never write the payload — the command must not run
          // at all (writing first and reaping second races the shell).
          aborted = true;
          void finalize(124, output.fullOutput());
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        proc.stdin.write(payload);
      } catch {
        void finalize(1, output.fullOutput());
      }
    });
  }
}

/** Per-workspace pool of named persistent sessions ('main', 'test', 'repl'). */
export class SessionPool {
  private readonly sessions = new Map<string, ShellSession>();

  private key(rootCwd: string, sessionName: string): string {
    return `${rootCwd}::${sessionName}`;
  }

  getOrCreate(
    rootCwd: string,
    sessionName: SessionName,
    baseEnv: Record<string, string>,
  ): ShellSession {
    const k = this.key(rootCwd, sessionName);
    let session = this.sessions.get(k);
    if (!session) {
      session = new ShellSession(sessionName, rootCwd, baseEnv);
      this.sessions.set(k, session);
    }
    return session;
  }

  reset(rootCwd: string, sessionName?: SessionName): void {
    if (sessionName) {
      const s = this.sessions.get(this.key(rootCwd, sessionName));
      s?.reset();
      return;
    }
    for (const [k, s] of this.sessions.entries()) {
      if (k.startsWith(`${rootCwd}::`)) s.reset();
    }
  }

  disposeAll(): void {
    for (const s of this.sessions.values()) s.dispose();
    this.sessions.clear();
  }
}

export const defaultSessionPool = new SessionPool();

async function writeLogSafe(logPath: string, content: string): Promise<void> {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    await writeFile(logPath, content, 'utf8');
  } catch {
    // non-fatal log write failure
  }
}

/** Disposable one-shot execution for isolated commands or when `opts.oneShot` is set. */
export async function runDisposableShell(command: string, opts: ExecOptions): Promise<ExecResult> {
  const started = Date.now();
  // A signal aborted before the command starts must not run it at all:
  // spawning first and SIGTERMing second races the shell, which can execute
  // the command before the signal lands.
  if (opts.signal?.aborted) {
    return {
      exitCode: 124,
      timedOut: false,
      aborted: true,
      output: '',
      durationMs: Date.now() - started,
      cwd: opts.cwd,
    };
  }
  const child = execa(command, {
    shell: '/bin/sh',
    cwd: opts.cwd,
    env: opts.env ?? {},
    extendEnv: false,
    detached: true,
    all: true,
    reject: false,
    stripFinalNewline: false,
    maxBuffer: 64 * 1024 * 1024,
    ...(opts.stdin !== undefined ? { input: opts.stdin } : { stdin: 'ignore' }),
  });
  // Detached spawn: the child leads its own process group, so pgid === pid.
  if (child.pid !== undefined) opts.onSpawn?.({ pid: child.pid, pgid: child.pid });
  let timedOut = false;
  let aborted = false;
  const grace = opts.killGraceMs ?? 5_000;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (child.pid === undefined) return;
    const pid = child.pid;
    void opts.onKill?.().catch(() => undefined);
    graceTimer = setTimeout(() => {
      killGroup(pid, 'SIGKILL');
    }, grace);
    graceTimer.unref();
    killGroup(pid, 'SIGTERM');
  };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  const onAbort = (): void => {
    aborted = true;
    stop();
  };
  // A signal that is already aborted never fires 'abort': without this check the command would
  // run to completion even though the run it belongs to has been stopped.
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
  const result = await child;
  clearTimeout(timer);
  if (graceTimer) clearTimeout(graceTimer);
  opts.signal?.removeEventListener('abort', onAbort);
  if (child.pid !== undefined) {
    killGroup(child.pid, 'SIGKILL');
    opts.onExit?.({ pid: child.pid, pgid: child.pid });
  }
  const raw = typeof result.all === 'string' ? result.all : '';
  const output = opts.redact ? opts.redact(raw) : raw;
  if (opts.logPath) await writeFile(opts.logPath, output, { mode: 0o600 });
  return {
    exitCode: result.exitCode ?? 124,
    timedOut,
    aborted,
    output,
    durationMs: Date.now() - started,
    cwd: opts.cwd,
    ...(child.pid !== undefined ? { pgid: child.pid } : {}),
  };
}

/**
 * Primary shell execution entrypoint.
 * If `opts.session` is specified, routes to a stateful persistent named session ('main' | 'test' | 'repl').
 * Otherwise, runs in an isolated process group via `runDisposableShell`.
 */
export async function runShell(command: string, opts: ExecOptions): Promise<ExecResult> {
  if (opts.session && !opts.oneShot) {
    const session = defaultSessionPool.getOrCreate(opts.cwd, opts.session, opts.env ?? {});
    return session.exec(command, opts);
  }
  return runDisposableShell(command, opts);
}
