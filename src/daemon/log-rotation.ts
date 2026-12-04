/**
 * Size-based log rotation for daemon-owned files (daemon.log,
 * autonomous_improvements.md, quarantine archives). A 24/7 daemon must not
 * grow any file without bound: when a file passes `maxBytes`, it is renamed
 * through a `.1` … `.N` chain and the oldest copy is dropped.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export interface RotationOptions {
  /** Rotate when the file reaches this size. Default 10 MB. */
  maxBytes?: number;
  /** Rotated copies kept (`.1` newest … `.N` oldest). Default 5. */
  keep?: number;
}

export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_KEEP = 5;

/**
 * Rotate `path` if it is at or over the size cap: `path` → `path.1`,
 * `path.1` → `path.2`, …, dropping anything beyond `keep`. Synchronous and
 * best-effort — rotation must never crash the daemon. Returns true when a
 * rotation happened.
 */
export function rotateIfNeeded(path: string, options: RotationOptions = {}): boolean {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const keep = options.keep ?? DEFAULT_LOG_KEEP;
  try {
    if (!existsSync(path)) return false;
    if (statSync(path).size < maxBytes) return false;
    for (let i = keep; i >= 1; i--) {
      const from = i === 1 ? path : `${path}.${i - 1}`;
      const to = `${path}.${i}`;
      if (i === keep) rmSync(to, { force: true });
      if (existsSync(from)) renameSync(from, to);
    }
    return true;
  } catch {
    return false;
  }
}

export interface RotatingFileLogger {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  /** The log file this logger appends to. */
  readonly path: string;
}

/**
 * A console-shaped logger appending timestamped lines to a size-rotated file
 * (opened 0o600). Rotation is checked before every write so a long-lived
 * process stays bounded without external tooling.
 */
export function createRotatingFileLogger(
  path: string,
  options: RotationOptions = {},
): RotatingFileLogger {
  const write = (level: string, args: unknown[]): void => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      rotateIfNeeded(path, options);
      const line = args
        .map((a) => {
          if (typeof a === 'string') return a;
          // JSON.stringify returns undefined for undefined/function/symbol
          // inputs (its lib type says string; the runtime disagrees).
          const json = JSON.stringify(a) as string | undefined;
          return json ?? String(a);
        })
        .join(' ');
      appendFileSync(path, `${new Date().toISOString()} [${level}] ${line}\n`, { mode: 0o600 });
    } catch {
      // Logging must never take the daemon down.
    }
  };
  return {
    path,
    log: (...args: unknown[]) => {
      write('info', args);
    },
    warn: (...args: unknown[]) => {
      write('warn', args);
    },
    error: (...args: unknown[]) => {
      write('error', args);
    },
  };
}

/** Tee two console-shaped loggers (e.g. file + terminal). */
export function teeLoggers(
  a: Pick<Console, 'log' | 'warn' | 'error'>,
  b: Pick<Console, 'log' | 'warn' | 'error'>,
): Pick<Console, 'log' | 'warn' | 'error'> {
  return {
    log: (...args: unknown[]) => {
      a.log(...args);
      b.log(...args);
    },
    warn: (...args: unknown[]) => {
      a.warn(...args);
      b.warn(...args);
    },
    error: (...args: unknown[]) => {
      a.error(...args);
      b.error(...args);
    },
  };
}
