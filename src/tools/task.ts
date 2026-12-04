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
    .describe('explore (default), research, or review'),
});

export const taskTool: Tool<typeof schema> = {
  name: 'task',
  description:
    'Run a read-only question in an isolated helper agent (parallel-safe, no edits/commands).',
  schema,
  readOnly: true,
  async run(input, ctx) {
    if (!ctx.subagent) return fail('task is not available here (helpers cannot start helpers)');
    const result = await ctx.subagent(input.description, input.kind ?? 'explore');
    return ok(formatSubagentResult(result));
  },
};
