import type { Baseline } from '../core/run-store.js';
import {
  gateParallelCap,
  mapGatesPooled,
  runGate,
  withBatchTreeHash,
  type GateResult,
  type GateRunContext,
  type SchedulableGate,
} from './gates.js';
import { judgeGate } from './ratchet.js';

export interface FlakyFinding {
  gate: string;
  ids: string[];
}

/**
 * Run each gate; when one shows new failures that the parser could name, run the whole gate
 * again (up to `flaky_reruns` times). Ids that failed new and then passed are flaky: the verdict
 * is taken from the last run, so they don't count as a regression, but they are reported. A
 * failure that persists, or a different new one on the re-run, still fails the gate. Ids in
 * `known` already persisted through an earlier re-run: they alone don't trigger another.
 *
 * A gate's re-run chain is sequential by nature, but chains are independent across gates,
 * so they run through the same bounded pool as runGates; results, flaky findings, and the
 * re-run count come back in definition order, as the sequential loop produced them.
 */
export async function runGatesWithFlakyCheck(
  gates: readonly SchedulableGate[],
  ctx: GateRunContext,
  baseline: Baseline | undefined,
  known: ReadonlySet<string> = new Set(),
  /** First-run results already taken for this exact tree (speculative checks), by gate name. */
  firstRuns: ReadonlyMap<string, GateResult> = new Map(),
): Promise<{ results: GateResult[]; flaky: FlakyFinding[]; reruns: number }> {
  const batchCtx = await withBatchTreeHash(ctx);
  const perGate = await mapGatesPooled(gates, gateParallelCap(batchCtx), async (gate) => {
    let result = firstRuns.get(gate.name) ?? (await runGate(gate, batchCtx));
    const seen = new Set<string>();
    let reruns = 0;
    for (let i = 1; i <= gate.flaky_reruns; i++) {
      const v = judgeGate(result, baseline);
      const fresh = v.newFailures.filter((id) => !known.has(id));
      if (v.pass || result.timedOut || !result.structured || !fresh.length) break;
      for (const id of v.newFailures) seen.add(id);
      result = await runGate(gate, { ...batchCtx, label: `${batchCtx.label}-rerun${i}` });
      reruns++;
    }
    const still = new Set(result.failures.map((f) => f.id));
    const ids = [...seen].filter((id) => !still.has(id));
    return { result, ids, reruns };
  });
  return {
    results: perGate.map((p) => p.result),
    flaky: perGate.flatMap((p, i) =>
      p.ids.length ? [{ gate: (gates[i] as SchedulableGate).name, ids: p.ids }] : [],
    ),
    reruns: perGate.reduce((n, p) => n + p.reruns, 0),
  };
}
