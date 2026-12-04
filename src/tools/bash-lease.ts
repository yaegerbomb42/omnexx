import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../git/git.js';
import { compareCodeUnits } from '../providers/cache-pinning.js';

/**
 * Read-only result lease for `bash`: agents re-run `git status`, `git diff`, `ls`, and
 * file dumps constantly, and every repeat re-sends the same bytes. A leaseable command
 * (strict read-only allowlist, deny by default) on an unchanged tree returns a 1-line
 * pointer instead of the output — and in a git repo the command is not even executed,
 * because the tree hash proves the output cannot differ. `fresh: true` bypasses.
 *
 * Soundness rests on three guards: the allowlist admits only deterministic commands
 * whose output is a function of (tree, cwd, session env); the key carries session,
 * an env epoch (bumped by export/cd/source-style calls), and last known cwd; and the
 * tree hash covers HEAD + porcelain + full diff + untracked file stats. Anything the
 * parser cannot prove read-only simply never leases.
 */

export interface BashLeaseEntry {
  /** 'tree': skip execution when the tree hash matches. 'output': execute, compare bytes. */
  mode: 'tree' | 'output';
  treeHash?: string;
  /** Hash of the shaped result text the model was shown. */
  outputHash: string;
  /** Length of that shaped text, for the pointer's char count. */
  outputChars: number;
  exitCode: number;
  turn: number;
  cycle: number;
  logId: string;
  /**
   * Mutation sequence at store time: count of non-leaseable bash executions so far.
   * A leaseable command cannot mutate, but `npm install` can rewrite ignored files the
   * tree hash cannot see — any intervening non-leaseable execution voids the lease.
   */
  mutSeq: number;
  /** Fingerprint of ctx.edited at store time (edit-tool writes anywhere, incl. ignored). */
  editedFp: string;
  /**
   * The shaped body shown for the original call. Pointer hits replay it to the
   * stagnation tracker (guard/stagnation.ts) so error/result streaks continue
   * across leased repeats instead of resetting on the pointer text.
   */
  body?: string;
}

/** Below this, the pointer costs more than the output it replaces. */
export const MIN_LEASE_CHARS = 240;

const MAX_LEASES = 64;
const EPOCH_PREFIX = 'epoch:';
const CWD_PREFIX = 'cwd:';
const LEASE_PREFIX = 'lease:';
const MUTSEQ_KEY = 'mutseq';

export const normalizeCommand = (command: string): string => command.trim().replace(/\s+/g, ' ');

export const hashText = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, 16);

const leaseKey = (session: string, epoch: number, cwd: string, normalized: string): string =>
  `${LEASE_PREFIX}${session}|${String(epoch)}|${cwd}|${normalized}`;

export function getEpoch(leases: Map<string, string>, session: string): number {
  const n = Number(leases.get(`${EPOCH_PREFIX}${session}`) ?? '0');
  return Number.isFinite(n) ? n : 0;
}

export function bumpEpoch(leases: Map<string, string>, session: string): void {
  leases.set(`${EPOCH_PREFIX}${session}`, String(getEpoch(leases, session) + 1));
}

export function getMutSeq(leases: Map<string, string>): number {
  const n = Number(leases.get(MUTSEQ_KEY) ?? '0');
  return Number.isFinite(n) ? n : 0;
}

/** Record that a non-leaseable command executed: earlier leases may be stale. */
export function bumpMutSeq(leases: Map<string, string>): void {
  leases.set(MUTSEQ_KEY, String(getMutSeq(leases) + 1));
}

/** Fingerprint of the edit-tool write set, so ignored-file edits also void leases. */
export const editedFingerprint = (edited: ReadonlySet<string>): string =>
  hashText([...edited].sort(compareCodeUnits).join('\n'));

export function getLastCwd(leases: Map<string, string>, session: string): string | undefined {
  return leases.get(`${CWD_PREFIX}${session}`);
}

export function setLastCwd(leases: Map<string, string>, session: string, cwd: string): void {
  leases.set(`${CWD_PREFIX}${session}`, cwd);
}

/** Drop every lease and session fact for one session (session reset). */
export function clearSession(leases: Map<string, string>, session: string): void {
  for (const key of [...leases.keys()]) {
    if (
      key.startsWith(`${LEASE_PREFIX}${session}|`) ||
      key === `${EPOCH_PREFIX}${session}` ||
      key === `${CWD_PREFIX}${session}`
    )
      leases.delete(key);
  }
}

export function getLease(
  leases: Map<string, string>,
  session: string,
  cwd: string,
  normalized: string,
): BashLeaseEntry | undefined {
  const raw = leases.get(leaseKey(session, getEpoch(leases, session), cwd, normalized));
  if (!raw) return undefined;
  try {
    const e = JSON.parse(raw) as Partial<BashLeaseEntry>;
    if (
      (e.mode !== 'tree' && e.mode !== 'output') ||
      typeof e.outputHash !== 'string' ||
      typeof e.outputChars !== 'number' ||
      typeof e.exitCode !== 'number' ||
      typeof e.logId !== 'string'
    )
      return undefined;
    return {
      mode: e.mode,
      ...(typeof e.treeHash === 'string' ? { treeHash: e.treeHash } : {}),
      outputHash: e.outputHash,
      outputChars: e.outputChars,
      exitCode: e.exitCode,
      turn: typeof e.turn === 'number' ? e.turn : 0,
      cycle: typeof e.cycle === 'number' ? e.cycle : 0,
      logId: e.logId,
      mutSeq: typeof e.mutSeq === 'number' ? e.mutSeq : -1,
      editedFp: typeof e.editedFp === 'string' ? e.editedFp : '',
      ...(typeof e.body === 'string' ? { body: e.body } : {}),
    };
  } catch {
    return undefined;
  }
}

export function setLease(
  leases: Map<string, string>,
  session: string,
  cwd: string,
  normalized: string,
  entry: BashLeaseEntry,
): void {
  const key = leaseKey(session, getEpoch(leases, session), cwd, normalized);
  leases.delete(key); // re-insert at the tail for FIFO order
  leases.set(key, JSON.stringify(entry));
  const keys = [...leases.keys()].filter((k) => k.startsWith(LEASE_PREFIX));
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_LEASES))) leases.delete(k);
}

/** The 1-line pointer returned instead of re-sending leased output. Kept ≤120 chars. */
export function leasePointer(entry: BashLeaseEntry, normalized: string): string {
  const cmd = normalized.length > 40 ? `${normalized.slice(0, 39)}…` : normalized;
  const since = entry.turn > 0 ? `since turn ${String(entry.turn)}` : 'since earlier this cycle';
  return `\`${cmd}\` unchanged ${since} (${String(entry.outputChars)} chars, exit ${String(entry.exitCode)}) — read_log id="${entry.logId}" or fresh:true`;
}

/**
 * Content-sensitive hash of the worktree: HEAD + all refs + effective config + porcelain
 * status + diffs (HEAD, cached, unstaged — the split forms cover an unborn HEAD) +
 * untracked file size/mtime. Refs and config are included because `git log --all`,
 * `git branch -a`, and log formatting depend on them, not just on file bytes. Undefined
 * outside a git repo (or when git fails), which drops the lease to output-compare mode.
 * Untracked mtimes make a bare `touch` invalidate — the safe direction (re-execute).
 */
/**
 * Lease-validity hash. Deliberately NOT `workingTreeHash` (src/git/repo.ts, used by
 * the gate pass cache): leaseable git commands (`log`, `branch`, `status`) change
 * output when refs move or effective config changes, with no tree change at all, and
 * staged-vs-unstaged state matters to `git diff` output. This hash covers HEAD + all
 * refs + config + porcelain + diffs + untracked stats; the gate cache only needs
 * file contents, where the content-addressed tree id is the right (and cheaper) key.
 */
export async function treeHash(root: string): Promise<string | undefined> {
  try {
    const status = await git(root, ['status', '--porcelain=v1', '-uall'], {
      allowFailure: true,
    });
    if (status.exitCode !== 0) return undefined;
    const [head, refs, config, diffHead, diffCached, diffWork] = await Promise.all([
      git(root, ['rev-parse', 'HEAD'], { allowFailure: true }),
      git(root, ['for-each-ref', '--format=%(refname) %(objectname)'], { allowFailure: true }),
      git(root, ['config', '--list'], { allowFailure: true }),
      git(root, ['diff', 'HEAD', '--no-color'], { allowFailure: true }),
      git(root, ['diff', '--cached', '--no-color'], { allowFailure: true }),
      git(root, ['diff', '--no-color'], { allowFailure: true }),
    ]);
    const untracked = status.stdout
      .split('\n')
      .filter((l) => l.startsWith('?? '))
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    const stats: string[] = [];
    for (const rel of untracked.slice(0, 200)) {
      try {
        const s = await stat(join(root, rel));
        stats.push(`${rel}:${String(s.size)}:${String(Math.round(s.mtimeMs))}`);
      } catch {
        stats.push(`${rel}:gone`);
      }
    }
    return hashText(
      [
        head.stdout.trim(),
        refs.stdout,
        config.stdout,
        status.stdout,
        diffHead.stdout,
        diffCached.stdout,
        diffWork.stdout,
        ...stats,
      ].join('\n'),
    );
  } catch {
    return undefined;
  }
}

/** Split a command into pipeline/chain segments, or undefined when it cannot be parsed safely. */
function segments(command: string): string[] | undefined {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? '';
    if (quote === "'") {
      cur += c;
      if (c === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      cur += c;
      if (c === '\\') {
        cur += command[++i] ?? '';
      } else if (c === '"') quote = undefined;
      else if (c === '$' || c === '`') return undefined; // substitution executes
      continue;
    }
    if (c === "'") quote = "'";
    else if (c === '"') quote = '"';
    else if (c === '$' || c === '`')
      return undefined; // expansion/substitution: env-dependent
    else if (c === '>' || c === '<' || c === '(' || c === ')' || c === '\n') return undefined;
    else if (c === '&') {
      if (command[i + 1] !== '&') return undefined; // background
      out.push(cur);
      cur = '';
      i++;
      continue;
    } else if (c === '|') {
      out.push(cur);
      cur = '';
      if (command[i + 1] === '|') i++;
      continue;
    } else if (c === ';') {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (quote) return undefined;
  out.push(cur);
  const segs = out.map((s) => s.trim()).filter(Boolean);
  return segs.length ? segs : undefined;
}

/** Tokenize one segment (quotes honored); undefined on anything unparseable. */
function tokens(segment: string): string[] | undefined {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | undefined;
  let started = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] ?? '';
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '\\') cur += segment[++i] ?? '';
      else if (c === '"') quote = undefined;
      else cur += c;
      continue;
    }
    if (c === "'") {
      quote = "'";
      started = true;
    } else if (c === '"') {
      quote = '"';
      started = true;
    } else if (c === '\\') {
      cur += segment[++i] ?? '';
      started = true;
    } else if (/\s/.test(c)) {
      if (started || cur) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started || cur) out.push(cur);
  return out.length ? out : undefined;
}

const GIT_READ_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-tree',
  'describe',
  'name-rev',
  'merge-base',
  'for-each-ref',
  'cat-file',
  'blame',
  'grep',
  'shortlog',
]);
const GIT_DENY_FLAGS = [
  '-c',
  '-C',
  '--config-env',
  '--output',
  '--ext-diff',
  '--textconv',
  '--paginate',
  '--exec-path',
];
const BRANCH_WRITE_FLAGS = [
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '-u',
  '--delete',
  '--move',
  '--copy',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
  '--track',
  '--create-reflog',
];
const VERSION_BINS = new Set(['node', 'git', 'npm', 'pnpm', 'yarn', 'bun', 'python3', 'deno']);
const PLAIN_READ_BINS = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'wc',
  'file',
  'stat',
  'du',
  'tree',
  'grep',
  'egrep',
  'fgrep',
  'cmp',
  'uniq',
  'cut',
  'tr',
  'jq',
  'echo',
  'printf',
  'which',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'seq',
  'whoami',
  'hostname',
  'uname',
  'id',
  'true',
  'false',
]);
const STRICT_FILE_READ_BINS = new Set(['cat', 'head', 'tail', 'wc', 'stat', 'file', 'ls']);

const hasFlag = (args: readonly string[], flags: readonly string[]): boolean =>
  args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));

function segmentLeaseable(argv: string[]): boolean {
  const bin = (argv[0] ?? '').split('/').pop() ?? '';
  const args = argv.slice(1);
  if (!bin || bin !== argv[0]) return false; // no path-qualified binaries
  if (VERSION_BINS.has(bin) && args.length === 1 && (args[0] === '--version' || args[0] === '-v'))
    return true;
  if (bin === 'git') {
    const sub = args.find((a) => !a.startsWith('-'));
    if (!sub || !GIT_READ_SUBCOMMANDS.has(sub)) return false;
    if (hasFlag(args, GIT_DENY_FLAGS)) return false;
    if (sub === 'branch' && hasFlag(args, BRANCH_WRITE_FLAGS)) return false;
    if (sub === 'symbolic-ref') return false; // not in the set; belt and braces
    return true;
  }
  if (bin === 'tail') return !hasFlag(args, ['-f', '--follow', '-F']);
  if (bin === 'sort') return !hasFlag(args, ['-o', '--output', '--compress-program']);
  if (bin === 'diff') return !hasFlag(args, ['--output']);
  if (bin === 'find')
    return !hasFlag(args, [
      '-exec',
      '-execdir',
      '-delete',
      '-fprintf',
      '-fprint',
      '-fprint0',
      '-fls',
      '-ok',
      '-okdir',
    ]);
  if (bin === 'rg') return !hasFlag(args, ['--pre', '--pre-glob', '--hostname-bin']);
  if (bin === 'command') return args[0] === '-v' || args[0] === '-V';
  if (bin === 'type') return args.every((a) => !a.startsWith('-') || a === '-t' || a === '-p');
  return PLAIN_READ_BINS.has(bin);
}

/**
 * True only when every segment of the command is provably read-only and deterministic:
 * output a pure function of (tree, cwd, session env). Deny by default — redirects,
 * substitution, backgrounding, env prefixes, `cd`, writers, test runners, and unknown
 * binaries all return false.
 */
export function isLeaseableCommand(command: string): boolean {
  const segs = segments(command);
  if (!segs) return false;
  return segs.every((seg) => {
    const argv = tokens(seg);
    if (!argv) return false;
    if (/^[A-Za-z_]\w*=/.test(argv[0] ?? '')) return false; // env-assignment prefix
    return segmentLeaseable(argv);
  });
}

/**
 * The strictest subset allowed to lease by output comparison outside a git repo:
 * single-segment file reads. Execution still happens; only the bytes are saved.
 */
export function isStrictFileRead(command: string): boolean {
  const segs = segments(command);
  if (segs?.length !== 1) return false;
  const argv = tokens(segs[0] ?? '');
  if (!argv) return false;
  const bin = argv[0] ?? '';
  if (!STRICT_FILE_READ_BINS.has(bin)) return false;
  if (bin === 'tail' && hasFlag(argv.slice(1), ['-f', '--follow', '-F'])) return false;
  return true;
}

/**
 * Commands that mutate persistent-session state (env, cwd, aliases, functions): after
 * one runs, earlier leases in that session may no longer describe its output, so the
 * session epoch bumps and old keys stop matching.
 */
export function mutatesSessionEnv(command: string): boolean {
  return (
    /(?:^|&&|\|\||;|\|)\s*(?:export|unset|alias|unalias|source|eval|exec|cd|pushd|popd|set|shopt|declare|local|readonly|typeset)\b/.test(
      command,
    ) ||
    /(?:^|&&|\|\||;)\s*\.\s/.test(command) ||
    /(?:^|&&|\|\||;)\s*[A-Za-z_]\w*=(?!=)/.test(command) ||
    /\b[A-Za-z_]\w*\s*\(\s*\)\s*\{/.test(command)
  );
}
