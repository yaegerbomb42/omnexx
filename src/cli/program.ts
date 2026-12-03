import { Command, CommanderError } from 'commander';
import pkg from '../../package.json' with { type: 'json' };
import { assertProvider, clearKey, storeKey } from '../auth/keys.js';
import { loadConfig } from '../config/load.js';
import { resolvePaths } from '../core/paths.js';
import { describeError, UsageError } from '../errors.js';
import {
  requestControl,
  resumeAllCommand,
  resumeRun,
  stopAllCommand,
  superviseForeground,
} from './commands/control.js';
import { binaryVersion, doctorRun, renderChecks, runDoctorChecks } from './commands/doctor.js';
import { runInit } from './commands/init.js';
import { ensureFirstRun } from './first-run.js';
import { diffCommand, logsCommand, planCommand, statusCommand } from './commands/inspect.js';
import { readGoal, runCommand, runPlanOnly, type FullRunFlags } from './commands/run.js';
import { addTrajectoryOptions } from './commands/run-trajectory.js';
import { reapStaleSupervisors } from '../core/process-registry.js';
import * as extraCommands from './commands/extra/index.js';
import type { CommandRegistrar } from './commands/extra/types.js';
import { dockerAvailable } from '../security/sandbox-docker.js';
import { banner, brand } from './brand.js';
import { EXIT } from './exit-codes.js';
import { loadKeysEnv } from './keys-env.js';
import { verbosityFrom } from '../telemetry/humanize.js';
import { println, readSecret, type CliIO } from './io.js';

export const VERSION: string = pkg.version;
const EXTRA_COMMANDS: Record<string, CommandRegistrar> = extraCommands;

/**
 * The whole public surface: bare `omnexx` (the interactive session) plus these three.
 * `run` does one goal, `daemon` works a queue around the clock, `providers` sets up models.
 */
export const PUBLIC_COMMANDS = ['run', 'daemon', 'providers'] as const;

/**
 * Registered but hidden: never in help, not part of the surface. Each stays only because code
 * outside src/cli invokes it — the TUI's slash commands (src/tui/session.ts calls runCli with
 * these argv), the detached supervisor and VS Code panel (`supervise`, `chat-server`), and hint
 * strings in core/providers/mcp ("run `omnexx doctor`", "`omnexx resume <id>`", "`omnexx mcp
 * add`"). The program test pins this list so it can only shrink.
 */
export const INTERNAL_COMMANDS = [
  'auth',
  'chat-server',
  'diff',
  'doctor',
  'init',
  'logs',
  'mcp',
  'models',
  'pause',
  'plan',
  'resume',
  'skills',
  'status',
  'stop',
  'supervise',
  'watch',
] as const;

/** `run` options kept for scripts and the TUI but left out of help. */
const RUN_HIDDEN_OPTIONS = [
  '--task-budget',
  '--task-tokens',
  '--tokens-per-turn',
  '--plan',
  '--kind',
  '--domain',
  '--plan-helpers',
  '--plan-milestones',
  '--for',
  '--beyond',
  '--sandbox',
  '--model-worker',
  '--tool-discovery',
  '--push',
  '--from',
  '--i-know-there-are-no-checks',
  '--debug',
];

/** Build the commander program. Actions report their exit code through `setExit`. */
export function createProgram(io: CliIO, setExit: (code: number) => void): Command {
  const program = new Command('omnexx')
    .description('Set a goal, walk away, come back to commits.')
    .version(VERSION, '-v, --version')
    .configureOutput({
      writeOut: (s) => io.stdout.write(s),
      writeErr: (s) => io.stderr.write(s),
    })
    .exitOverride()
    // Parse root options only before the subcommand, so a subcommand's own --json is not
    // swallowed by this program's --json (used with -p).
    .enablePositionalOptions()
    .showHelpAfterError('(run `omnexx --help` for usage)');

  // Brand the help screen on a terminal; piped output stays plain for scripts.
  const b = brand(io);
  const columns = (io.stdout as { columns?: number }).columns ?? 80;
  if (io.isTTY) program.addHelpText('beforeAll', banner(io, columns, VERSION));
  program.configureHelp({
    styleTitle: (s) => b.green(s),
    styleCommandText: (s) => b.cyan(s),
    styleSubcommandText: (s) => b.cyan(s),
    styleOptionText: (s) => b.cyan(s),
    styleArgumentText: (s) => b.dim(s),
  });
  // Bare `omnexx`: the interactive session on a terminal, help otherwise.
  program.option('--no-tui', 'print help instead of opening the interactive session');
  program.option('-c, --continue', 'continue the last chat in this folder');
  program.option('-p, --print <prompt>', 'one chat turn without the TUI; "-" reads stdin');
  program.option('-m, --model <model>', 'with -p: the model to use (provider:model)');
  program.option(
    '--json',
    'with -p: print one JSON object (reply, actions, errors, usage) and nothing else on stdout',
  );
  program.option(
    '--ollama [model]',
    'use your local Ollama (picks and tunes the best tool-capable model unless you name one)',
  );
  program.action(
    async (opts: {
      tui: boolean;
      continue?: boolean;
      print?: string;
      model?: string;
      json?: boolean;
      ollama?: string | boolean;
    }) => {
      if (opts.ollama !== undefined) {
        const { startWithOllama } = await import('./ollama-start.js');
        opts.model = await startWithOllama(
          io,
          typeof opts.ollama === 'string' ? opts.ollama : undefined,
        );
      }
      if (opts.print !== undefined) {
        const { printCommand } = await import('./print.js');
        if (io.isTTY) await ensureFirstRun(io);
        setExit(
          await printCommand(io, opts.print, {
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.json === true ? { json: true } : {}),
          }),
        );
        return;
      }
      if (!io.isTTY || !opts.tui || io.env.TERM === 'dumb') {
        program.outputHelp();
        return;
      }
      const { startTui } = await import('../tui/start.js');
      setExit(
        await startTui(io, runCli, {
          version: VERSION,
          ...(opts.continue ? { continueChat: true } : {}),
          ...(opts.model ? { model: opts.model } : {}),
        }),
      );
    },
  );

  program
    .command('watch')
    .alias('attach')
    .argument('[runId]', 'defaults to the most recent run')
    .description('open the interactive session attached to a run')
    .action(async (runId: string | undefined) => {
      if (!io.isTTY) throw new UsageError('watch needs a terminal', 'use `omnexx logs -f` instead');
      const { startTui } = await import('../tui/start.js');
      setExit(await startTui(io, runCli, { version: VERSION, attach: runId ?? true }));
    });

  program
    .command('init')
    .description('detect package manager and gates, then write omnexx.toml (asks first)')
    .option('-y, --yes', 'write without asking')
    .option('--domain <domain>', 'work domain to record in omnexx.toml: swe | general')
    .action(async (opts: { yes?: boolean; domain?: string }) => {
      await runInit(io, { yes: opts.yes === true, ...(opts.domain ? { mode: opts.domain } : {}) });
    });

  addTrajectoryOptions(
    program
      .command('run')
      .description(
        'one goal on this repo: plan, then cycle until done, stuck, stopped or out of budget',
      )
      .argument('[goal]', 'what to achieve (or use --goal-file)')
      .option('--goal-file <path>', 'read the goal from a file (e.g. SPEC.md)')
      .option('--detach', 'run the supervisor in the background and return')
      .option('--plan-only', 'run the planner, print the plan, and stop')
      .option('--budget <usd>', 'run-level spend cap in USD')
      .option('--hours <n>', 'wall-clock cap: hours (e.g. 2, 0.5) or a duration (e.g. 30m, 1h30m)')
      .option('--max-turns <n>', 'stop as expired after this many worker + planner turns')
      .option(
        '--gate <command>',
        'gate command (repeatable)',
        (v: string, prev: string[] | undefined) => [...(prev ?? []), v],
      ),
  )
    .option('--task-budget <usd>', 'per-task spend cap; the task is checkpointed and parked at it')
    .option('--task-tokens <n>', 'per-task token cap; the task is checkpointed and parked at it')
    .option('--tokens-per-turn <value>', 'per-turn input budget: "4096" or "1k".."256k"')
    .option('--plan <mode>', 'auto | fast | full')
    .option('--kind <kind>', 'auto | code | writing')
    .option('--domain <domain>', 'swe (code, test gates) | general (documents, data, research)')
    .option('--plan-helpers <n>', 'helpers the planner runs at once while exploring (0-8)')
    .option('--plan-milestones <n>', 'at most this many milestones in the first plan')
    .option('--for <duration>', 'autonomous mode: keep improving the repo for this long')
    .option('--beyond <n>', 'improvement rounds after the goal is met (default 0)')
    .option('--sandbox <mode>', 'host | docker')
    .option('--model-worker <alias>', 'worker model alias, e.g. sonnet')
    .option('--tool-discovery <mode>', 'lazy (default) | full')
    .option('--push <mode>', 'none | branch')
    .option('--from <ref>', 'branch the run from this ref (default HEAD)')
    .option('--i-know-there-are-no-checks', 'no longer needed: runs without tests are reviewed')
    .option('-q, --quiet', 'feed: only commits, verdicts and stops')
    .option('--verbose', 'feed: every model turn and tool call')
    .option('--debug', 'feed: every raw event')
    .action(async (goal: string | undefined, opts: FullRunFlags) => {
      if (io.isTTY) await ensureFirstRun(io);
      const text = await readGoal(io, goal, opts.goalFile);
      setExit(opts.planOnly ? await runPlanOnly(io, text, opts) : await runCommand(io, text, opts));
    });
  const run = program.commands.find((c) => c.name() === 'run');
  for (const opt of run?.options ?? []) {
    if (opt.long && RUN_HIDDEN_OPTIONS.includes(opt.long)) opt.hideHelp();
  }

  program
    .command('chat-server', { hidden: true })
    .description('the chat session as JSON lines on stdin/stdout (used by the VS Code panel)')
    .action(async () => {
      const { serveChat } = await import('./chat-server.js');
      setExit(await serveChat(io, runCli, { version: VERSION }));
    });

  program
    .command('supervise', { hidden: true })
    .argument('<runId>')
    .description('run the supervisor for one run in the foreground (used by --detach and services)')
    .action(async (runId: string) => {
      setExit(await superviseForeground(io, runId));
    });

  program
    .command('status')
    .argument('[runId]', 'defaults to the most recent run')
    .option('--json', 'machine-readable output')
    .description('phase, cycle, task, progress, spend, heartbeat')
    .action(async (runId: string | undefined, opts: { json?: boolean }) => {
      setExit(await statusCommand(io, runId, opts.json === true));
    });

  program
    .command('logs')
    .argument('[runId]')
    .option('-f, --follow', 'keep streaming until the run ends')
    .option('--events', 'raw JSONL events')
    .option('--progress', 'the progress journal')
    .option('--cmd <id>', 'a full command or gate log, e.g. cmd-3-1')
    .option('-q, --quiet', 'only commits, verdicts and stops')
    .option('--verbose', 'every model turn and tool call')
    .option('--debug', 'every raw event')
    .description('live feed of what the agent is doing (-f to follow)')
    .action(
      async (
        runId: string | undefined,
        opts: {
          follow?: boolean;
          events?: boolean;
          progress?: boolean;
          cmd?: string;
          quiet?: boolean;
          verbose?: boolean;
          debug?: boolean;
        },
      ) => {
        setExit(await logsCommand(io, runId, { ...opts, verbosity: verbosityFrom(opts) }));
      },
    );

  program
    .command('plan')
    .argument('[runId]')
    .option('--edit', 'edit goal.md in $EDITOR; picked up next cycle')
    .option('--json', 'machine-readable output')
    .description('show the plan')
    .action(async (runId: string | undefined, opts: { edit?: boolean; json?: boolean }) => {
      setExit(await planCommand(io, runId, opts.edit === true, opts.json === true));
    });

  program
    .command('pause')
    .argument('[runId]')
    .description('pause at the next turn boundary')
    .action(async (runId: string | undefined) => {
      setExit(await requestControl(io, runId, 'pause'));
    });

  program
    .command('resume')
    .argument('[runId]')
    .option('--all', 'resume every interrupted run in the foreground (what the service runs)')
    .description('continue a paused or stopped run, or restart a crashed supervisor')
    .action(async (runId: string | undefined, opts: { all?: boolean }) => {
      if (opts.all && runId) throw new UsageError('give a run id or --all, not both');
      setExit(opts.all ? await resumeAllCommand(io) : await resumeRun(io, runId));
    });

  program
    .command('stop')
    .argument('[runId]')
    .option('--now', 'abort the current turn and roll back')
    .option('--all', 'terminate every live supervisor and every registered child/server')
    .option('--yes', 'with --all: remove stale worktrees (>24h) without asking')
    .description('stop at the next turn boundary (finishing the cycle), or immediately with --now')
    .action(
      async (runId: string | undefined, opts: { now?: boolean; all?: boolean; yes?: boolean }) => {
        if (opts.all && (runId || opts.now))
          throw new UsageError('give a run id or --all, not both');
        setExit(
          opts.all
            ? await stopAllCommand(io, { yes: opts.yes === true })
            : await requestControl(io, runId, opts.now ? 'stop-now' : 'stop'),
        );
      },
    );

  program
    .command('diff')
    .argument('[runId]')
    .option('--since <milestoneId>', 'diff from a milestone checkpoint')
    .description('git diff from the start (or a checkpoint) to lastGreen')
    .action(async (runId: string | undefined, opts: { since?: string }) => {
      setExit(await diffCommand(io, runId, opts.since));
    });

  program
    .command('doctor')
    .description(
      'check node, git, rg, the API key (masked) and network; --run diagnoses a finished run',
    )
    .option('--offline', 'skip network checks')
    .option('--json', 'machine-readable output')
    .option('--run <id>', 'diagnose a finished run (id or path to events.jsonl)')
    .action(async (opts: { offline?: boolean; json?: boolean; run?: string }) => {
      if (opts.run) {
        await doctorRun(io, opts.run, opts.json === true);
        return;
      }
      const paths = resolvePaths(io.env);
      const { config } = await loadConfig({ cwd: io.cwd, env: io.env });
      const checks = await runDoctorChecks({
        env: io.env,
        paths,
        config,
        offline: opts.offline === true,
        nodeVersion: process.version,
        versionOf: binaryVersion,
        fetch: globalThis.fetch,
        now: Date.now,
        dockerReady: () => dockerAvailable(io.env),
      });
      if (opts.json) println(io.stdout, JSON.stringify({ checks }, null, 2));
      else renderChecks(io, checks);
      if (checks.some((c) => c.status === 'fail')) setExit(EXIT.error);
    });

  const auth = program.command('auth').description('store or clear a provider API key (0600 file)');
  auth
    .command('set <provider>')
    .description('read the key from stdin without echo and store it')
    .action(async (provider: string) => {
      const p = assertProvider(provider);
      const key = await readSecret(io, `Paste your ${p} API key: `);
      if (!key?.trim()) throw new UsageError('no key entered', 'nothing was stored');
      const file = await storeKey(resolvePaths(io.env), p, key);
      println(io.stdout, `Stored in ${file} (mode 0600).`);
    });
  auth
    .command('clear <provider>')
    .description('delete the stored key')
    .action(async (provider: string) => {
      const removed = await clearKey(resolvePaths(io.env), assertProvider(provider));
      println(io.stdout, removed ? 'Stored key removed.' : 'No stored key.');
    });

  for (const [, register] of Object.entries(EXTRA_COMMANDS).sort(([a], [b]) => (a < b ? -1 : 1))) {
    register(program, io, setExit);
  }

  // Everything that is not public leaves help (`_hidden` is commander's `{ hidden: true }`).
  const isPublic = (name: string): boolean => (PUBLIC_COMMANDS as readonly string[]).includes(name);
  for (const cmd of program.commands) {
    if (!isPublic(cmd.name())) (cmd as unknown as { _hidden: boolean })._hidden = true;
  }
  program.addHelpText(
    'after',
    [
      '',
      'Examples:',
      '  omnexx                                   interactive session',
      '  omnexx run "make the tests pass" --mode micro --verify strict',
      '  omnexx daemon start --detach             work the queue around the clock',
      '  omnexx providers add --url http://localhost:8000/v1',
    ].join('\n'),
  );

  return program;
}

/** Parse argv, run the command, and return the exit code. Never throws. */
export async function runCli(argv: readonly string[], io: CliIO): Promise<number> {
  let code: number = EXIT.ok;
  // Keys kept in ~/.config/omnexx/keys.env fill unset env vars (never overriding the shell).
  await loadKeysEnv(io);
  // Cheap, silent, best effort: a previous supervisor that stopped beating (or crashed)
  // leaves its orphans behind; reap them before dispatching. Never blocks startup long.
  await reapStaleSupervisors(resolvePaths(io.env), {
    log: (line) => {
      println(io.stderr, line);
    },
  }).catch(() => undefined);
  const program = createProgram(io, (c) => {
    code = c;
  });
  try {
    await program.parseAsync([...argv], { from: 'user' });
    return code;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.exitCode === 0 ? EXIT.ok : EXIT.error;
    }
    println(io.stderr, describeError(err));
    return EXIT.error;
  }
}
