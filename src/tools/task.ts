import { z } from 'zod';
import { fail, ok, SUBAGENT_KINDS, type Tool } from './types.js';
import { formatSubagentResult } from '../agent/subagent.js';

const schema = z.strictObject({
  description: z
    .string()
    .min(10)
    .describe('What to find out and report back'),
  kind: z
    .enum(SUBAGENT_KINDS)
    .optional()
    .describe(
      'explore: find code and how it works (default); research: docs and the web; review: critique a diff or design',
    ),
});

export const taskTool: Tool<typeof schema> = {
  name: 'task',
  description:
    'Hand a read-only question to an isolated helper agent. It reads/searches/queries docs and returns a compact summary (findings, key files, confidence). Parallel calls run together. Helpers never edit or run commands.',
  schema,
  readOnly: true,
  async run(input, ctx) {
    if (!ctx.subagent) return fail('task is not available here (helpers cannot start helpers)');
    const result = await ctx.subagent(input.description, input.kind ?? 'explore');
    return ok(formatSubagentResult(result));
  },
};
