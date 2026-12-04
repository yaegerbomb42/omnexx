/**
 * Read-only bash replay: identical read-only probes (`git status`, `cat`, `ls`, `npm ls`, …) on
 * an unchanged tree replay their stored result instead of paying a process spawn + session
 * round-trip again. Search replay (round 5) and outline replay (round 9) proved the fingerprint
 * pattern; this extends it to the bash surface.
 *
 * Safety is the whole design: a wrong replay (stale `git status` after an edit) is worse than
 * no replay. Three guards stack:
 *  1. A conservative classifier: only allowlisted read-only command shapes replay. Redirects,
 *     substitution, backgrounding, session builtins (`cd`, `export`, …) and anything
 *     unrecognized run live.
 *  2. A stat fingerprint over exactly what the command can observe (tree, named files, npm
 *     install state, or nothing for pure session probes). Any change misses.
 *  3. A per-session epoch: any non-replayable command in a session bumps the epoch, so session
 *     state the fingerprint cannot see (exports, aliases, cwd history) can never serve stale.
 *
 * Failures are never stored. Fingerprints are taken before the live run they guard, so a
 * mid-run tree change stores a stale fingerprint and the next call misses — never serves torn
 * state.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';

/** What a replayable command's output can depend on. */
export interface ReplayClass {
  /** Fingerprint the whole repo tree (git, find, du, test, globs). */
  tree: boolean;
  /** Fingerprint npm/pnpm install state (package.jsons + lockfiles + install markers). */
  npm: boolean;
  /** Fingerprint exactly these path args (files, or dir listings for `ls`). */
  paths: string[];
  /** Also fingerprint user-level git config files (git reads them; the tree walk cannot). */
  gitConfig: boolean;
  /** Also fingerprint user-level npm config files. */
  npmConfig: boolean;
  /** Also fingerprint node_modules install markers (du sizes span skipped dirs). */
  installMarkers: boolean;
}

const EMPTY: ReplayClass = {
  tree: false,
  npm: false,
  paths: [],
  gitConfig: false,
  npmConfig: false,
  installMarkers: false,
};

const treeClass = (over: Partial<ReplayClass> = {}): ReplayClass => ({
  ...EMPTY,
  tree: true,
  ...over,
});
const filesClass = (paths: string[]): ReplayClass => ({ ...EMPTY, paths });
const noneClass = (): ReplayClass => ({ ...EMPTY });

/** True when the class needs no filesystem fingerprint (pwd, --version, echo, …). */
export function isSessionOnly(cls: ReplayClass): boolean {
  return (
    !cls.tree &&
    !cls.npm &&
    cls.paths.length === 0 &&
    !cls.gitConfig &&
    !cls.npmConfig &&
    !cls.installMarkers
  );
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Token {
  text: string;
  /** Contains an unquoted glob char (`*`, `?`, `[`): expansion depends on the tree. */
  glob: boolean;
}

interface Segment {
  argv: Token[];
  /** Connector before this segment. */
  op: 'start' | '&&' | '||' | ';' | '|';
}

/**
 * Split a command into operator-separated segments of tokens, honoring quotes and escapes.
 * Returns undefined for anything outside the conservative grammar: redirects, substitution,
 * subshells, backgrounding, comments, tilde expansion, newlines, unbalanced quotes.
 */
export function tokenize(command: string): Segment[] | undefined {
  if (/[\n\r]/.test(command)) return undefined;
  const segments: Segment[] = [];
  let argv: Token[] = [];
  let op: Segment['op'] = 'start';
  let text = '';
  let glob = false;
  let started = false; // current token has any content (incl. empty quotes)

  const endToken = (): void => {
    if (!started) return;
    argv.push({ text, glob });
    text = '';
    glob = false;
    started = false;
  };
  const endSegment = (next: Segment['op']): boolean => {
    endToken();
    if (argv.length === 0) return false; // empty segment: `;;`, leading `;`, trailing `&&`
    segments.push({ argv, op });
    argv = [];
    op = next;
    return true;
  };

  let i = 0;
  while (i < command.length) {
    const c = command[i] ?? '';
    if (c === ' ' || c === '\t') {
      endToken();
      i++;
      continue;
    }
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return undefined;
      text += command.slice(i + 1, close);
      started = true;
      i = close + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < command.length) {
        const d = command[j] ?? '';
        if (d === '"') {
          closed = true;
          break;
        }
        if (d === '$' || d === '`') return undefined; // expansion inside double quotes
        if (d === '\\') {
          const n = command[j + 1] ?? '';
          if (n === '"' || n === '\\' || n === '$' || n === '`') {
            text += n;
            j += 2;
          } else {
            text += d;
            j++;
          }
          continue;
        }
        text += d;
        j++;
      }
      if (!closed) return undefined;
      started = true;
      i = j + 1;
      continue;
    }
    if (c === '\\') {
      const n = command[i + 1];
      if (n === undefined) return undefined;
      text += n;
      started = true;
      i += 2;
      continue;
    }
    if (c === '&') {
      if (command[i + 1] !== '&') return undefined; // background / fd redirect
      if (!endSegment('&&')) return undefined;
      i += 2;
      continue;
    }
    if (c === '|') {
      if (command[i + 1] === '|') {
        if (!endSegment('||')) return undefined;
        i += 2;
      } else {
        if (!endSegment('|')) return undefined;
        i++;
      }
      continue;
    }
    if (c === ';') {
      if (!endSegment(';')) return undefined;
      i++;
      continue;
    }
    if ('<>`(){}${}'.includes(c)) return undefined;
    if (c === '#' && !started) return undefined; // comment
    if (c === '~' && !started) return undefined; // tilde expansion
    if (c === '!' && !started && argv.length === 0) return undefined; // negation / history
    if (c === '*' || c === '?' || c === '[') glob = true;
    text += c;
    started = true;
    i++;
  }
  endToken();
  if (argv.length === 0) return undefined; // trailing operator or empty command
  segments.push({ argv, op });
  return segments;
}

// ---------------------------------------------------------------------------
// Argument parsing helpers
// ---------------------------------------------------------------------------

interface ArgParse {
  /** Canonical flag name (`--long` or `-x`) → values (empty array for boolean flags). */
  flags: Map<string, string[]>;
  positionals: Token[];
}

interface ArgSpec {
  /** Short flags that take a value (attached `-n5` or separate `-n 5`). */
  shortValues?: ReadonlySet<string>;
  /** Long flags that take a value (`--flag=v` or `--flag v`). */
  longValues?: ReadonlySet<string>;
  /** Long flags whose value is a file path dependency (collected into positionals as paths). */
  longPathValues?: ReadonlySet<string>;
  /** Short flags whose value is a file path dependency. */
  shortPathValues?: ReadonlySet<string>;
}

/** Parse flags/positionals; undefined on a malformed flag (missing value). */
function parseArgs(tokens: readonly Token[], spec: ArgSpec = {}): ArgParse | undefined {
  const flags = new Map<string, string[]>();
  const positionals: Token[] = [];
  const pushFlag = (name: string, value?: string): void => {
    const arr = flags.get(name) ?? [];
    if (value !== undefined) arr.push(value);
    flags.set(name, arr);
  };
  let noMoreFlags = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) return undefined;
    const t = tok.text;
    if (noMoreFlags || t === '-' || !t.startsWith('-') || t === '--') {
      if (t === '--' && !noMoreFlags) {
        noMoreFlags = true;
        continue;
      }
      positionals.push(tok);
      continue;
    }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      const attached = eq === -1 ? undefined : t.slice(eq + 1);
      const isPath = spec.longPathValues?.has(name) ?? false;
      if (isPath || (spec.longValues?.has(name) ?? false)) {
        const value = attached ?? tokens[++i]?.text;
        if (value === undefined) return undefined;
        pushFlag(name, value);
        if (isPath) positionals.push({ text: value, glob: false });
      } else {
        pushFlag(name, attached);
      }
      continue;
    }
    // Short flags: `-abc`, with value-taking flags consuming the rest or the next token.
    const body = t.slice(1);
    if (/^\d+$/.test(body) && (spec.shortValues?.has('n') ?? false)) {
      pushFlag('-n', body);
      continue;
    }
    let consumedNext = false;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k] ?? '';
      const name = `-${ch}`;
      const isPath = spec.shortPathValues?.has(ch) ?? false;
      if (isPath || (spec.shortValues?.has(ch) ?? false)) {
        const rest = body.slice(k + 1);
        const value = rest !== '' ? rest : tokens[i + 1]?.text;
        if (value === undefined) return undefined;
        if (rest === '') consumedNext = true;
        pushFlag(name, value);
        if (isPath) positionals.push({ text: value, glob: false });
        break;
      }
      pushFlag(name);
    }
    if (consumedNext) i++;
  }
  return { flags, positionals };
}

const hasFlag = (p: ArgParse, ...names: string[]): boolean => names.some((n) => p.flags.has(n));

/** Long flags that smell like writers/executors; a backstop behind per-program denylists. */
const DANGEROUS_LONG_FLAG =
  /(output|exec|write|delete|remove|create|edit|in-?place|program|pager|plugin|load|shell|eval)/i;

function dangerousFlag(p: ArgParse, exceptions: ReadonlySet<string> = new Set()): boolean {
  for (const name of p.flags.keys()) {
    if (name.startsWith('--') && !exceptions.has(name) && DANGEROUS_LONG_FLAG.test(name))
      return true;
  }
  return false;
}

const pathsOf = (p: ArgParse): string[] =>
  p.positionals.filter((t) => t.text !== '-').map((t) => t.text);

/** Files-mode class from parsed args; globs widen to the tree, no paths means piped stdin. */
function fileArgsClass(p: ArgParse, seg: Segment): ReplayClass | undefined {
  const paths = pathsOf(p);
  if (p.positionals.some((t) => t.glob)) return treeClass();
  if (paths.length === 0) return seg.op === '|' ? noneClass() : undefined;
  return filesClass(paths);
}

// ---------------------------------------------------------------------------
// Per-program validators
// ---------------------------------------------------------------------------

/** Session-state builtins and other shapes that must never replay. */
const SESSION_MUTATING = new Set([
  'cd',
  'pushd',
  'popd',
  'export',
  'unset',
  'source',
  '.',
  'alias',
  'unalias',
  'set',
  'eval',
  'exec',
  'declare',
  'local',
  'typeset',
  'readonly',
  'shift',
  'trap',
  'umask',
  'ulimit',
  'read',
  'let',
  'function',
  'select',
  'until',
  'while',
  'for',
  'if',
  'case',
  'time',
  'builtin',
  'enable',
  'hash',
  'bind',
  'complete',
  'compgen',
  'dirs',
  'history',
  'jobs',
  'fg',
  'bg',
  'kill',
  'wait',
  'disown',
  'suspend',
  'logout',
  'exit',
  'return',
  'break',
  'continue',
  'getopts',
  'mapfile',
  'readarray',
  'coproc',
  'command',
]);

const GIT_GLOBAL_DENY = ['--output', '--ext-diff', '--textconv', '--open-files-in-pager'];

function gitFlagDenied(p: ArgParse, extra: readonly string[] = []): boolean {
  for (const name of p.flags.keys()) {
    if (GIT_GLOBAL_DENY.some((d) => name === d || name.startsWith(`${d}=`))) return true;
    if (extra.some((d) => name === d || name.startsWith(`${d}=`))) return true;
  }
  return dangerousFlag(p);
}

/** Strict flag subset check for git subcommands where positionals/flags can mutate. */
function flagSubset(p: ArgParse, shorts: ReadonlySet<string>, longs: ReadonlySet<string>): boolean {
  for (const name of p.flags.keys()) {
    if (name.startsWith('--')) {
      if (!longs.has(name)) return false;
    } else if (!shorts.has(name.slice(1))) return false;
  }
  return true;
}

function classifyGit(args: Token[]): ReplayClass | undefined {
  // Global flags before the subcommand: only --no-pager (and version/help forms).
  let i = 0;
  while (i < args.length && (args[i]?.text.startsWith('-') ?? false)) {
    const t = args[i]?.text ?? '';
    if (t === '--no-pager') {
      i++;
      continue;
    }
    return undefined; // -C, -c, --git-dir, --work-tree, --exec-path, … run live
  }
  const sub = args[i]?.text;
  if (!sub) return undefined;
  const rest = args.slice(i + 1);
  const cls = treeClass({ gitConfig: true });
  const plain = (extraDeny: readonly string[] = []): ReplayClass | undefined => {
    const p = parseArgs(rest);
    return p && !gitFlagDenied(p, extraDeny) ? cls : undefined;
  };
  switch (sub) {
    case 'version':
    case 'help':
      return noneClass();
    case 'status': {
      const p = parseArgs(rest);
      // --ignored lists ignored files the tree walk skips: output could change unseen.
      return p && !gitFlagDenied(p) && !hasFlag(p, '--ignored') ? cls : undefined;
    }
    case 'diff':
      return plain(['--no-index']);
    case 'log':
    case 'show': {
      const p = parseArgs(rest, { shortValues: new Set(['O']) });
      return p && !gitFlagDenied(p) && !hasFlag(p, '-O') ? cls : undefined;
    }
    case 'branch': {
      const p = parseArgs(rest, {
        longValues: new Set([
          '--contains',
          '--merged',
          '--no-merged',
          '--sort',
          '--format',
          '--points-at',
          '--abbrev',
        ]),
      });
      if (!p || p.positionals.length > 0) return undefined; // a positional creates a branch
      const ok = flagSubset(
        p,
        new Set(['a', 'r', 'v', 'l']),
        new Set([
          '--all',
          '--remotes',
          '--verbose',
          '--list',
          '--show-current',
          '--contains',
          '--merged',
          '--no-merged',
          '--sort',
          '--format',
          '--points-at',
          '--abbrev',
          '--color',
          '--no-color',
          '--column',
          '--no-column',
        ]),
      );
      return ok ? cls : undefined;
    }
    case 'tag': {
      const p = parseArgs(rest, {
        shortValues: new Set(['n']),
        longValues: new Set([
          '--contains',
          '--merged',
          '--no-merged',
          '--sort',
          '--format',
          '--points-at',
        ]),
      });
      if (!p) return undefined;
      const ok = flagSubset(
        p,
        new Set(['l', 'n']),
        new Set([
          '--list',
          '--contains',
          '--merged',
          '--no-merged',
          '--sort',
          '--format',
          '--points-at',
          '--color',
          '--no-color',
          '--column',
          '--no-column',
        ]),
      );
      if (!ok) return undefined;
      // A positional without -l creates a tag; with -l it is a list pattern.
      return p.positionals.length === 0 || hasFlag(p, '-l', '--list') ? cls : undefined;
    }
    case 'ls-files': {
      const p = parseArgs(rest);
      return p && !gitFlagDenied(p) && !hasFlag(p, '-i', '--ignored') ? cls : undefined;
    }
    case 'cat-file': {
      const p = parseArgs(rest);
      return p &&
        !gitFlagDenied(p) &&
        !hasFlag(p, '--batch', '--batch-check', '--batch-all-objects')
        ? cls
        : undefined;
    }
    case 'reflog': {
      const first = rest[0]?.text;
      if (first === undefined || first === 'show' || first === 'exists') return plain();
      return undefined; // expire/delete mutate
    }
    case 'stash': {
      const first = rest[0]?.text;
      return first === 'list' || first === 'show' ? plain() : undefined;
    }
    case 'remote': {
      const p = parseArgs(rest);
      if (!p) return undefined;
      const first = p.positionals[0]?.text;
      if (first === undefined)
        return flagSubset(p, new Set(['v']), new Set(['--verbose'])) ? cls : undefined;
      return first === 'get-url' ? cls : undefined; // show contacts the remote; add/remove mutate
    }
    case 'config': {
      const p = parseArgs(rest, { longValues: new Set(['--type']) });
      if (!p || gitFlagDenied(p)) return undefined;
      const getFlags = [
        '--get',
        '--get-all',
        '--get-regexp',
        '--get-urlmatch',
        '--list',
        '-l',
        '--get-color',
        '--get-colorbool',
      ];
      if (!hasFlag(p, ...getFlags)) return undefined;
      const scope = new Set([
        ...getFlags,
        '--local',
        '--global',
        '--system',
        '--type',
        '--null',
        '-z',
        '--name-only',
        '--show-origin',
        '--show-scope',
        '--fixed-value',
        '--includes',
        '--no-includes',
      ]);
      return flagSubset(p, new Set(['l', 'z']), scope) ? cls : undefined;
    }
    case 'symbolic-ref': {
      const p = parseArgs(rest);
      if (!p || hasFlag(p, '-d', '-m', '--delete')) return undefined;
      return p.positionals.length <= 1 ? cls : undefined; // two positionals rewrite the ref
    }
    case 'worktree':
      return rest[0]?.text === 'list' ? plain() : undefined;
    case 'submodule':
      return rest[0]?.text === 'status' ? plain() : undefined;
    case 'rev-parse':
    case 'ls-tree':
    case 'describe':
    case 'blame':
    case 'shortlog':
    case 'grep':
    case 'rev-list':
    case 'name-rev':
    case 'merge-base':
    case 'diff-tree':
    case 'diff-index':
    case 'diff-files':
    case 'for-each-ref':
    case 'cherry':
    case 'count-objects':
      return plain();
    default:
      return undefined;
  }
}

function classifyNpm(prog: string, args: Token[]): ReplayClass | undefined {
  const sub = args[0]?.text;
  if (sub === 'ls' || sub === 'list') {
    const p = parseArgs(args.slice(1), {
      shortValues: new Set(['w']),
      longValues: new Set(['--depth', '--omit', '--include', '--workspace', '--loglevel']),
    });
    if (!p || dangerousFlag(p)) return undefined;
    if (hasFlag(p, '-g', '--global', '--prefix')) return undefined; // reads outside the repo
    return { ...EMPTY, npm: true };
  }
  if (prog === 'npm' && sub === 'pkg' && args[1]?.text === 'get') return treeClass();
  if (prog === 'npm' && sub === 'config' && (args[1]?.text === 'get' || args[1]?.text === 'list'))
    return treeClass({ npmConfig: true });
  return undefined;
}

function classifySegment(seg: Segment): ReplayClass | undefined {
  const argv = [...seg.argv];
  // Leading env assignments persist only for special builtins; strip them, then require an
  // allowlisted external program. A segment of only assignments mutates the session.
  while (argv.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]?.text ?? '')) argv.shift();
  const progTok = argv[0];
  if (!progTok) return undefined;
  const rawProg = progTok.text;
  if (rawProg.includes('/')) {
    if (!isAbsolute(rawProg)) return undefined; // ./script, bin/tool: arbitrary code
  }
  const prog = basename(rawProg);
  if (!/^[A-Za-z0-9._+-]+$/.test(prog)) return undefined;
  if (SESSION_MUTATING.has(prog)) return undefined;
  const args = argv.slice(1);

  // Version/help probes are read-only for any plain program name.
  const argTexts = args.map((t) => t.text);
  if (
    (argTexts.length === 1 &&
      ['--version', '-v', '-V', '--help', '-h'].includes(argTexts[0] ?? '')) ||
    argTexts[0] === 'help'
  )
    return noneClass();
  if (
    argTexts.length === 1 &&
    argTexts[0] === 'version' &&
    ['go', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'git'].includes(prog)
  )
    return noneClass();

  switch (prog) {
    case 'git':
      return classifyGit(args);
    case 'npm':
    case 'pnpm':
    case 'yarn':
      return classifyNpm(prog, args);
    case 'ls': {
      const p = parseArgs(args, {
        shortValues: new Set(['w', 'I']),
        longValues: new Set([
          '--color',
          '--sort',
          '--time-style',
          '--format',
          '--indicator-style',
          '--width',
          '--block-size',
          '--quoting-style',
          '--hide',
          '--ignore',
          '--time',
        ]),
      });
      if (!p || dangerousFlag(p)) return undefined;
      if (hasFlag(p, '-R', '--recursive')) return treeClass();
      if (p.positionals.some((t) => t.glob)) return treeClass();
      const paths = pathsOf(p);
      return filesClass(paths.length ? paths : ['.']);
    }
    case 'cat': {
      const p = parseArgs(args);
      return p && !dangerousFlag(p) ? fileArgsClass(p, seg) : undefined;
    }
    case 'head':
    case 'tail': {
      const p = parseArgs(args, {
        shortValues: new Set(['n', 'c']),
        longValues: new Set(['--lines', '--bytes']),
      });
      if (!p || dangerousFlag(p)) return undefined;
      if (prog === 'tail' && hasFlag(p, '-f', '--follow', '--retry', '--pid')) return undefined;
      return fileArgsClass(p, seg);
    }
    case 'wc': {
      const p = parseArgs(args);
      return p && !dangerousFlag(p) && !hasFlag(p, '--files0-from')
        ? fileArgsClass(p, seg)
        : undefined;
    }
    case 'grep':
    case 'egrep':
    case 'fgrep': {
      const p = parseArgs(args, {
        shortValues: new Set(['e', 'm', 'A', 'B', 'C', 'd']),
        shortPathValues: new Set(['f']),
        longValues: new Set([
          '--regexp',
          '--max-count',
          '--after-context',
          '--before-context',
          '--context',
          '--include',
          '--exclude',
          '--exclude-dir',
          '--binary-files',
          '--color',
          '--devices',
          '--directories',
          '--label',
        ]),
        longPathValues: new Set(['--file']),
      });
      if (!p || dangerousFlag(p)) return undefined;
      const hasPattern = hasFlag(p, '-e', '--regexp', '-f', '--file');
      const positionals = [...p.positionals];
      if (!hasPattern) {
        if (positionals.length === 0) return undefined; // no pattern
        positionals.shift(); // first positional is the pattern, not a path
      }
      if (hasFlag(p, '-r', '-R', '--recursive')) return treeClass();
      const filePaths = positionals.filter((t) => t.text !== '-');
      if (filePaths.some((t) => t.glob)) return treeClass();
      if (filePaths.length === 0) return seg.op === '|' ? noneClass() : undefined;
      return filesClass(filePaths.map((t) => t.text));
    }
    case 'sort': {
      const p = parseArgs(args, {
        shortValues: new Set(['k', 't', 'S', 'T']),
        longValues: new Set([
          '--key',
          '--field-separator',
          '--buffer-size',
          '--temporary-directory',
          '--parallel',
          '--sort',
        ]),
        longPathValues: new Set(['--random-source']),
      });
      if (!p || dangerousFlag(p) || hasFlag(p, '-o', '--output', '--compress-program'))
        return undefined;
      return fileArgsClass(p, seg);
    }
    case 'uniq': {
      const p = parseArgs(args, {
        shortValues: new Set(['f', 's', 'w']),
        longValues: new Set(['--skip-fields', '--skip-chars', '--check-chars']),
      });
      if (!p || dangerousFlag(p)) return undefined;
      if (pathsOf(p).length > 1) return undefined; // `uniq in out` writes out
      return fileArgsClass(p, seg);
    }
    case 'cut': {
      const p = parseArgs(args, {
        shortValues: new Set(['f', 'c', 'b', 'd']),
        longValues: new Set([
          '--fields',
          '--characters',
          '--bytes',
          '--delimiter',
          '--output-delimiter',
        ]),
      });
      return p && !dangerousFlag(p, new Set(['--output-delimiter']))
        ? fileArgsClass(p, seg)
        : undefined;
    }
    case 'tr':
      // Args are character sets; input is stdin only.
      return seg.op === '|' ? noneClass() : undefined;
    case 'tac':
    case 'rev': {
      const p = parseArgs(args);
      return p && !dangerousFlag(p) ? fileArgsClass(p, seg) : undefined;
    }
    case 'nl': {
      const p = parseArgs(args, { shortValues: new Set(['b', 'n', 'w', 's', 'v', 'i', 'l', 'd']) });
      return p && !dangerousFlag(p) ? fileArgsClass(p, seg) : undefined;
    }
    case 'jq': {
      const p = parseArgs(args, {
        shortPathValues: new Set(['f', 'L']),
        longValues: new Set(['--indent']),
        longPathValues: new Set(['--from-file']),
      });
      if (!p) return undefined;
      // --arg/--argjson/--rawfile/--slurpfile take two values; parseArgs consumed one.
      // Re-scan raw args for the pair-valued flags to collect file deps and skip values.
      const paths: string[] = [];
      const rest: Token[] = [];
      for (let i = 0; i < args.length; i++) {
        const t = args[i]?.text ?? '';
        if (t === '--arg' || t === '--argjson') i += 2;
        else if (t === '--rawfile' || t === '--slurpfile') {
          const f = args[i + 2]?.text;
          if (f === undefined) return undefined;
          paths.push(f);
          i += 2;
        } else rest.push(args[i] as Token);
      }
      const p2 = parseArgs(rest, {
        shortPathValues: new Set(['f', 'L']),
        longValues: new Set(['--indent']),
        longPathValues: new Set(['--from-file']),
      });
      if (!p2) return undefined;
      const positionals = [...p2.positionals];
      const hasFilterFile = hasFlag(p2, '-f', '--from-file');
      if (!hasFilterFile) {
        if (positionals.length === 0) return undefined; // no filter
        positionals.shift(); // filter expression
      }
      paths.push(...positionals.filter((t) => t.text !== '-').map((t) => t.text));
      if (positionals.some((t) => t.glob)) return treeClass();
      if (paths.length === 0)
        return seg.op === '|' || hasFlag(p2, '-n', '--null-input') ? noneClass() : undefined;
      return filesClass(paths);
    }
    case 'find': {
      const banned = [
        '-exec',
        '-execdir',
        '-ok',
        '-okdir',
        '-delete',
        '-fprint',
        '-fprintf',
        '-fls',
      ];
      if (args.some((t) => banned.includes(t.text))) return undefined;
      return treeClass();
    }
    case 'du': {
      const p = parseArgs(args, {
        shortValues: new Set(['d']),
        longValues: new Set([
          '--max-depth',
          '--threshold',
          '--block-size',
          '--exclude',
          '--time-style',
          '--time',
        ]),
      });
      if (!p || dangerousFlag(p) || hasFlag(p, '--files0-from')) return undefined;
      // Sizes inside skipped dirs are only tripwired by install markers; a direct du of one
      // could go stale on a manual edit inside it. Run those live.
      const direct = pathsOf(p).some((x) => {
        const first = x.replace(/^\.\//, '').split('/')[0];
        return first === 'node_modules' || first === '.venv';
      });
      return direct ? undefined : treeClass({ installMarkers: true });
    }
    case 'file': {
      const p = parseArgs(args, { shortValues: new Set(['e', 'm', 'F', 'P']) });
      if (!p || dangerousFlag(p) || hasFlag(p, '-f', '--files-from', '-C', '--compile'))
        return undefined;
      return fileArgsClass(p, seg);
    }
    case 'stat': {
      const p = parseArgs(args, {
        shortValues: new Set(['c']),
        longValues: new Set(['--format', '--printf']),
      });
      if (!p || dangerousFlag(p) || hasFlag(p, '-f', '--file-system')) return undefined;
      return fileArgsClass(p, seg);
    }
    case 'md5sum':
    case 'sha1sum':
    case 'sha256sum':
    case 'sha512sum':
    case 'shasum':
    case 'cksum':
    case 'strings':
    case 'od':
    case 'hexdump':
    case 'realpath':
    case 'readlink': {
      const p = parseArgs(args, { shortValues: new Set(['a', 'w', 'n', 't', 'A', 'j', 'N']) });
      return p && !dangerousFlag(p) ? fileArgsClass(p, seg) : undefined;
    }
    case 'base64': {
      const p = parseArgs(args, { shortValues: new Set(['w']) });
      return p && !dangerousFlag(p) && !hasFlag(p, '-o', '--output')
        ? fileArgsClass(p, seg)
        : undefined;
    }
    case 'xxd': {
      const p = parseArgs(args, { shortValues: new Set(['c', 'g', 'l', 's', 'o', 'R']) });
      return p && !dangerousFlag(p) ? fileArgsClass(p, seg) : undefined;
    }
    case 'diff':
    case 'cmp': {
      const p = parseArgs(args, {
        shortValues: new Set(['U', 'x', 'D', 'I', 'n']),
        longValues: new Set([
          '--unified',
          '--exclude',
          '--ifdef',
          '--label',
          '--ignore-matching-lines',
          '--horizon-lines',
          '--width',
          '--tabsize',
          '--color',
          '--palette',
        ]),
        shortPathValues: new Set(['X']),
        longPathValues: new Set(['--from-file', '--to-file', '--exclude-from']),
      });
      return p && !dangerousFlag(p) ? fileArgsClass(p, seg) : undefined;
    }
    case 'pwd':
    case 'whoami':
    case 'hostname':
    case 'id':
    case 'uname':
    case 'basename':
    case 'dirname':
    case 'seq':
    case 'expr':
    case 'echo':
    case 'printf':
    case 'true':
    case 'false':
      return noneClass();
    case 'which': {
      const p = parseArgs(args);
      return p && p.positionals.length > 0 ? noneClass() : undefined;
    }
    case 'type': {
      const p = parseArgs(args);
      return p && p.positionals.length > 0 ? noneClass() : undefined;
    }
    case 'test':
    case '[':
      return treeClass(); // file tests observe the tree
    default:
      return undefined;
  }
}

/**
 * Classify a command as replayable read-only, or undefined when it must run live. Every
 * segment of a chain/pipe must classify; classes combine (tree dominates, paths union).
 */
export function classifyReadOnly(command: string): ReplayClass | undefined {
  const segments = tokenize(command);
  if (!segments) return undefined;
  const combined: ReplayClass = { ...EMPTY, paths: [] };
  for (const seg of segments) {
    const cls = classifySegment(seg);
    if (!cls) return undefined;
    combined.tree ||= cls.tree;
    combined.npm ||= cls.npm;
    combined.gitConfig ||= cls.gitConfig;
    combined.npmConfig ||= cls.npmConfig;
    combined.installMarkers ||= cls.installMarkers;
    combined.paths.push(...cls.paths);
  }
  return combined;
}

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

const MAX_TREE_ENTRIES = 8_000;
const MAX_LISTING_ENTRIES = 5_000;
const MAX_NPM_PACKAGES = 3_000;
/** Dirs the tree walk skips: .git is curated separately; the others are install state. */
const TREE_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv']);

type StatLine = string | undefined;

async function statLine(abs: string, follow: boolean): Promise<StatLine> {
  try {
    const s = follow ? await stat(abs, { bigint: true }) : await lstat(abs, { bigint: true });
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${s.mode}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined;
  }
}

const hashLines = (lines: string[]): string =>
  createHash('sha256').update(lines.sort().join('\n')).digest('hex');

/** Resolve the real git dir (linked worktrees keep a `.git` file pointing at it). */
async function gitDirs(root: string): Promise<{ gitDir: string; commonDir: string } | undefined> {
  const dotGit = join(root, '.git');
  try {
    const s = await stat(dotGit);
    if (s.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    const text = await readFile(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    if (!m?.[1]) return undefined;
    const gitDir = resolve(root, m[1].trim());
    let commonDir = gitDir;
    try {
      const common = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
      if (common) commonDir = resolve(gitDir, common);
    } catch {
      // No commondir file: gitDir is the common dir.
    }
    return { gitDir, commonDir };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { gitDir: dotGit, commonDir: dotGit }
      : undefined;
  }
}

/** Stat lines for the .git state git output can observe (index, HEAD, refs, reflogs). */
async function gitStateLines(root: string): Promise<string[] | undefined> {
  const dirs = await gitDirs(root);
  if (!dirs) return undefined;
  const { gitDir, commonDir } = dirs;
  const lines: string[] = [];
  const add = async (label: string, abs: string): Promise<boolean> => {
    const line = await statLine(abs, false);
    if (line === undefined) return false;
    lines.push(`${label}=${line}`);
    return true;
  };
  // The index is fingerprinted by content, not stat: `git status` itself rewrites the index
  // on racily-clean entries (identical bytes, new inode/mtime), so a stat line would
  // self-invalidate every replay. Content changes exactly when staged state changes; the
  // stat-cache fields inside it mirror file stats the tree walk already fingerprints.
  const indexAbs = join(gitDir, 'index');
  try {
    const bytes = await readFile(indexAbs);
    lines.push(
      bytes.length <= 64 * 1024 * 1024
        ? `git:index=sha256:${createHash('sha256').update(bytes).digest('hex')}`
        : `git:index=stat:${await statLine(indexAbs, false)}`,
    );
    if (lines[lines.length - 1]?.endsWith('undefined')) return undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    lines.push('git:index=missing');
  }
  // Per-worktree state lives in gitDir; shared state (refs, config, objects metadata) in commonDir.
  for (const f of [
    'HEAD',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REBASE_HEAD',
    'BISECT_LOG',
    'FETCH_HEAD',
    'ORIG_HEAD',
  ])
    if (!(await add(`git:${f}`, join(gitDir, f)))) return undefined;
  for (const f of ['config', 'packed-refs', 'FETCH_HEAD', 'ORIG_HEAD'])
    if (!(await add(`git-common:${f}`, join(commonDir, f)))) return undefined;
  const walkRefs = async (base: string, label: string): Promise<boolean> => {
    let entries: string[];
    try {
      entries = await readdir(base, { recursive: true });
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (entries.length > MAX_TREE_ENTRIES) return false;
    for (const rel of entries) {
      const abs = join(base, rel);
      const s = await lstat(abs).catch(() => undefined);
      if (s?.isFile() && !(await add(`${label}:${rel}`, abs))) return false;
    }
    return true;
  };
  if (!(await walkRefs(join(commonDir, 'refs'), 'ref'))) return undefined;
  if (!(await walkRefs(join(gitDir, 'logs'), 'log'))) return undefined;
  if (commonDir !== gitDir && !(await walkRefs(join(commonDir, 'logs'), 'common-log')))
    return undefined;
  return lines;
}

/**
 * Stat fingerprint of the repo tree: every file/dir outside the skip set (size+mtime+ctime+
 * inode+mode at ns precision), plus curated .git state. Undefined when the tree exceeds the
 * entry bound or cannot be read — replay disables itself rather than guess.
 */
export async function treeFingerprint(root: string): Promise<string | undefined> {
  const paths: string[] = [];
  const visit = async (dir: string, rel: string): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (TREE_SKIP_DIRS.has(e.name)) continue;
        paths.push(r);
        if (paths.length > MAX_TREE_ENTRIES) return false;
        if (!(await visit(join(dir, e.name), r))) return false;
      } else {
        paths.push(r);
        if (paths.length > MAX_TREE_ENTRIES) return false;
      }
    }
    return true;
  };
  if (!(await visit(root, ''))) return undefined;
  const lines: string[] = [];
  for (let i = 0; i < paths.length; i += 256) {
    const chunk = paths.slice(i, i + 256);
    const stats = await Promise.all(chunk.map((r) => statLine(join(root, r), false)));
    for (let j = 0; j < chunk.length; j++) {
      const line = stats[j];
      if (line === undefined) return undefined;
      lines.push(`${chunk[j]}=${line}`);
    }
  }
  const git = await gitStateLines(root);
  if (!git) return undefined;
  return hashLines([...lines, ...git]);
}

/** Fingerprint of explicit paths: files by stat+lstat, dirs by their entry listing. */
export async function filesFingerprint(absPaths: readonly string[]): Promise<string | undefined> {
  const lines: string[] = [];
  for (const abs of absPaths) {
    if (/^\/(dev|proc|sys)\//.test(abs)) return undefined; // special filesystems: stats lie
    const lst = await lstat(abs, { bigint: true }).catch((err: unknown) =>
      (err as NodeJS.ErrnoException).code === 'ENOENT' ? ('missing' as const) : undefined,
    );
    if (lst === undefined) return undefined;
    if (lst === 'missing') {
      lines.push(`${abs}=missing`);
      continue;
    }
    if (lst.isDirectory()) {
      let entries;
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch {
        return undefined;
      }
      if (entries.length > MAX_LISTING_ENTRIES) return undefined;
      lines.push(`${abs}/=${lst.size}:${lst.mtimeNs}:${lst.ctimeNs}:${lst.ino}:${lst.mode}`);
      const stats = await Promise.all(entries.map((e) => statLine(join(abs, e.name), false)));
      for (let j = 0; j < entries.length; j++) {
        const line = stats[j];
        if (line === undefined) return undefined;
        lines.push(`${abs}/${entries[j]?.name}=${line}`);
      }
      continue;
    }
    if (!lst.isFile() && !lst.isSymbolicLink()) return undefined; // fifo/socket/device
    const followed = await statLine(abs, true);
    if (followed === undefined) return undefined;
    lines.push(
      `${abs}=${lst.size}:${lst.mtimeNs}:${lst.ctimeNs}:${lst.ino}:${lst.mode}|${followed}`,
    );
  }
  return hashLines(lines);
}

const NPM_MARKERS = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'node_modules/.package-lock.json',
  'node_modules/.modules.yaml',
];

/**
 * Fingerprint of npm/pnpm install state at `cwd`: lockfiles + install markers (the tripwire
 * for installs) plus every top-level package's package.json stat (what `npm ls` reads).
 */
export async function npmFingerprint(cwd: string): Promise<string | undefined> {
  const lines: string[] = [];
  for (const f of NPM_MARKERS) {
    const line = await statLine(join(cwd, f), true);
    if (line === undefined) return undefined;
    lines.push(`${f}=${line}`);
  }
  const nm = join(cwd, 'node_modules');
  let entries;
  try {
    entries = await readdir(nm, { withFileTypes: true });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? hashLines(lines) : undefined;
  }
  const pkgs: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith('@') && e.isDirectory()) {
      const scoped = await readdir(join(nm, e.name)).catch(() => undefined);
      if (!scoped) return undefined;
      for (const s of scoped) pkgs.push(`${e.name}/${s}`);
    } else if (e.isDirectory() || e.isSymbolicLink()) pkgs.push(e.name);
  }
  if (pkgs.length > MAX_NPM_PACKAGES) return undefined;
  const stats = await Promise.all(
    pkgs.map(async (p) => {
      const pkgJson = await statLine(join(nm, p, 'package.json'), true);
      const self = await statLine(join(nm, p), false);
      return pkgJson === undefined || self === undefined ? undefined : `${p}=${self}|${pkgJson}`;
    }),
  );
  for (const s of stats) {
    if (s === undefined) return undefined;
    lines.push(s);
  }
  return hashLines(lines);
}

/** Stat lines for user-level config files a command class reads (git/npm config). */
export async function homeConfigFingerprint(
  cls: ReplayClass,
  env: Record<string, string>,
): Promise<string | undefined> {
  const files: string[] = [];
  const home = env.HOME;
  if (cls.gitConfig) {
    if (home) files.push(join(home, '.gitconfig'));
    const xdg = env.XDG_CONFIG_HOME ?? (home ? join(home, '.config') : undefined);
    if (xdg) files.push(join(xdg, 'git', 'config'));
    if (env.GIT_CONFIG_GLOBAL) files.push(env.GIT_CONFIG_GLOBAL);
    if (env.GIT_CONFIG_SYSTEM) files.push(env.GIT_CONFIG_SYSTEM);
  }
  if (cls.npmConfig) {
    if (env.NPM_CONFIG_USERCONFIG) files.push(env.NPM_CONFIG_USERCONFIG);
    else if (home) files.push(join(home, '.npmrc'));
  }
  if (cls.installMarkers)
    files.push('node_modules/.package-lock.json', 'node_modules/.modules.yaml');
  if (files.length === 0) return '';
  const lines: string[] = [];
  for (const f of files) {
    const line = await statLine(f, true);
    if (line === undefined) return undefined;
    lines.push(`${f}=${line}`);
  }
  return hashLines(lines);
}

/**
 * The full fingerprint for a classified command, or undefined when replay must not engage
 * (bound exceeded, unreadable path, special file). `resolvePath` maps a raw path arg to an
 * absolute path against the session cwd; install-marker extras resolve against the repo root.
 */
export async function replayFingerprint(
  cls: ReplayClass,
  root: string,
  cwd: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  const parts: string[] = [];
  if (cls.tree) {
    const t = await treeFingerprint(root);
    if (t === undefined) return undefined;
    parts.push(`tree:${t}`);
  }
  if (cls.npm) {
    const n = await npmFingerprint(cwd);
    if (n === undefined) return undefined;
    parts.push(`npm:${n}`);
  }
  if (cls.paths.length > 0) {
    const abs = cls.paths.map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));
    const f = await filesFingerprint(abs);
    if (f === undefined) return undefined;
    parts.push(`files:${f}`);
  }
  const home = await homeConfigFingerprint({ ...cls, installMarkers: false }, env);
  if (home === undefined) return undefined;
  if (home) parts.push(`home:${home}`);
  if (cls.installMarkers) {
    const lines: string[] = [];
    for (const f of ['node_modules/.package-lock.json', 'node_modules/.modules.yaml']) {
      const line = await statLine(join(root, f), true);
      if (line === undefined) return undefined;
      lines.push(`${f}=${line}`);
    }
    parts.push(`markers:${hashLines(lines)}`);
  }
  return parts.length ? hashLines(parts) : 'session';
}

// ---------------------------------------------------------------------------
// Cache + per-run state
// ---------------------------------------------------------------------------

export interface CachedBashResult {
  /** Rendered result body (post-trim), exactly as the live run returned it. */
  body: string;
  /** Log id of the live run that produced the body (read_log still pages it). */
  logId: string;
  /** Session cwd the command ran in. */
  cwd: string;
}

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_CHARS = 256_000;

export class BashReplayCache {
  readonly #entries = new Map<string, CachedBashResult>();
  #chars = 0;
  #hits = 0;
  #misses = 0;
  #stores = 0;
  #evictions = 0;

  get(key: string): CachedBashResult | undefined {
    const hit = this.#entries.get(key);
    if (!hit) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    this.#entries.delete(key); // LRU: refresh recency
    this.#entries.set(key, hit);
    return hit;
  }

  set(key: string, value: CachedBashResult): void {
    if (value.body.length > MAX_CACHE_CHARS) return;
    const prior = this.#entries.get(key);
    if (prior) {
      this.#chars -= prior.body.length;
      this.#entries.delete(key);
    }
    this.#entries.set(key, value);
    this.#chars += value.body.length;
    this.#stores++;
    while (this.#entries.size > MAX_CACHE_ENTRIES || this.#chars > MAX_CACHE_CHARS) {
      const oldest = this.#entries.entries().next().value;
      if (!oldest) break;
      this.#entries.delete(oldest[0]);
      this.#chars -= oldest[1].body.length;
      this.#evictions++;
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#chars = 0;
  }

  stats(): {
    hits: number;
    misses: number;
    stores: number;
    evictions: number;
    entries: number;
    chars: number;
  } {
    return {
      hits: this.#hits,
      misses: this.#misses,
      stores: this.#stores,
      evictions: this.#evictions,
      entries: this.#entries.size,
      chars: this.#chars,
    };
  }
}

export interface BashSessionReplay {
  /** Last cwd a live result reported for this session; undefined until one does. */
  cwd?: string;
  /** Bumped by any non-replayable command: session state the fingerprint cannot see changed. */
  epoch: number;
}

export interface BashReplayState {
  cache: BashReplayCache;
  sessions: Map<string, BashSessionReplay>;
  /** Live executor invocations (replays excluded); the quantitative test invariant. */
  executions: number;
}

export function createBashReplayState(): BashReplayState {
  return { cache: new BashReplayCache(), sessions: new Map(), executions: 0 };
}

/** Lazily create the replay state on a tool context (scoped to the run, like `reads`). */
export function bashReplayState(ctx: { bashReplay?: BashReplayState }): BashReplayState {
  ctx.bashReplay ??= createBashReplayState();
  return ctx.bashReplay;
}

export function sessionReplay(state: BashReplayState, session: string): BashSessionReplay {
  let s = state.sessions.get(session);
  if (!s) {
    s = { epoch: 0 };
    state.sessions.set(session, s);
  }
  return s;
}

/** Stable hash of the env a command runs with (session exports are epoch-guarded instead). */
export function envHash(env: Record<string, string>): string {
  const lines = Object.entries(env)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export function replayKey(parts: {
  root: string;
  session: string;
  epoch: number;
  cwd: string;
  env: string;
  command: string;
  fingerprint: string;
}): string {
  return createHash('sha256')
    .update(
      [
        parts.root,
        parts.session,
        String(parts.epoch),
        parts.cwd,
        parts.env,
        parts.command,
        parts.fingerprint,
      ].join('\0'),
    )
    .digest('hex');
}
