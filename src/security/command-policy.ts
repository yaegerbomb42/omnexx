import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { parse, type ParseEntry } from 'shell-quote';
import { canonicalPath, isInside, isSecretPath } from './paths.js';
import { isSecretEnvName } from './redact.js';

export type PolicyVerdict = { allowed: true } | { allowed: false; rule: string; reason: string };

export interface PolicyContext {
  /** The worktree; the command runs with this as cwd. */
  root: string;
  home: string;
  allowNetwork: boolean;
  extraDeny: readonly string[];
  /** Scratch dirs outside the worktree that commands may write into (the run's own tmp dir). */
  scratch: readonly string[];
  /**
   * Unattended-daemon hardening: refuse package-manager installs/execs and
   * command-execution wrappers (xargs, find -exec, awk system()) that fetch
   * or run unvetted code. Interactive runs leave this unset — a person
   * approves those commands instead.
   */
  denyPackageInstalls?: boolean;
}

/** What to do instead, named on the denial so the next turn is not a repeat. */
const INSTEAD: Record<string, string> = {
  sudo: 'Ask the person; an unattended run cannot raise privileges.',
  su: 'Ask the person; an unattended run cannot raise privileges.',
  doas: 'Ask the person; an unattended run cannot raise privileges.',
  ssh: 'Stay in this repo. Remote access is refused.',
  scp: 'Stay in this repo. Remote copy is refused.',
  sftp: 'Stay in this repo. Remote copy is refused.',
  gh: 'The harness opens pull requests. Read the repo instead of calling the GitHub API.',
  docker: "Use the repo's own scripts. Container control is refused.",
  podman: "Use the repo's own scripts. Container control is refused.",
  kubectl: "Use the repo's own scripts. Cluster control is refused.",
  mkfifo: 'Use a regular file. FIFOs and devices can block readers forever.',
  mknod: 'Use a regular file. FIFOs and devices can block readers forever.',
};

const ALWAYS_DENY: Record<string, string> = {
  sudo: 'privilege escalation',
  su: 'privilege escalation',
  doas: 'privilege escalation',
  ssh: 'remote access',
  scp: 'remote access',
  sftp: 'remote access',
  rsync: 'remote copy',
  nc: 'raw network',
  ncat: 'raw network',
  netcat: 'raw network',
  telnet: 'raw network',
  socat: 'raw network',
  docker: 'container control',
  podman: 'container control',
  kubectl: 'cluster control',
  crontab: 'scheduling',
  launchctl: 'service control',
  systemctl: 'service control',
  shutdown: 'host control',
  reboot: 'host control',
  halt: 'host control',
  kill: 'killing processes the run did not start',
  pkill: 'killing processes the run did not start',
  killall: 'killing processes the run did not start',
  mkfs: 'disk formatting',
  // Special files wedge readers: a FIFO read blocks until a writer appears,
  // and a pending fs read cannot be interrupted by an abort signal.
  mkfifo: 'special-file creation (FIFO reads wedge the agent)',
  mknod: 'special-file creation (device reads wedge the agent)',
  eval: 'unanalyzable command',
  exec: 'unanalyzable command',
  source: 'unanalyzable command',
  '.': 'unanalyzable command',
  gh: 'GitHub API access',
  security: 'keychain access',
};

const NETWORK = new Set(['curl', 'wget', 'http', 'https', 'aria2c']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const INTERPRETERS = new Set([...SHELLS, 'python', 'python3', 'node', 'perl', 'ruby', 'php']);
const WRAPPERS = new Set(['env', 'time', 'nice', 'nohup', 'command', 'builtin', 'stdbuf']);
const GIT_READ = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'grep',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'describe',
  'shortlog',
  'cat-file',
  'rev-list',
  'merge-base',
  'help',
  'version',
]);
const PKG_DENY = new Set([
  'publish',
  'unpublish',
  'login',
  'logout',
  'adduser',
  'token',
  'deprecate',
  'dist-tag',
  'owner',
  'access',
  'whoami',
]);

/**
 * Shell keywords that can head a simple-command segment without being the
 * command (`do curl …`, `if curl …`, `{ curl …; }`). Stripped during
 * unwrapping so the real command head is checked.
 */
const SHELL_KEYWORDS = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
  '{',
  '}',
  'esac',
  'done',
  'fi',
  'coproc',
]);

/**
 * Daemon-mode package-manager subcommands that fetch or execute unvetted
 * code (installs run lifecycle scripts; exec/dlx fetch-and-run). `run`,
 * `test`, `build` and friends stay allowed — verification needs them.
 */
const PKG_INSTALL_DENY: Record<string, ReadonlySet<string>> = {
  npm: new Set([
    'install',
    'i',
    'ci',
    'add',
    'exec',
    'x',
    'dlx',
    'create',
    'update',
    'upgrade',
    'link',
    'rebuild',
  ]),
  pnpm: new Set([
    'install',
    'i',
    'add',
    'exec',
    'dlx',
    'create',
    'update',
    'up',
    'link',
    'rebuild',
    'fetch',
  ]),
  yarn: new Set(['install', 'add', 'dlx', 'create', 'upgrade', 'up', 'link', 'rebuild']),
  bun: new Set(['install', 'i', 'add', 'x', 'create', 'update', 'upgrade', 'link']),
  cargo: new Set(['install', 'add', 'update']),
  gem: new Set(['install', 'update']),
  bundle: new Set(['install', 'update']),
  go: new Set(['install', 'get']),
};

/** Flags that consume the next token as their value (skipped when finding a subcommand). */
const PKG_VALUE_FLAGS = new Set([
  '--prefix',
  '--workspace',
  '-w',
  '--registry',
  '--loglevel',
  '--cache',
  '--userconfig',
  '--globalconfig',
  '-C',
  '--dir',
  '--filter',
  '--cwd',
  '--config',
  '--otp',
  '--tag',
  '--access',
  '--global',
]);

/** The first bare (non-flag) token of a package-manager argv: its subcommand. */
function pkgSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') return args[i + 1];
    if (PKG_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return a;
  }
  return undefined;
}
const WRITERS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'cp',
  'mv',
  'tee',
  'touch',
  'mkdir',
  'ln',
  'chmod',
  'chown',
  'chgrp',
  'truncate',
  'install',
]);

const deny = (rule: string, reason: string): PolicyVerdict => ({ allowed: false, rule, reason });
const ALLOW: PolicyVerdict = { allowed: true };

const isOp = (t: ParseEntry): t is Extract<ParseEntry, { op: string }> & { op: string } =>
  typeof t === 'object' && 'op' in t && t.op !== 'glob';
const word = (t: ParseEntry): string | undefined =>
  typeof t === 'string'
    ? t
    : typeof t === 'object' && 'op' in t && t.op === 'glob'
      ? (t as { pattern: string }).pattern
      : undefined;

const CONTROL = new Set([';', '&&', '||', '|', '&', '|&', '(', ')', ';;']);
const REDIRECT_OUT = new Set(['>', '>>', '>|', '&>', '>&', '&>>']);

class Checker {
  /** Canonical (symlink-resolved) root/scratch: containment is judged on real paths. */
  private readonly rootReal: string;
  private readonly scratchReal: readonly string[];

  constructor(private readonly ctx: PolicyContext) {
    this.rootReal = canonicalPath(resolve(ctx.root));
    this.scratchReal = ctx.scratch.map((s) => canonicalPath(resolve(s)));
  }

  private abs(p: string): string {
    const expanded =
      p === '~' ? this.ctx.home : p.startsWith('~/') ? this.ctx.home + p.slice(1) : p;
    return resolve(this.ctx.root, expanded);
  }

  private writable(p: string): boolean {
    if (p === '/dev/null' || p === '/dev/stdout' || p === '/dev/stderr' || p === '/dev/tty')
      return true;
    // Canonicalize through symlinks (deepest existing ancestor): a committed
    // symlink inside the worktree pointing outside must not smuggle a write
    // past the lexical containment check.
    const a = canonicalPath(this.abs(p));
    if (a === this.rootReal || basename(a) === '.git') return false;
    if (isInside(this.rootReal, a)) return !isInside(resolve(this.rootReal, '.git'), a);
    // Only the run's own scratch dir, never its root: a broad "/tmp/omnexx-*" rule would also
    // match OMNEXX_HOME under the system temp dir and let `rm -rf ../` reach other worktrees.
    if (this.scratchReal.some((s) => isInside(s, a) && a !== s)) return true;
    // Allow diagnostic redirect files directly in system tmp (e.g. /tmp/*.txt, /tmp/*.log),
    // but not subdirectories of /tmp (which could belong to other runs).
    const tmp = canonicalPath(tmpdir());
    const parent = dirname(a);
    const isDirectTmpChild =
      (parent === tmp || parent === '/tmp' || parent === '/private/tmp') &&
      !basename(a).startsWith('omnexx-');
    if (isDirectTmpChild && /\.(txt|log|out|json|diff|patch|tmp)$/i.test(basename(a))) {
      return true;
    }
    return false;
  }

  check(command: string, depth = 0): PolicyVerdict {
    if (depth > 3) return deny('nesting', 'too many nested shells');
    const lines = command
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length > 1) {
      for (const line of lines) {
        const v = this.check(line, depth);
        if (!v.allowed) return v;
      }
      return ALLOW;
    }
    if (/\$\(|`|<\(|>\(/.test(command)) {
      return deny('substitution', 'command or process substitution is not allowed');
    }
    for (const m of command.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const name = m[1] ?? '';
      if (isSecretEnvName(name)) return deny('secret-env', `references $${name}`);
    }
    let tokens: ParseEntry[];
    try {
      tokens = parse(command, (name) => `$${name}`);
    } catch {
      return deny('parse', 'cannot parse the command');
    }

    // Split into simple commands, remembering what each one pipes into.
    const segments: { words: string[]; pipedTo?: string[] }[] = [];
    let current: string[] = [];
    let prevPipe: { words: string[] } | undefined;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === undefined) continue;
      if (isOp(t)) {
        if (REDIRECT_OUT.has(t.op) || t.op === '<') {
          const target =
            tokens[i + 1] !== undefined ? word(tokens[i + 1] as ParseEntry) : undefined;
          i++;
          if (target === undefined) continue;
          if (/^\d+$/.test(target) || target === '-') continue; // fd duplication like 2>&1
          if (isSecretPath(target)) return deny('secret-path', `redirect touches ${target}`);
          if (t.op !== '<' && !this.writable(target)) {
            return deny('write-outside', `redirect writes outside the worktree: ${target}`);
          }
          continue;
        }
        if (CONTROL.has(t.op)) {
          const seg = { words: current };
          if (prevPipe) Object.assign(prevPipe, { pipedTo: current });
          if (current.length) segments.push(seg);
          prevPipe = t.op === '|' || t.op === '|&' ? seg : undefined;
          current = [];
          continue;
        }
        return deny('operator', `shell operator "${t.op}" is not allowed`);
      }
      if (typeof t === 'object' && 'comment' in t) continue;
      const w = word(t);
      if (w !== undefined) current.push(w);
    }
    if (prevPipe) Object.assign(prevPipe, { pipedTo: current });
    if (current.length) segments.push({ words: current });

    for (const seg of segments) {
      const verdict = this.simple(seg.words, (seg as { pipedTo?: string[] }).pipedTo, depth);
      if (!verdict.allowed) return verdict;
    }
    return ALLOW;
  }

  private simple(words: string[], pipedTo: string[] | undefined, depth: number): PolicyVerdict {
    let argv = words.filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || words.indexOf(w) > 0);
    while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] ?? '')) argv = argv.slice(1);
    // Look through shell keywords and wrappers so the real command head is
    // what gets checked: `for i in 1; do curl …; done`, `if curl …; then`,
    // `{ curl …; }`, `case x in y) curl …;; esac`, `env FOO=1 curl …`.
    // Without this, a denied command hides behind a keyword segment head.
    for (;;) {
      const kw = argv[0] ?? '';
      if (SHELL_KEYWORDS.has(kw)) {
        argv = argv.slice(1);
        continue;
      }
      if (kw === 'case') {
        // `case $x in label) cmd …` — drop through the first case label.
        const label = argv.findIndex((w) => w.endsWith(')') && !w.includes('('));
        if (label < 0) return ALLOW; // no command in this segment
        argv = argv.slice(label + 1);
        continue;
      }
      // A bare case label heading a segment (`b) curl …` after `;;`).
      if (/^\S+\)$/.test(kw) && !kw.includes('(')) {
        argv = argv.slice(1);
        continue;
      }
      const head = basename(argv[0] ?? '');
      if (head === 'env') {
        if (
          argv.some(
            (a) =>
              a === '-S' ||
              a === '--split-string' ||
              a.startsWith('-S') ||
              a.startsWith('--split-string'),
          )
        )
          return deny('wrapper', 'env -S/--split-string is not allowed');
        argv = argv.slice(1);
        while (argv.length) {
          const a = argv[0] ?? '';
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
            argv = argv.slice(1);
            continue;
          }
          if (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') {
            argv = argv.slice(2);
            continue;
          }
          if (a.startsWith('-')) {
            argv = argv.slice(1);
            continue;
          }
          break;
        }
        continue;
      }
      if (head === 'nice') {
        argv = argv.slice(1);
        while (argv.length && (argv[0] ?? '').startsWith('-')) {
          const a = argv[0] ?? '';
          if (a === '-n' || a === '--adjustment') {
            argv = argv.slice(2);
            continue;
          }
          if (a.startsWith('-n') || a.startsWith('--adjustment=')) {
            argv = argv.slice(1);
            continue;
          }
          argv = argv.slice(1);
        }
        while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] ?? '')) argv = argv.slice(1);
        continue;
      }
      if (head === 'timeout') {
        argv = argv.slice(1);
        while (argv.length && (argv[0] ?? '').startsWith('-')) {
          const a = argv[0] ?? '';
          if (a === '-s' || a === '--signal' || a === '-k' || a === '--kill-after') {
            argv = argv.slice(2);
            continue;
          }
          if (a.startsWith('--signal=') || a.startsWith('--kill-after=')) {
            argv = argv.slice(1);
            continue;
          }
          argv = argv.slice(1);
        }
        if (/^\d/.test(argv[0] ?? '')) argv = argv.slice(1);
        while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] ?? '')) argv = argv.slice(1);
        continue;
      }
      if (WRAPPERS.has(head)) {
        argv = argv.slice(1);
        while (
          argv.length &&
          ((argv[0] ?? '').startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] ?? ''))
        ) {
          argv = argv.slice(1);
        }
        continue;
      }
      break;
    }
    const name = basename(argv[0] ?? '');
    if (!name) return ALLOW;
    const args = argv.slice(1);

    if (this.ctx.extraDeny.includes(name))
      return deny('config-deny', `${name} is denied by [policy].deny`);
    const always = ALWAYS_DENY[name];
    if (always)
      return deny(
        `deny:${name}`,
        `${name} is not allowed (${always}). ${INSTEAD[name] ?? 'Stay inside the repo and use the tools already here.'}`,
      );
    if (NETWORK.has(name)) {
      if (pipedTo && INTERPRETERS.has(basename(pipedTo[0] ?? ''))) {
        return deny('curl-pipe-shell', `${name} piped into ${pipedTo[0] ?? 'a shell'}`);
      }
      if (!this.ctx.allowNetwork) {
        return deny('network', `${name} is not allowed (set [policy] allow_network = true)`);
      }
    }
    if (name === 'git') {
      const sub = args.find((a) => !a.startsWith('-'));
      if (
        args.some((a) => a === '-C' || a.startsWith('--git-dir') || a.startsWith('--work-tree'))
      ) {
        return deny('git-redirect', 'git -C / --git-dir / --work-tree are not allowed');
      }
      if (!sub || !GIT_READ.has(sub)) {
        return deny(
          'git-write',
          `git ${sub ?? 'write'} is denied: omnexx commits for you after checks pass. git status, diff, and log are allowed.`.trim(),
        );
      }
    }
    if (['npm', 'pnpm', 'yarn', 'bun', 'npx'].includes(name)) {
      const sub = args.find((a) => !a.startsWith('-'));
      if (sub && PKG_DENY.has(sub)) return deny('publish', `${name} ${sub} is not allowed`);
    }
    if (this.ctx.denyPackageInstalls) {
      const verdict = this.daemonExecVerdict(name, args);
      if (verdict) return verdict;
    }
    if (SHELLS.has(name)) {
      const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      const inner = ci >= 0 ? args[ci + 1] : undefined;
      if (inner !== undefined) return this.check(inner, depth + 1);
    }
    // Inline code handed to language runtimes cannot be statically analyzed
    // the way `sh -c` snippets can, so refuse eval flags outright (write a file first).
    if (
      name === 'python' ||
      name === 'python3' ||
      name === 'node' ||
      name === 'perl' ||
      name === 'ruby' ||
      name === 'php'
    ) {
      const EVAL_FLAGS = new Set(['-c', '-e', '--eval', '-r', '--print', '-p']);
      const hasEvalFlag = args.some((a) => EVAL_FLAGS.has(a) || /^-[a-z]*[cerp][a-z]*$/.test(a));
      if (hasEvalFlag) {
        return deny(
          'interpreter-eval',
          `${name} inline code is not allowed; write it to a file and run that instead.`,
        );
      }
    }
    if (name === 'dd') {
      const of = args.find((a) => a.startsWith('of='));
      if (of && !this.writable(of.slice(3)))
        return deny('write-outside', `dd writes to ${of.slice(3)}`);
    }
    if (
      name === 'sed' &&
      args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place')
    ) {
      for (const a of args.filter((x) => !x.startsWith('-')).slice(1)) {
        if (!this.writable(a)) return deny('write-outside', `sed -i writes ${a}`);
      }
    }
    for (const a of args) {
      if (isSecretPath(a.replace(/^~/, ''))) {
        return deny('secret-path', `${a} looks like a credential path`);
      }
    }
    if (WRITERS.has(name)) {
      for (const a of args.filter((x) => !x.startsWith('-'))) {
        if (!this.writable(a)) {
          return deny(
            'write-outside',
            `${name} ${a}: outside the worktree (or the worktree root/.git)`,
          );
        }
      }
    }
    return ALLOW;
  }

  /**
   * Daemon-mode denies for commands that fetch or execute unvetted code:
   * package-manager installs/execs (lifecycle scripts, fetch-and-run) and
   * the generic execution wrappers `xargs`, `find -exec/-delete`, and
   * `awk` programs that shell out. Returns a denial or undefined.
   */
  private daemonExecVerdict(name: string, args: string[]): PolicyVerdict | undefined {
    const installDeny = (what: string): PolicyVerdict =>
      deny(
        'pkg-install',
        `${what} is not allowed in an unattended daemon task (installs fetch and run unvetted code); ` +
          'use the dependencies already in the worktree',
      );
    if (name === 'npx' || name === 'bunx' || name === 'corepack') {
      return installDeny(name);
    }
    const deniedSubs = PKG_INSTALL_DENY[name];
    if (deniedSubs) {
      const sub = pkgSubcommand(args);
      // Bare `yarn` is an install; bare `bun` is a REPL (stdin EOF ends it).
      if (sub === undefined && name === 'yarn') return installDeny('yarn (install)');
      if (sub !== undefined && deniedSubs.has(sub)) return installDeny(`${name} ${sub}`);
    }
    if (/^pip(\d+(\.\d+)?)?$/.test(name)) {
      const sub = pkgSubcommand(args);
      if (sub === 'install' || sub === 'download') return installDeny(`${name} ${sub}`);
    }
    if (/^python(\d+(\.\d+)?)?$/.test(name)) {
      const m = args.indexOf('-m');
      const mod = m >= 0 ? args[m + 1] : undefined;
      if (mod !== undefined && /^pip(\d+(\.\d+)?)?$/.test(mod)) {
        const sub = pkgSubcommand(args.slice(m + 2));
        if (sub === 'install' || sub === 'download') return installDeny(`python -m pip ${sub}`);
      }
      if (mod === 'ensurepip') return installDeny('python -m ensurepip');
    }
    if (name === 'xargs') {
      return deny(
        'exec-wrapper',
        'xargs is not allowed in an unattended daemon task (it executes its input as commands)',
      );
    }
    if (name === 'find') {
      const bad = args.find((a) => ['-exec', '-execdir', '-ok', '-okdir', '-delete'].includes(a));
      if (bad) {
        return deny(
          'exec-wrapper',
          `find ${bad} is not allowed in an unattended daemon task (it executes or deletes per match)`,
        );
      }
    }
    if (name === 'awk' || name === 'gawk' || name === 'mawk' || name === 'nawk') {
      const program = args.join(' ');
      if (/system\s*\(/.test(program) || /\|\s*["']/.test(program)) {
        return deny(
          'exec-wrapper',
          'awk programs that shell out (system()/pipe-to-command) are not allowed in an unattended daemon task',
        );
      }
    }
    return undefined;
  }
}

/** Decide whether the agent's `bash` tool may run `command`. Deterministic and side-effect free. */
export function checkCommand(command: string, ctx: PolicyContext): PolicyVerdict {
  return new Checker(ctx).check(command);
}
