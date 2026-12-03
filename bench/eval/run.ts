import { program } from 'commander';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { efficiency, readRunEvents, rereadStats, type RereadStats } from '../efficiency.ts';
import { OmnexxRunner } from '../runners/omnexx.ts';
import { EVAL_TASKS } from './tasks.ts';
import type { EvalSummary, EvalTask, EvalTaskResult } from './types.ts';

interface CliOpts {
  mode: 'sim' | 'omnexx';
  tasks?: string;
  out?: string;
  hours: number;
  model?: string;
  json: boolean;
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

    if (opts.mode === 'sim') {
      if (!task.simulate) {
        throw new Error(`Task ${task.id} has no simulate() implementation`);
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
      const runner = new OmnexxRunner({
        hours: opts.hours,
        budgetUsd: 5,
        model: opts.model,
        context: 'lean',
        judge: false,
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
      // The runner saves the run's events next to the work dir; the re-read rate the
      // trajectory gate compares comes from those tool.call events.
      rereads = rereadStats(await readRunEvents(`${workDir}.run`));
    }

    const wall_ms = Date.now() - start;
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
    await rm(workDir, { recursive: true, force: true });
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
    .parse(process.argv);

  const raw = program.opts<{
    mode: string;
    tasks?: string;
    out?: string;
    hours: number;
    model?: string;
    json: boolean;
  }>();

  const mode = raw.mode === 'omnexx' ? 'omnexx' : 'sim';
  const opts: CliOpts = {
    mode,
    hours: raw.hours,
    json: raw.json,
    ...(raw.tasks !== undefined ? { tasks: raw.tasks } : {}),
    ...(raw.out !== undefined ? { out: raw.out } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
  };

  const filter = opts.tasks ? new Set(opts.tasks.split(',').map((s) => s.trim())) : null;
  const selected = filter ? EVAL_TASKS.filter((t) => filter.has(t.id)) : EVAL_TASKS;

  if (selected.length === 0) {
    console.error('No matching eval tasks found.');
    process.exitCode = 1;
    return;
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

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printSummary(summary);
  }

  if (summary.passed < summary.total) {
    process.exitCode = 1;
  }
}

void main();
