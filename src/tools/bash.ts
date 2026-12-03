import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { z } from 'zod';
import { pickHighPort } from '../core/port.js';
import { parseDuration } from '../config/duration.js';
import { runShell, type SessionName } from '../core/exec.js';
import { checkCommand } from '../security/command-policy.js';
import { buildDigest } from './build-digest.js';
import { diffDigest } from './diff-digest.js';
import {
  describeSignal,
  renderSignalGroup,
  scanSignalLines,
  type RescueResult,
} from './middle-rescue.js';
import { cleanOutputLine, foldOutputNoise } from './output-compress.js';
import { installDigest } from './install-digest.js';
import { testSummary } from './output-summary.js';
import { diagnosticDigest } from './diagnostic-digest.js';
import { testDigest } from './test-digest.js';
import {
  bumpEpoch,
  bumpMutSeq,
  clearSession,
  editedFingerprint,
  getLastCwd,
  getLease,
  getMutSeq,
  hashText,
  isLeaseableCommand,
  isStrictFileRead,
  leasePointer,
  MIN_LEASE_CHARS,
  mutatesSessionEnv,
  normalizeCommand,
  setLastCwd,
  setLease,
  treeHash,
  type BashLeaseEntry,
} from './bash-lease.js';
import { fail, ok, type Tool } from './types.js';
import { trackerFor, withHint } from '../guard/stagnation.js';

export const HEAD_LINES = 12;
export const TAIL_LINES = 20;
/** A command result never puts more than this into the conversation (~1.5k tokens). */
export const MAX_OUTPUT_CHARS = 6_000;

/** Longer lines (minified bundles, base64, one-line JSON) are clipped; read_log has them whole. */
export const MAX_LINE_CHARS = 500;

const clipLine = (l: string): string =>
  l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}… [${l.length} chars]` : l;

/**
 * Lean by default (plan §4.4): the test outcome first when the output is a test run, then the
 * first HEAD_LINES and last TAIL_LINES lines plus signal lines rescued from the omitted middle
 * (see middle-rescue.ts), within MAX_OUTPUT_CHARS. Deterministic, costs no tokens; the full
 * output stays readable through read_log.
 *
 * `output` is the folded text (foldOutputNoise) that head/tail render from. When `rawOutput`
 * is given, the rescue scan runs on the raw lines instead: folding pre-collapses some signal
 * (e.g. compiler errors past the third), and raw line numbers match read_log paging exactly.
 */
export function trimOutput(output: string, logId: string, rawOutput?: string): string {
  const lines = output.replace(/\s+$/, '').split('\n').map(clipLine);
  const summary = testSummary(output);
  const lead = summary ? [`tests: ${summary}`] : [];
  if (lines.length <= HEAD_LINES + TAIL_LINES && output.length <= MAX_OUTPUT_CHARS)
    return [...(summary && lines.length > 10 ? lead : []), ...lines].join('\n');
  const head = lines.slice(0, HEAD_LINES);
  const tail = lines.slice(-TAIL_LINES);
  const middle = lines.slice(HEAD_LINES, -TAIL_LINES);

  const visible = new Set(
    [...head, ...tail].map((l) => l.trim().replace(/\s+/g, ' ').toLowerCase()),
  );
  const rawLines = rawOutput === undefined ? undefined : splitRawLines(rawOutput);
  const useRaw = rawLines !== undefined && rawLines.length > HEAD_LINES + TAIL_LINES;
  const scanLines = useRaw ? rawLines.slice(HEAD_LINES, -TAIL_LINES) : middle;
  const rescue = scanSignalLines(scanLines, HEAD_LINES + 1, visible, cleanOutputLine);
  return assemble(lead, head, middle.length, rescue, tail, logId);
}

/** Raw log lines in read_log coordinates: split on \n, one trailing empty line dropped. */
function splitRawLines(raw: string): string[] {
  const lines = raw.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/**
 * Join the trimmed parts within MAX_OUTPUT_CHARS. Overflow sheds tail lines first (from the
 * head side of the tail, keeping the final lines), then head lines, then the weakest rescued
 * lines — rescued signal is never sliced away by a raw character cut. The result is always
 * within the cap, marker included.
 */
function assemble(
  lead: string[],
  head: string[],
  middleLength: number,
  rescue: RescueResult,
  tail: string[],
  logId: string,
): string {
  const keptHead = [...head];
  const keptTail = [...tail];
  const keptGroups = [...rescue.shown];
  const build = (): string => {
    // The note is rebuilt from what survives, so every count stays exact under cap pressure.
    const omitted = middleLength - keptGroups.length;
    const note =
      rescue.total === 0
        ? `… ${String(omitted)} lines omitted (read_log id="${logId}" to page through them)`
        : `… ${String(omitted)} lines omitted (read_log id="${logId}" to page through them); ` +
          `${String(rescue.total)} signal lines in omitted region (${describeSignal(rescue.byCategory)}), ` +
          `showing ${String(keptGroups.length)}:`;
    const rescueLines = keptGroups.map(renderSignalGroup);
    const represented = keptGroups.reduce((sum, g) => sum + g.count, 0);
    const more = rescue.total - represented;
    if (more > 0) rescueLines.push(`+${String(more)} more signal lines in log`);
    return [...lead, ...keptHead, note, ...rescueLines, '…', ...keptTail].join('\n');
  };
  while (build().length > MAX_OUTPUT_CHARS && keptTail.length > 1) keptTail.shift();
  while (build().length > MAX_OUTPUT_CHARS && keptHead.length > 1) keptHead.pop();
  // Drop rescued groups weakest-first (highest tier, then latest line), keeping at least one;
  // the "+N more" line is recomputed from what remains, so counts stay exact.
  while (build().length > MAX_OUTPUT_CHARS && keptGroups.length > 1) {
    let weakest = 0;
    keptGroups.forEach((g, i) => {
      const w = keptGroups[weakest];
      if (w && (g.tier > w.tier || (g.tier === w.tier && g.lineNo > w.lineNo))) weakest = i;
    });
    keptGroups.splice(weakest, 1);
  }
  let text = build();
  if (text.length > MAX_OUTPUT_CHARS) {
    const marker = `\n… [cut at ${String(MAX_OUTPUT_CHARS)} chars; read_log id="${logId}"]`;
    text = `${text.slice(0, MAX_OUTPUT_CHARS - marker.length)}${marker}`;
  }
  return text;
}

/** `cmd <<'EOF'` … `EOF` (also <<-, unquoted or "quoted" tags), the whole command. */
const HEREDOC =
  /^([^\n]*?)\s*<<(-?)\s*(['"]?)([A-Za-z_]\w*)\3[ \t]*\n([\s\S]*?)\n?[ \t]*\4[ \t]*\n?$/;

/**
 * Models write `python3 - <<'EOF' … EOF`; the policy refuses `<<` (its body would parse as shell
 * words). The body becomes the command's stdin and only the command line is checked.
 */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);

export function splitHeredoc(command: string): { command: string; stdin: string } | undefined {
  const m = HEREDOC.exec(command);
  if (!m?.[1]) return undefined;
  const body = m[5] ?? '';
  const stdin = m[2] === '-' ? body.replace(/^\t+/gm, '') : body;
  return { command: m[1].trim(), stdin: stdin ? `${stdin}\n` : '' };
}

const SESSION_NAMES = ['main', 'test', 'repl'] as const;

const schema = z.strictObject({
  command: z.string().min(1).describe('Shell command'),
  timeout: z.string().optional().describe('Default 2m, max 10m; a bare number is ms'),
  session: z.enum(SESSION_NAMES).optional().describe('Session name (default "main")'),
  reset_session: z
    .boolean()
    .optional()
    .describe('Reset the session to a clean repo-root shell first'),
  fresh: z.boolean().optional().describe('Bypass the read-only lease; always execute'),
});

const DEV_SERVER_PEEK_MS = 20_000;
/**
 * A command without its own timeout gets this much, not the run's whole command cap (30 min):
 * a stray `find /` once held a cycle for 7 minutes. Longer builds and suites pass `timeout`.
 */
export const DEFAULT_BASH_TIMEOUT_MS = 2 * 60_000;
/**
 * The most a command may ask for. The run's command cap (30 min) is for gates; an agent's own
 * command that needs longer is hung (bench hard10 task-04 sat 26 minutes on a script it gave "30m").
 */
export const MAX_BASH_TIMEOUT_MS = 10 * 60_000;
const DEV_SERVERS: readonly RegExp[] = [
  /\b(?:npm|pnpm|yarn|bun) (?:run )?(?:dev|start|serve|preview|watch)\b/,
  /\bvite(?: dev| serve| preview)?(?:$|[\s&;])/,
  /\bnext (?:dev|start)\b/,
  /\b(?:nodemon|http-server|live-server)\b/,
  /\b(?:webpack serve|astro dev|remix dev)\b/,
];

/** A command that starts a long-running dev server (not a build or a test run). */
export function isDevServer(command: string): boolean {
  if (/\b(build|test|lint|typecheck)\b/.test(command) && !/(&&|;)/.test(command)) return false;
  const flat = command.replace(/\s+/g, ' ');
  return DEV_SERVERS.some((re) => re.test(flat));
}

/** Auto-route obvious test suites to the `test` session when `session` is not explicitly passed. */
function inferSession(command: string, explicit?: SessionName): SessionName {
  if (explicit) return explicit;
  if (
    /^\s*(?:pytest|vitest|jest|cargo test|go test|npm test|pnpm test|yarn test|bun test)\b/.test(
      command,
    )
  ) {
    return 'test';
  }
  return 'main';
}

/** "Missing script" from npm: name the scripts that do exist, in the folder the command ran in. */
export async function missingScriptHint(
  output: string,
  command: string,
  root: string,
  activeCwd?: string,
): Promise<string> {
  if (!/Missing script:/i.test(output)) return '';
  const dir =
    /(?:^|&&|;)\s*cd\s+([^\s&;|]+)/.exec(command)?.[1] ??
    (activeCwd ? relative(root, activeCwd) || '.' : '.');
  // Only folders inside the repo.
  if (dir.startsWith('/') || dir.startsWith('~') || dir.split('/').includes('..')) return '';
  try {
    const pkg = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const names = Object.keys(pkg.scripts ?? {});
    return names.length
      ? `\n[scripts in ${dir}/package.json: ${names.join(', ')}]`
      : `\n[${dir}/package.json has no scripts]`;
  } catch {
    return '';
  }
}

/** A missing binary or path: point at the package scripts, which are how this repo is run. */
export async function shellHint(output: string, root: string): Promise<string> {
  if (!/command not found|No such file or directory/i.test(output)) return '';
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    const tips = [
      scripts.test ? 'tests run with `npm test`' : '',
      scripts.lint ? 'lint runs with `npm run lint`' : '',
      scripts.build ? 'the build is `npm run build`' : '',
    ].filter(Boolean);
    return tips.length ? `\n[${tips.join('; ')}]` : '';
  } catch {
    return '';
  }
}

function commandStatus(
  r: { timedOut: boolean; exitCode: number; cwd?: string },
  timeoutMs: number,
  peeked: boolean,
  sessionName: string,
  repoRoot: string,
): string {
  const secs = Math.round(timeoutMs / 1000);
  let isSameDir = false;
  if (r.cwd) {
    if (r.cwd === repoRoot) {
      isSameDir = true;
    } else {
      try {
        isSameDir = realpathSync(r.cwd) === realpathSync(repoRoot);
      } catch {
        isSameDir = false;
      }
    }
  }
  const relCwd = r.cwd && !isSameDir ? ` cwd=${relative(repoRoot, r.cwd) || '.'}` : '';
  const hasCustomSession = sessionName !== 'main' || Boolean(relCwd);
  const sessTag = hasCustomSession ? ` (${sessionName}${relCwd})` : '';
  if (peeked)
    return `dev server still running after ${secs}s; stopped by the harness (it started)${sessTag}`;
  if (r.timedOut)
    return `timed out after ${secs}s${sessTag}; if it needs longer, run it again with a larger timeout (e.g. "10m")`;
  return `exit ${String(r.exitCode)}${sessTag}`;
}

export const bashTool: Tool<typeof schema> = {
  name: 'bash',
  description:
    "Run a shell command in a persistent named session ('main', 'test', 'repl') preserving cwd/env across turns. Dev servers run 20 s, then stop; don't background them. git writes, network, sudo, outside paths need approval; unattended runs refuse them. Repeated read-only commands on an unchanged tree return a 1-line lease pointer; fresh:true forces full output.",
  schema,
  readOnly: false,
  // Models often send the timeout as a number of milliseconds.
  normalize: (input) =>
    typeof input === 'object' &&
    input !== null &&
    typeof (input as { timeout?: unknown }).timeout === 'number'
      ? { ...input, timeout: String((input as { timeout: number }).timeout) }
      : input,
  async run(input, ctx) {
    const heredoc = splitHeredoc(input.command);
    const command = heredoc?.command ?? input.command;
    let verdict = checkCommand(command, ctx.policy);
    // A heredoc feeding a shell runs its body as a script, so the body must also pass policy.
    if (verdict.allowed && heredoc && SHELLS.has(basename(command.trim())) && heredoc.stdin) {
      const bodyVerdict = checkCommand(heredoc.stdin, ctx.policy);
      if (!bodyVerdict.allowed) verdict = bodyVerdict;
    }
    const allowed =
      verdict.allowed ||
      (ctx.ask !== undefined &&
        (await ctx.ask(`run \`${input.command}\`? Normally refused: ${verdict.reason}`)));
    if (!verdict.allowed && !allowed) {
      ctx.events.emit('tool.denied', {
        tool: 'bash',
        rule: verdict.rule,
        reason: verdict.reason,
        command: input.command,
      });
      return fail(
        withHint(
          `refused by policy (${verdict.rule}): ${verdict.reason}`,
          trackerFor(ctx).observe({
            name: 'bash',
            input: { command: input.command },
            result: `refused by policy (${verdict.rule}): ${verdict.reason}`,
            outcome: 'error',
          }),
        ),
      );
    }
    const sessionName = inferSession(command, input.session);
    // Read-only result lease: an identical leaseable command on an unchanged tree returns
    // a 1-line pointer (see bash-lease.ts). Host execution only — a sandbox tree is not
    // the host tree the hash reads. Policy above always runs first.
    const hostExec = ctx.exec !== undefined || ctx.sandbox === undefined;
    const leases =
      hostExec && process.env.OMNEXX_BASH_LEASE !== 'off'
        ? (ctx.bashLeases ??= new Map<string, string>())
        : undefined;
    if (leases && input.reset_session) clearSession(leases, sessionName);
    const leaseTrack =
      leases !== undefined && !heredoc && !input.reset_session && isLeaseableCommand(command);
    const normalized = leaseTrack ? normalizeCommand(command) : '';
    const leaseCwd = leases ? (getLastCwd(leases, sessionName) ?? ctx.jail.root) : ctx.jail.root;
    let leaseEntry: BashLeaseEntry | undefined;
    let hashNow: string | undefined;
    if (leases && leaseTrack) {
      leaseEntry = getLease(leases, sessionName, leaseCwd, normalized);
      hashNow = await treeHash(ctx.jail.root);
      if (
        !input.fresh &&
        leaseEntry?.mode === 'tree' &&
        hashNow !== undefined &&
        leaseEntry.treeHash === hashNow &&
        leaseEntry.mutSeq === getMutSeq(leases) &&
        leaseEntry.editedFp === editedFingerprint(ctx.edited)
      ) {
        ctx.events.emit('tool.leased', { tool: 'bash', command, logId: leaseEntry.logId });
        // Stagnation still observes leased repeats: replay the original shaped body so
        // the streak (and its error signature) continues across pointer hits.
        const hint = trackerFor(ctx).observe({
          name: 'bash',
          input: { command: input.command },
          result: leaseEntry.body ?? leasePointer(leaseEntry, normalized),
          outcome: leaseEntry.exitCode === 0 ? 'ok' : 'error',
        });
        const text = withHint(
          `[exit ${String(leaseEntry.exitCode)}, leased, log ${leaseEntry.logId}]\n${leasePointer(leaseEntry, normalized)}`,
          hint,
        );
        return leaseEntry.exitCode === 0 ? ok(text) : fail(text);
      }
    }
    let timeoutMs = Math.min(DEFAULT_BASH_TIMEOUT_MS, ctx.maxCmdTimeoutMs);
    if (input.timeout) {
      try {
        // A bare number is milliseconds, as most tool APIs mean it.
        const ms = /^\d+$/.test(input.timeout.trim())
          ? Number(input.timeout)
          : parseDuration(input.timeout);
        timeoutMs = Math.min(ms, MAX_BASH_TIMEOUT_MS, ctx.maxCmdTimeoutMs);
      } catch {
        return fail(`invalid timeout "${input.timeout}"`);
      }
    }
    // A dev server never exits: peek at its startup instead of waiting out the whole timeout.
    const devServer = isDevServer(input.command);
    if (devServer) timeoutMs = Math.min(timeoutMs, DEV_SERVER_PEEK_MS);
    const id = ctx.nextCommandId();
    // Dev servers bind high by default (vite/next read PORT): pick a free high port and hand
    // it over. The reservation is released at once — it cannot stay listening while the
    // server (a child of the persistent shell) binds the port.
    const execEnv = { ...ctx.env };
    if (devServer && execEnv.PORT === undefined) {
      const reserved = await pickHighPort().catch(() => undefined);
      if (reserved) {
        await reserved.release();
        execEnv.PORT = String(reserved.port);
      }
    }

    let executor = ctx.exec;
    if (!executor && ctx.sandbox) {
      const sandbox = ctx.sandbox;
      executor = async (cmd, opts) => {
        const start = Date.now();
        const res = await sandbox.execute({
          command: cmd,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.env ? { env: opts.env } : {}),
          ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        });
        const output = res.stdout + (res.stderr ? (res.stdout ? '\n' : '') + res.stderr : '');
        return {
          exitCode: res.exitCode,
          output,
          durationMs: res.durationMs || Date.now() - start,
          timedOut: res.timedOut,
          cwd: opts.cwd,
        };
      };
    }

    const r = await (executor ?? runShell)(command, {
      ...(heredoc ? { stdin: heredoc.stdin } : {}),
      cwd: ctx.jail.root,
      env: execEnv,
      timeoutMs,
      logPath: join(ctx.store.logsDir, `${id}.log`),
      redact: (s) => ctx.redactor.text(s),
      session: sessionName,
      ...(input.reset_session ? { resetSession: true } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });

    const peeked = devServer && r.timedOut;
    const status = commandStatus(r, timeoutMs, peeked, sessionName, ctx.jail.root);
    // Digest chain on RAW output (folding first would eat install totals/audit and
    // diagnostic detail): test failures, compiler diagnostics (root-cause-first),
    // package-manager runs, diffs, bundler builds; anything else stays on trimOutput.
    // trimOutput rescues signal from the raw output (read_log line numbers); a timed-out
    // command's body is partial output and says so, so the tail reads as "where it died".
    const partial =
      r.timedOut && !peeked
        ? `partial output (timed out after ${String(Math.round(timeoutMs / 1000))}s):\n`
        : '';
    const body =
      partial +
      (testDigest(command, r.output, id, { cwd: r.cwd ?? ctx.jail.root }) ??
        diagnosticDigest(r.output, id) ??
        installDigest(r.output, id) ??
        diffDigest(r.output, id) ??
        buildDigest(command, r.output, id) ??
        trimOutput(foldOutputNoise(r.output), id, r.output)) +
      (await missingScriptHint(r.output, input.command, ctx.jail.root, r.cwd)) +
      (await shellHint(r.output, ctx.jail.root));
    const succeeded = peeked || (r.exitCode === 0 && !r.timedOut);
    // Stagnation: the 2nd identical failure (or identical success with no edits between)
    // carries a specific recovery hint; the hard guard ends the cycle at the 3rd. The
    // shaped body is the observed result — it is what the model saw, and lease entries
    // store it so pointer hits replay the same streak.
    const hint = trackerFor(ctx).observe({
      name: 'bash',
      input: { command: input.command },
      result: body,
      outcome: succeeded ? 'ok' : 'error',
    });
    const text = withHint(`[${status}, ${Math.round(r.durationMs)}ms, log ${id}]\n${body}`, hint);
    if (leases) {
      // Session facts first: cwd/env mutations by THIS call govern the next call's key.
      if (r.cwd) setLastCwd(leases, sessionName, r.cwd);
      if (mutatesSessionEnv(command)) bumpEpoch(leases, sessionName);
      // A non-leaseable execution may have rewritten files the tree hash cannot see
      // (ignored paths): void earlier leases. Leaseable executions cannot mutate.
      if (!leaseTrack) bumpMutSeq(leases);
      if (leaseTrack && !r.timedOut && !peeked && text.length >= MIN_LEASE_CHARS) {
        // Hash the shaped body, not the status line (log id/duration differ per call).
        const outHash = hashText(body);
        // Non-git output mode: bytes already paid for; identical output still earns the
        // pointer (tokens saved, execution not skipped).
        if (
          !input.fresh &&
          hashNow === undefined &&
          leaseEntry?.mode === 'output' &&
          leaseEntry.outputHash === outHash &&
          leaseEntry.exitCode === r.exitCode &&
          isStrictFileRead(command)
        ) {
          ctx.events.emit('tool.leased', { tool: 'bash', command, logId: leaseEntry.logId });
          const ptext = withHint(
            `[exit ${String(r.exitCode)}, leased, log ${leaseEntry.logId}]\n${leasePointer(leaseEntry, normalized)}`,
            hint,
          );
          return r.exitCode === 0 ? ok(ptext) : fail(ptext);
        }
        setLease(leases, sessionName, leaseCwd, normalized, {
          mode: hashNow !== undefined ? 'tree' : 'output',
          ...(hashNow !== undefined ? { treeHash: hashNow } : {}),
          outputHash: outHash,
          outputChars: text.length,
          exitCode: r.exitCode,
          turn: ctx.turn ?? 0,
          cycle: ctx.cycle,
          logId: id,
          mutSeq: getMutSeq(leases),
          editedFp: editedFingerprint(ctx.edited),
          body,
        });
      }
    }
    return succeeded ? ok(text) : fail(text);
  },
};

const readLogSchema = z.strictObject({
  id: z
    .string()
    .regex(/^(cmd|gate)-[A-Za-z0-9_.-]+$/)
    .describe('Log id from a bash result'),
  start: z.number().int().positive().optional(),
  end: z.number().int().positive().optional(),
});

export const readLogTool: Tool<typeof readLogSchema> = {
  name: 'read_log',
  description:
    'Page through the full output of an earlier command or gate run, 400 lines at a time.',
  schema: readLogSchema,
  readOnly: true,
  concurrent: true,
  async run(input, ctx) {
    let text: string;
    try {
      text = await readFile(join(ctx.store.logsDir, `${input.id}.log`), 'utf8');
    } catch {
      return fail(`no log ${input.id}`);
    }
    const lines = text.split('\n');
    const start = input.start ?? 1;
    if (start > lines.length) return fail(`log ${input.id} has only ${lines.length} lines`);
    if (input.end !== undefined && input.end < start)
      return fail(`start (${start}) cannot be greater than end (${input.end})`);
    const end = Math.min(input.end ?? start + 399, start + 399, lines.length);
    return ok(
      `${lines
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(6)}  ${l}`)
        .join('\n')}${end < lines.length ? `\n(${lines.length - end} more lines)` : ''}`,
    );
  },
};
