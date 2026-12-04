import { program } from 'commander';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { efficiency, readRunEvents, rereadStats, type RereadStats } from '../efficiency.ts';
import { OmnexxRunner } from '../runners/omnexx.ts';
import {
  DEFAULT_CLI,
  REPO_ROOT,
  cacheHitRate,
  checkProviders,
  ensureDist,
  printLiveTable,
  requireProvider,
} from './live.ts';
import { EVAL_TASKS } from './tasks.ts';
import type { EvalSummary, EvalTask, EvalTaskResult } from './types.ts';

interface CliOpts {
  mode: 'sim' | 'omnexx';
  tasks?: string;
  out?: string;
  hours: number;
  model?: string;
  json: boolean;
  /** omnexx mode: the CLI under test (default dist/cli.js). */
  cli?: string;
  budget?: number;
  runArgs?: string[];
}

/** omnexx works in a git repo: commit the task's starting files as the base. */
function gitBase(workDir: string): void {
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: workDir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git(
    '-c',
    'user.name=omnexx-eval',
    '-c',
    'user.email=eval@omnexx.invalid',
    'commit',
    '-qm',
    'task start',
  );
}

async function runSingleTask(task: EvalTask, opts: CliOpts): Promise<EvalTaskResult> {
  const workDir = await mkdtemp(join(tmpdir(), `omnexx-eval-${task.id}-`));
  const start = Date.now();

  try {
    await task.setup(workDir);

    let tokens_in = 0;
    let tokens_out = 0;
    let cached = 0;
    let usd = 0;
    let turns = 0;
    let tool_calls = 0;
    let calls_per_turn = 0;
    let rereads: RereadStats = { reads: 0, rereads: 0, reread_rate: 0, guard_saved_tokens: 0 };
    let verifyDir = workDir;
    let wall_ms: number | undefined;

    if (opts.mode === 'sim') {
      if (!task.simulate) {
        throw new Error(`Task ${task.id} has no simulate() implementation`);
      }
      // Negative control: a task whose verify() already passes on the untouched setup measures
      // nothing, so it fails here instead of padding the pass rate.
      const untouched = await task.verify(workDir);
      if (untouched.passed) {
        throw new Error(`Task ${task.id} verifies before any change; its check is too weak`);
      }
      const sim = await task.simulate(workDir);
      tokens_in = sim.tokens_in;
      tokens_out = sim.tokens_out;
      cached = sim.cached;
      usd = sim.usd;
      rereads = rereadStats(sim.events);
      const eff = efficiency(sim.events, { start, end: Date.now() });
      if (eff) {
        turns = eff.turns;
        tool_calls = eff.tool_calls;
        calls_per_turn = eff.calls_per_turn;
      }
    } else {
      gitBase(workDir);
      const runner = new OmnexxRunner({
        hours: opts.hours,
        budgetUsd: opts.budget ?? 2,
        model: opts.model,
        context: 'lean',
        cli: opts.cli,
        // The task's visible check is the gate a user would set; the hidden verify stays hidden.
        ...(task.gate ? { gates: [task.gate] } : {}),
        runArgs: opts.runArgs,
      });
      const out = await runner.run(
        { id: task.id, path: workDir, description: task.description },
        workDir,
        task.goal,
      );
      tokens_in = out.tokens_in;
      tokens_out = out.tokens_out;
      cached = out.cached;
      usd = out.usd;
      if (out.efficiency) {
        turns = out.efficiency.turns;
        tool_calls = out.efficiency.tool_calls;
        calls_per_turn = out.efficiency.calls_per_turn;
      }
      if (out.resultDir) {
        verifyDir = out.resultDir;
      }
      wall_ms = out.wall_ms;
      // The runner saves the run's events next to the work dir; the re-read rate the
      // trajectory gate compares comes from those tool.call events.
      rereads = rereadStats(await readRunEvents(`${workDir}.run`));
    }

    wall_ms ??= Date.now() - start;
    const verification = await task.verify(verifyDir);

    const result: EvalTaskResult = {
      taskId: task.id,
      passed: verification.passed,
      tokens_in,
      tokens_out,
      cached,
      total_tokens: tokens_in + tokens_out + cached,
      turns,
      tool_calls,
      calls_per_turn,
      reads: rereads.reads,
      rereads: rereads.rereads,
      reread_rate: rereads.reread_rate,
      guard_saved_tokens: rereads.guard_saved_tokens,
      wall_ms,
      usd,
    };
    if (opts.mode === 'omnexx') {
      result.cache_hit_rate = cacheHitRate(tokens_in, cached);
      result.run_dir = `${workDir}.run`;
      result.verify_dir = verifyDir;
    }
    if (verification.reason !== undefined) {
      result.reason = verification.reason;
    }
    return result;
  } catch (err: unknown) {
    const wall_ms = Date.now() - start;
    return {
      taskId: task.id,
      passed: false,
      tokens_in: 0,
      tokens_out: 0,
      cached: 0,
      total_tokens: 0,
      turns: 0,
      tool_calls: 0,
      calls_per_turn: 0,
      reads: 0,
      rereads: 0,
      reread_rate: 0,
      guard_saved_tokens: 0,
      wall_ms,
      usd: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    // A real run's worktree and run log stay for inspection; sim scratch dirs go.
    if (opts.mode === 'sim') await rm(workDir, { recursive: true, force: true });
  }
}

function summarize(mode: 'sim' | 'omnexx', results: EvalTaskResult[]): EvalSummary {
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const total_tokens_in = results.reduce((s, r) => s + r.tokens_in, 0);
  const total_tokens_out = results.reduce((s, r) => s + r.tokens_out, 0);
  const total_cached = results.reduce((s, r) => s + r.cached, 0);
  const total_tokens = total_tokens_in + total_tokens_out + total_cached;
  const total_turns = results.reduce((s, r) => s + r.turns, 0);
  const total_reads = results.reduce((s, r) => s + r.reads, 0);
  const total_rereads = results.reduce((s, r) => s + r.rereads, 0);
  const total_guard_saved_tokens = results.reduce((s, r) => s + r.guard_saved_tokens, 0);
  const total_wall_ms = results.reduce((s, r) => s + r.wall_ms, 0);
  const total_usd = results.reduce((s, r) => s + r.usd, 0);

  return {
    mode,
    total,
    passed,
    pass_rate: total > 0 ? passed / total : 0,
    total_tokens,
    total_tokens_in,
    total_tokens_out,
    total_cached,
    total_turns,
    avg_turns: total > 0 ? total_turns / total : 0,
    total_reads,
    total_rereads,
    reread_rate: total_reads ? Number((total_rereads / total_reads).toFixed(3)) : 0,
    total_guard_saved_tokens,
    total_wall_ms,
    avg_wall_ms: total > 0 ? total_wall_ms / total : 0,
    total_usd,
    results,
  };
}

function printSummary(summary: EvalSummary): void {
  const pct = (summary.pass_rate * 100).toFixed(1);
  console.log(`\n=== Trajectory & Token-Efficiency Eval (${summary.mode}) ===`);
  for (const r of summary.results) {
    const status = r.passed ? 'PASS' : 'FAIL';
    const detail = r.error ?? r.reason ?? '';
    console.log(
      `[${status}] ${r.taskId.padEnd(20)} | tokens=${String(r.total_tokens).padStart(6)} | turns=${String(r.turns).padStart(2)} | calls=${String(r.tool_calls).padStart(2)} | rereads=${r.rereads}/${r.reads} | wall=${r.wall_ms}ms${detail ? ` | ${detail}` : ''}`,
    );
  }
  console.log('------------------------------------------------------------');
  console.log(
    `Pass rate: ${pct}% (${summary.passed}/${summary.total}) | Total tokens: ${summary.total_tokens} (in=${summary.total_tokens_in}, out=${summary.total_tokens_out}, cached=${summary.total_cached}) | Turns: ${summary.total_turns} (avg ${summary.avg_turns.toFixed(1)}) | Re-read rate: ${summary.reread_rate} (${summary.total_rereads}/${summary.total_reads}, guard saved ${summary.total_guard_saved_tokens} tok) | Wall-clock: ${summary.total_wall_ms}ms`,
  );
}

async function main(): Promise<void> {
  program
    .name('omnexx-eval')
    .description('Self-contained trajectory and token-efficiency eval harness')
    .option('--mode <mode>', 'Execution mode: sim or omnexx', 'sim')
    .option('--tasks <ids>', 'Comma-separated task IDs to run')
    .option('--out <dir>', 'Write JSON summary to directory')
    .option('--hours <n>', 'Hours cap for omnexx mode', (v) => Number(v), 0.25)
    .option('--model <name>', 'Model override for omnexx mode')
    .option('--json', 'Print JSON summary to stdout', false)
    .option('--no-build', 'omnexx mode: refuse a missing or stale dist/cli.js instead of building')
    .option(
      '--cli <path>',
      'omnexx mode: the CLI to run (default dist/cli.js; env OMNEXX_EVAL_CLI)',
    )
    .option('--config-home <dir>', 'omnexx mode: omnexx config to copy for the runs')
    .option('--budget <usd>', 'omnexx mode: per-task spend cap', (v) => Number(v), 2)
    .option('--run-args <args>', 'omnexx mode: extra `omnexx run` flags, e.g. "--mode auto"')
    .parse(process.argv);

  const raw = program.opts<{
    mode: string;
    tasks?: string;
    out?: string;
    hours: number;
    model?: string;
    json: boolean;
    build: boolean;
    cli?: string;
    configHome?: string;
    budget: number;
    runArgs?: string;
  }>();

  const mode = raw.mode === 'omnexx' ? 'omnexx' : 'sim';
  const opts: CliOpts = {
    mode,
    hours: raw.hours,
    json: raw.json,
    ...(raw.tasks !== undefined ? { tasks: raw.tasks } : {}),
    ...(raw.out !== undefined ? { out: raw.out } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
    budget: raw.budget,
    ...(raw.runArgs ? { runArgs: raw.runArgs.split(/\s+/).filter(Boolean) } : {}),
  };

  const filter = opts.tasks ? new Set(opts.tasks.split(',').map((s) => s.trim())) : null;
  const selected = filter ? EVAL_TASKS.filter((t) => filter.has(t.id)) : EVAL_TASKS;

  if (selected.length === 0) {
    console.error('No matching eval tasks found.');
    process.exitCode = 1;
    return;
  }

  let preflight: Record<string, unknown> = {};
  if (mode === 'omnexx') {
    try {
      preflight = omnexxPreflight(opts, raw);
    } catch (err: unknown) {
      console.error(`omnexx eval: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
  }

  const results: EvalTaskResult[] = [];
  for (const task of selected) {
    results.push(await runSingleTask(task, opts));
  }

  const summary = summarize(mode, results);

  if (opts.out) {
    await mkdir(opts.out, { recursive: true });
    await writeFile(join(opts.out, 'eval-summary.json'), JSON.stringify(summary, null, 2));
  }

  if (mode === 'omnexx') {
    const dir = process.env.OMNEXX_EVAL_RESULTS ?? join(REPO_ROOT, 'bench/results');
    await mkdir(dir, { recursive: true });
    const file = join(dir, `eval-omnexx-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    await writeFile(file, JSON.stringify({ ...preflight, ...summary }, null, 2));
    if (!opts.json) {
      printLiveTable(summary);
      console.log(`results: ${file}`);
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (mode === 'sim') {
    printSummary(summary);
  }

  if (summary.passed < summary.total) {
    process.exitCode = 1;
  }
}

/**
 * Before any real run: the CLI is the code in src/ (built if stale), and a provider with a key is
 * configured, so a run can't "pass" without ever calling a model.
 */
function omnexxPreflight(
  opts: CliOpts,
  raw: { build: boolean; cli?: string; configHome?: string },
): Record<string, unknown> {
  const custom = raw.cli ?? process.env.OMNEXX_EVAL_CLI;
  let dist = 'custom CLI (no dist check)';
  if (custom) opts.cli = resolve(custom);
  else {
    dist = ensureDist(raw.build);
    opts.cli = DEFAULT_CLI;
  }
  if (raw.configHome) process.env.OMNEXX_CONFIG_HOME = resolve(raw.configHome);
  const providers = requireProvider(checkProviders(opts.cli, process.env), opts.model);
  console.error(`omnexx eval: ${dist}; provider(s): ${providers}; cli: ${opts.cli}`);
  return {
    started_at: new Date().toISOString(),
    node: process.version,
    cli: opts.cli,
    dist,
    providers,
    model: opts.model ?? null,
    run_args: opts.runArgs ?? [],
    hours: opts.hours,
    budget_usd: opts.budget,
  };
}

void main();
