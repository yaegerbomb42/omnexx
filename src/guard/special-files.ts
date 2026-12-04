import { basename } from 'node:path';

/**
 * Tool-layer denial for commands that create special files (FIFOs, device nodes).
 *
 * A FIFO with no writer wedges any later reader — including this agent's own read tool —
 * so creating one is refused at the bash tool even though `checkCommand`
 * (src/security/command-policy.ts) does not yet list these commands. The segment and
 * wrapper handling mirrors command-policy's parser (env/nice/timeout unwrapping, leading
 * assignments, quote-aware operator splitting) so the guard sees the same effective
 * command the policy saw.
 *
 * Coordinator wiring (the authoritative fix, owned by src/security): add two entries to
 * `ALWAYS_DENY` in src/security/command-policy.ts —
 *   mkfifo: 'creating FIFOs can wedge readers',
 *   mknod: 'creating device or FIFO nodes',
 * checkCommand then denies them on every path (including direct checkCommand callers,
 * which is what the chaos test `mkfifo is denied by command policy` exercises), and this
 * guard becomes redundant defense in depth.
 */

const CREATORS = new Set(['mkfifo', 'mknod']);
const WRAPPERS = new Set(['time', 'nohup', 'command', 'builtin', 'stdbuf']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

export interface SpecialFileDenial {
  rule: 'special-file';
  reason: string;
}

/** Split a command line into simple-command segments on shell operators, respecting quotes. */
function segments(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? '';
    if (quote) {
      // Command substitution still runs inside double quotes; single quotes suppress it.
      if (quote === '"' && (command.slice(i, i + 2) === '$(' || ch === '`')) {
        out.push(cur);
        cur = '';
        quote = undefined;
        if (ch === '$') i++;
        continue;
      }
      cur += ch;
      if (ch === quote && command[i - 1] !== '\\') quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\') {
      cur += ch + (command[i + 1] ?? '');
      i++;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '|&' || two === ';;' || two === '$(') {
      out.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '(' ||
      ch === ')' ||
      ch === '\n' ||
      ch === '`'
    ) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** Whitespace-split one segment, keeping quoted runs together and dropping the quotes. */
function words(segment: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] ?? '';
    if (quote) {
      if (ch === quote && segment[i - 1] !== '\\') quote = undefined;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\') {
      cur += segment[i + 1] ?? '';
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (cur) out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** Skip flag tokens; flags named in `withArg` also consume the following token. */
function skipFlags(argv: string[], withArg: ReadonlySet<string>): string[] {
  let rest = argv;
  while (rest.length && (rest[0] ?? '').startsWith('-')) {
    const a = rest[0] ?? '';
    rest = withArg.has(a) ? rest.slice(2) : rest.slice(1);
  }
  return rest;
}

function stripAssignments(argv: string[]): string[] {
  let rest = argv;
  while (rest.length && ASSIGNMENT.test(rest[0] ?? '')) rest = rest.slice(1);
  return rest;
}

/** The effective command name of one segment, looking through assignments and wrappers. */
function effectiveHead(segment: string): string {
  let argv = stripAssignments(words(segment));
  for (;;) {
    const head = basename(argv[0] ?? '');
    if (head === 'env') {
      argv = stripAssignments(
        skipFlags(argv.slice(1), new Set(['-u', '--unset', '-C', '--chdir'])),
      );
      continue;
    }
    if (head === 'nice') {
      argv = stripAssignments(skipFlags(argv.slice(1), new Set(['-n', '--adjustment'])));
      continue;
    }
    if (head === 'timeout') {
      argv = skipFlags(argv.slice(1), new Set(['-s', '--signal', '-k', '--kill-after']));
      if (/^\d/.test(argv[0] ?? '')) argv = argv.slice(1);
      argv = stripAssignments(argv);
      continue;
    }
    if (WRAPPERS.has(head)) {
      argv = stripAssignments(skipFlags(argv.slice(1), new Set()));
      continue;
    }
    return head;
  }
}

/**
 * A denial when any segment of `command` effectively runs mkfifo or mknod, else undefined.
 * Shaped like a command-policy verdict so the bash tool can fold it into its existing
 * refuse/ask flow.
 */
export function denySpecialFileCreation(command: string): SpecialFileDenial | undefined {
  for (const segment of segments(command)) {
    const head = effectiveHead(segment);
    if (CREATORS.has(head)) {
      return {
        rule: 'special-file',
        reason: `${head} creates special files (FIFOs/devices) that can wedge readers; use a regular file instead`,
      };
    }
  }
  return undefined;
}
