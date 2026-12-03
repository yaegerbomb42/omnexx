/**
 * A stand-in for dist/cli.js that exercises `--mode omnexx` without a model: `providers` prints a
 * listing (STUB_PROVIDERS=none: nothing usable), `run` leaves a real-shaped run folder
 * (state.json + events.jsonl) in OMNEXX_HOME and, unless STUB_SOLVE=0, applies the task's
 * reference fix in the worktree. It records its argv to STUB_ARGV_LOG.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVAL_TASKS } from '../tasks.ts';

const [cmd] = process.argv.slice(2);
const env = process.env;

if (cmd === '--version') console.log('0.0.0-stub');
else if (cmd === 'providers') {
  console.log('providers');
  console.log('  anthropic      built-in  no key');
  if (env.STUB_PROVIDERS !== 'none') {
    console.log('  stubnim        openai    https://stub.invalid/v1  key set');
    console.log('  stubpool       openai    https://pool.invalid/v1  key pool: 3/4 set');
  }
  console.log('roles');
} else if (cmd === 'run') {
  if (env.STUB_ARGV_LOG)
    appendFileSync(env.STUB_ARGV_LOG, `${JSON.stringify(process.argv.slice(3))}\n`);
  const task = EVAL_TASKS.find((t) => t.id === env.OMNEXX_TASK_LABEL);
  if (!task?.simulate) throw new Error(`stub: unknown task ${String(env.OMNEXX_TASK_LABEL)}`);
  const worktree = process.cwd();
  const sim =
    env.STUB_SOLVE === '0'
      ? {
          events: [{ ts: Date.now(), type: 'turn', ms: 5 }],
          tokens_in: 100,
          tokens_out: 10,
          cached: 0,
          usd: 0,
        }
      : await task.simulate(worktree);
  const home = env.OMNEXX_HOME ?? '';
  const dir = join(home, 'runs', `r_${String(Date.now())}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'events.jsonl'),
    sim.events.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      runId: 'stub',
      worktree,
      status: 'done',
      spend: {
        usd: sim.usd,
        // Split the reported input as a real run would: some uncached, some written to the cache.
        tokens: {
          uncached: sim.tokens_in - 100,
          cacheWrite: 100,
          cacheRead: sim.cached,
          output: sim.tokens_out,
        },
      },
    }),
  );
} else {
  console.error(`stub: unsupported ${String(cmd)}`);
  process.exitCode = 2;
}
