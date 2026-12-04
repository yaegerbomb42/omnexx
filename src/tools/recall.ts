import { z } from 'zod';
import { bm25, runHistory } from '../agent/recall.js';
import { ok, type Tool } from './types.js';

const schema = z.strictObject({
  query: z.string().min(2).describe('Words to look for'),
  limit: z.number().int().min(1).max(10).optional().describe('Results to return (default 5)'),
});

const SNIPPET_CHARS = 800;

export const recallTool: Tool<typeof schema> = {
  name: 'recall',
  description:
    "Search this run's full history (progress, evidence, lessons, logs, transcript). Use before redoing work.",
  schema,
  readOnly: true,
  concurrent: true,
  async run(input, ctx) {
    const hits = bm25(await runHistory(ctx.store), input.query, input.limit ?? 5);
    if (!hits.length) return ok(`nothing in the run history matches "${input.query}"`);
    return ok(
      hits
        .map(({ doc }) => {
          const t = ctx.redactor.text(doc.text.trim());
          return `## ${doc.source}\n${t.length > SNIPPET_CHARS ? `${t.slice(0, SNIPPET_CHARS)}…` : t}`;
        })
        .join('\n\n'),
    );
  },
};
