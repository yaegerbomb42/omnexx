import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { pickHighPort } from '../core/port.js';
import { parseDuration } from '../config/duration.js';
import { runShell, type SessionName } from '../core/exec.js';
import { checkCommand } from '../security/command-policy.js';
import { denySpecialFileCreation } from '../guard/special-files.js';
import { RERUN_MARKER, sharedTestRerunCache, workingTreeHash } from '../guard/test-rerun.js';
import {
  bashReplayState,
  classifyReadOnly,
  envHash,
  isSessionOnly,
  replayFingerprint,
  replayKey,
  sessionReplay,
  type BashReplayState,
  type BashSessionReplay,
  type ReplayClass,
} from '../guard/bash-replay.js';
import { buildDigest } from './build-digest.js';
import { diagnosticDigest } from './diagnostic-digest.js';
import { diffDigest } from './diff-digest.js';
import { installDigest } from './install-digest.js';
import {
  describeSignal,
  renderSignalGroup,
  scanSignalLines,
  type RescueResult,
} from './middle-rescue.js';
import { cleanOutputLine, foldOutputNoise } from './output-compress.js';
import { testSummary } from './output-summary.js';
import { isTestCommand, testDigest } from './test-digest.js';
import { fail, ok, type Tool, type ToolOutput } from './types.js';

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
  timeout: z.string().optional().describe('Timeout (2m/10m)'),
  session: z
    .enum(SESSION_NAMES)
    .optional()
    .describe('Session'),
  reset_session: z
    .boolean()
    .optional()
    .describe('Reset session first'),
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

/** ` (session cwd=rel)` tag for result headers; empty for the main session at the repo root. */
function sessionTag(sessionName: string, cwd: string | undefined, repoRoot: string): string {
  let isSameDir = false;
  if (cwd) {
    if (cwd === repoRoot) {
      isSameDir = true;
    } else {
      try {
        isSameDir = realpathSync(cwd) === realpathSync(repoRoot);
      } catch {
        isSameDir = false;
      }
    }
  }
  const relCwd = cwd && !isSameDir ? ` cwd=${relative(repoRoot, cwd) || '.'}` : '';
  return sessionName !== 'main' || relCwd ? ` (${sessionName}${relCwd})` : '';
}

function commandStatus(
  r: { timedOut: boolean; exitCode: number; cwd?: string },
  timeoutMs: number,
  peeked: boolean,
  sessionName: string,
  repoRoot: string,
): string {
  const secs = Math.round(timeoutMs / 1000);
  const sessTag = sessionTag(sessionName, r.cwd, repoRoot);
  if (peeked)
    return `dev server still running after ${secs}s; stopped by the harness (it started)${sessTag}`;
  if (r.timedOut)
    return `timed out after ${secs}s${sessTag}; if it needs longer, run it again with a larger timeout (e.g. "10m")`;
  return `exit ${String(r.exitCode)}${sessTag}`;
}

export const bashTool: Tool<typeof schema> = {
  name: 'bash',
  description:
    'Shell command in a persistent session; cwd/env persist. Dev servers stop at 20s.',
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
    // Special-file creation (mkfifo/mknod) is refused at the tool layer until command
    // policy lists it: a writerless FIFO wedges later readers, including this agent.
    if (verdict.allowed) {
      const special =
        denySpecialFileCreation(command) ??
        (heredoc && SHELLS.has(basename(command.trim())) && heredoc.stdin
          ? denySpecialFileCreation(heredoc.stdin)
          : undefined);
      if (special) verdict = { allowed: false, rule: special.rule, reason: special.reason };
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
      return fail(`refused by policy (${verdict.rule}): ${verdict.reason}`);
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
    const sessionName = inferSession(command, input.session);
    // An identical test run on an unchanged tree replays its recorded result: re-executing
    // cannot change a deterministic outcome, and the marker tells the model why. Any edit
    // changes the tree hash and runs for real. Only recognized single test commands qualify.
    const rerunTree =
      !devServer && !input.reset_session && !heredoc && isTestCommand(command)
        ? await workingTreeHash(ctx.jail.root).catch(() => undefined)
        : undefined;
    if (rerunTree) {
      const hit = sharedTestRerunCache.lookup(ctx.jail.root, sessionName, command, rerunTree);
      if (hit) return hit.failed ? fail(`${RERUN_MARKER}\n${hit.text}`) : ok(`${RERUN_MARKER}\n${hit.text}`);
    }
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

    // An attached sandbox session wins over the host executor: attaching one
    // is how a run (the daemon always does) opts into sandboxed execution,
    // and the always-present `ctx.exec` must not shadow it. The interactive
    // path sets no session unless a sandbox runtime is configured, so host
    // execution there is unchanged. A configured-but-unavailable runtime
    // throws out of `execute` (fail closed) and propagates — never a silent
    // downgrade to the host.
    // Read-only replay: an identical probe on an unchanged tree returns its stored result
    // instead of paying a spawn + session round-trip. Disabled under a sandbox (its filesystem
    // view is not the host tree the fingerprint walks) and until a live result has reported
    // the session's cwd. Policy already ran above, so a denied command never replays.
    let replayState: BashReplayState | undefined;
    let sess: BashSessionReplay | undefined;
    let cls: ReplayClass | undefined;
    let key: string | undefined;
    let keyCwd: string | undefined;
    if (!ctx.sandbox) {
      replayState = bashReplayState(ctx);
      sess = sessionReplay(replayState, sessionName);
      if (input.reset_session) {
        sess.epoch++;
        delete sess.cwd;
      }
      cls = heredoc ? undefined : classifyReadOnly(command);
      // Before any live result reports the session cwd, assume the repo root (where sessions
      // spawn). A restored session in a subdir simply misses and stores nothing: the store
      // guard below requires the live result's cwd to equal the key's.
      const keyCwdGuess = sess.cwd ?? ctx.jail.root;
      if (cls && !ctx.signal?.aborted) {
        const fingerprint = await replayFingerprint(cls, ctx.jail.root, keyCwdGuess, execEnv);
        if (fingerprint !== undefined) {
          keyCwd = keyCwdGuess;
          key = replayKey({
            root: ctx.jail.root,
            session: sessionName,
            epoch: sess.epoch,
            cwd: keyCwd,
            env: envHash(execEnv),
            command,
            fingerprint,
          });
          const hit = replayState.cache.get(key);
          if (hit) {
            const marker = isSessionOnly(cls)
              ? '[cached: session unchanged]'
              : '[cached: working tree unchanged]';
            const tag = sessionTag(sessionName, hit.cwd, ctx.jail.root);
            return ok(`[exit 0, cached${tag}, log ${hit.logId}]\n${marker}\n${hit.body}`);
          }
        }
      }
    }

    const id = ctx.nextCommandId();
    const logPath = join(ctx.store.logsDir, `${id}.log`);
    let executor = ctx.exec;
    if (ctx.sandbox) {
      const sandbox = ctx.sandbox;
      executor = async (cmd, opts) => {
        const start = Date.now();
        const res = await sandbox.execute({
          command: cmd,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.env ? { env: opts.env } : {}),
          ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          allowNetwork: ctx.policy.allowNetwork,
          // Live child tracking: forward the sandbox child's process group
          // to the daemon watchdog at spawn time (and clear it at exit), so
          // a hung command is group-killable while it runs — not after the
          // turn. Wired here rather than through ExecOptions, which carries
          // no spawn hooks.
          ...(ctx.onChildSpawn ? { onSpawn: ctx.onChildSpawn } : {}),
          ...(ctx.onChildExit ? { onExit: ctx.onChildExit } : {}),
        });
        const raw = res.stdout + (res.stderr ? (res.stdout ? '\n' : '') + res.stderr : '');
        const output = opts.redact ? opts.redact(raw) : raw;
        // Mirror runShell: the full (redacted) output lands in the command
        // log so read_log works the same on the sandbox path.
        if (opts.logPath) {
          await mkdir(dirname(opts.logPath), { recursive: true }).catch(() => undefined);
          await writeFile(opts.logPath, output, { mode: 0o600 }).catch(() => undefined);
        }
        return {
          exitCode: res.exitCode,
          output,
          durationMs: res.durationMs || Date.now() - start,
          timedOut: res.timedOut,
          ...(res.aborted ? { aborted: true } : {}),
          cwd: opts.cwd,
        };
      };
    }

    const r = await (executor ?? runShell)(command, {
      ...(heredoc ? { stdin: heredoc.stdin } : {}),
      cwd: ctx.jail.root,
      env: execEnv,
      timeoutMs,
      logPath,
      redact: (s) => ctx.redactor.text(s),
      session: sessionName,
      ...(input.reset_session ? { resetSession: true } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });

    const peeked = devServer && r.timedOut;
    const status = commandStatus(r, timeoutMs, peeked, sessionName, ctx.jail.root);
    // Digest chain on RAW output: test → diagnostic → install → diff → build → middle-rescue trim.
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
    const text = `[${status}, ${Math.round(r.durationMs)}ms, log ${id}]\n${body}`;
    const failed = !(peeked || (r.exitCode === 0 && !r.timedOut));
    sharedTestRerunCache.noteSession(ctx.jail.root, sessionName, r.cwd ?? ctx.jail.root, command);
    // Record completed test runs under the pre-run tree hash: if the run itself changed the
    // tree (snapshot updates, coverage), the next lookup hashes differently and re-runs.
    if (rerunTree && !r.timedOut) {
      sharedTestRerunCache.store(
        ctx.jail.root,
        sessionName,
        command,
        rerunTree,
        text,
        failed,
        r.cwd ?? ctx.jail.root,
      );
    }
    if (replayState && sess) {
      replayState.executions++;
      if (r.cwd) sess.cwd = r.cwd;
      if (!cls) {
        // Anything not provably read-only may have mutated the tree or the session (cd,
        // export, …): bump the epoch so no earlier entry can serve again in this session.
        sess.epoch++;
      } else if (
        key &&
        keyCwd !== undefined &&
        r.cwd === keyCwd &&
        r.exitCode === 0 &&
        !r.timedOut &&
        !peeked
      ) {
        // Store under the pre-run fingerprint: a mid-run tree change makes the next
        // fingerprint differ, so the next call misses instead of serving torn state.
        replayState.cache.set(key, { body, logId: id, cwd: keyCwd });
      }
    }
    return failed ? fail(text) : ok(text);
  },
};

const readLogSchema = z.strictObject({
  id: z
    .string()
    .regex(/^(cmd|gate)-[A-Za-z0-9_.-]+$/)
    .describe('Log id from a bash result'),
  start: z.number().int().positive().optional(),
  end: z.number().int().positive().optional(),
  match: z.string().min(1).optional().describe('Regex filter'),
  context: z
    .number()
    .int()
    .min(0)
    .max(10)
    .optional()
    .describe('Context lines (2)'),
});

/** Matches one read_log call shows; the rest are counted, recoverable by narrowing. */
export const MAX_LOG_MATCHES = 50;
/** Total chars one read_log match result may return, header included. */
export const MAX_LOG_MATCH_CHARS = 12_000;

function renderLogMatches(
  lines: readonly string[],
  id: string,
  pattern: string,
  from: number,
  to: number,
  context: number,
): ToolOutput {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (err) {
    return fail(`invalid match regex: ${err instanceof Error ? err.message : String(err)}`);
  }
  const hits: number[] = [];
  for (let i = from; i <= to; i++) if (re.test(lines[i - 1] ?? '')) hits.push(i);
  if (!hits.length) return ok(`no matches for /${pattern}/ in log ${id} (${lines.length} lines)`);
  const shown = hits.slice(0, MAX_LOG_MATCHES);
  const groups: [number, number][] = [];
  for (const h of shown) {
    const lo = Math.max(from, h - context);
    const hi = Math.min(to, h + context);
    const last = groups[groups.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else groups.push([lo, hi]);
  }
  const hitSet = new Set(shown);
  const header = `${hits.length} match${hits.length === 1 ? '' : 'es'} for /${pattern}/ in log ${id}${
    shown.length < hits.length ? ` (showing first ${shown.length})` : ''
  }`;
  const parts: string[] = [header];
  let used = header.length;
  let rendered = 0;
  let capped = false;
  for (const [lo, hi] of groups) {
    if (rendered > 0) {
      if (used + 2 > MAX_LOG_MATCH_CHARS) {
        capped = true;
        break;
      }
      parts.push('…');
      used += 2;
    }
    for (let i = lo; i <= hi; i++) {
      const mark = hitSet.has(i) ? '>' : ' ';
      const row = `${String(i).padStart(6)}${mark} ${clipLine(lines[i - 1] ?? '')}`;
      if (used + 1 + row.length > MAX_LOG_MATCH_CHARS) {
        capped = true;
        break;
      }
      parts.push(row);
      used += 1 + row.length;
      if (hitSet.has(i)) rendered++;
    }
    if (capped) break;
  }
  const omitted = hits.length - rendered;
  if (omitted > 0)
    parts.push(
      `(${omitted} more match${omitted === 1 ? '' : 'es'}; narrow the pattern or page with start/end)`,
    );
  else if (capped) parts.push('(more context lines omitted; page with start/end for the rest)');
  return ok(parts.join('\n'));
}

export const readLogTool: Tool<typeof readLogSchema> = {
  name: 'read_log',
  description:
    'Page a command/gate log (400 lines); match filters.',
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
    if (input.match !== undefined)
      return renderLogMatches(
        lines,
        input.id,
        input.match,
        start,
        Math.min(input.end ?? lines.length, lines.length),
        input.context ?? 2,
      );
    const end = Math.min(input.end ?? start + 399, start + 399, lines.length);
    return ok(
      `${lines
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(6)}  ${l}`)
        .join('\n')}${end < lines.length ? `\n(${lines.length - end} more lines)` : ''}`,
    );
  },
};
