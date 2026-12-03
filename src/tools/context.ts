import { z } from 'zod';
import { notesCap, renderScope, SCOPES, writeScopeNotes, type ScopeEnv } from '../agent/scopes.js';
import { ok, type Tool, type ToolContext } from './types.js';

const schema = z.strictObject({
  action: z.enum(['read', 'update']),
  scope: z
    .enum(SCOPES)
    .describe(
      'general: goal+lessons · repo: codebase map · heat: hottest files · recent: running context',
    ),
  notes: z
    .string()
    .max(notesCap('repo'))
    .optional()
    .describe('update: your whole notes for this scope'),
});

const envOf = (ctx: ToolContext): ScopeEnv => ({
  store: ctx.store,
  repoRoot: ctx.jail.root,
  ...(ctx.runningContext ? { runningContext: ctx.runningContext } : {}),
  edited: ctx.edited,
});

export const contextTool: Tool<typeof schema> = {
  name: 'context',
  description:
    'Read a capped context scope, or rewrite its notes with update (general/repo persist across runs).',
  schema,
  readOnly: true,
  async run(input, ctx) {
    const env = envOf(ctx);
    if (input.action === 'update') {
      const stored = await writeScopeNotes(env, input.scope, input.notes ?? '');
      ctx.events.emit('context.scope_update', { scope: input.scope, chars: stored.length });
      const clipped = (input.notes ?? '').trim().length > stored.length;
      return ok(
        `${input.scope} notes saved (${stored.length} chars${clipped ? `, clipped to ${notesCap(input.scope)}` : ''})`,
      );
    }
    return ok(ctx.redactor.text(await renderScope(env, input.scope)));
  },
};
