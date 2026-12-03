import { usageTokenTotals, type DaemonUsageRecorder } from '../autonomous/budget-gate.js';
import { CRITIC_SYSTEM, type CriticFn } from '../autonomous/verification-pipeline.js';
import type { OmnexxConfig } from '../config/schema.js';
import { costUsd, resolveChain } from '../providers/pricing.js';
import type { Provider } from '../providers/types.js';

/**
 * The Stage 4 adversarial critic: a bounded, zero-history provider call on
 * the planner model chain. Fails closed — transport errors, timeouts, and
 * unparseable replies all surface as a throw or an unusable grade, which
 * Stage 4 turns into a stage failure, never a silent pass. Usage is priced
 * into the budget ledger like every other daemon model call.
 */
export function createCriticFn(opts: {
  provider: Provider;
  config: OmnexxConfig;
  onUsage?: DaemonUsageRecorder;
  timeoutMs?: number;
}): CriticFn {
  const models = resolveChain(opts.config.models.planner, opts.config);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return async (input) => {
    if (models.length === 0) throw new Error('critic: no planner models configured');
    const userText = [
      `Task: ${input.task.title} (${input.task.kind})`,
      ...(input.task.finding ? [`Finding: ${input.task.finding}`] : []),
      ...(input.task.acceptance?.length
        ? [`Acceptance:\n${input.task.acceptance.map((a) => `- ${a}`).join('\n')}`]
        : []),
      '',
      'Repo rules:',
      input.rules || '(none provided)',
      '',
      'Diff:',
      input.diff,
    ].join('\n');
    let lastError = 'no attempts made';
    for (const model of models) {
      try {
        const response = await opts.provider.complete({
          model: model.id,
          route: model.provider,
          system: [{ text: CRITIC_SYSTEM }],
          tools: [],
          messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
          maxTokens: 1024,
          messageBreakpoints: [],
          signal: AbortSignal.timeout(timeoutMs),
        });
        const totals = usageTokenTotals(response.usage);
        opts.onUsage?.({
          taskId: input.task.id,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          usd: costUsd(response.usage, model.price),
        });
        const text = response.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start >= 0 && end > start) {
          try {
            return JSON.parse(text.slice(start, end + 1)) as unknown;
          } catch {
            // Unparseable JSON: fall through to the raw text, which the
            // pipeline's gradeCritic rejects (fail closed).
          }
        }
        return text;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    throw new Error(`critic: all models failed (last: ${lastError})`);
  };
}
