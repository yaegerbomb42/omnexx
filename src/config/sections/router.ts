import { z } from 'zod';
import { ROUTE_ACTIONS } from '../../router/actions.js';

/**
 * [router]: which model handles each action. Routing is deterministic: a pin wins, otherwise
 * the action's role chain reordered by capability fit and task stage. `kind` is kept for
 * config compatibility (`auto` and `rules` both mean deterministic routing).
 */
export const router = z
  .strictObject({
    kind: z.enum(['auto', 'rules']).default('auto'),
    /** Always use this model for an action, e.g. pin.plan = "anthropic:opus". */
    pin: z
      .partialRecord(z.enum(ROUTE_ACTIONS), z.string().regex(/^[a-z][a-z0-9_-]*:\S+$/))
      .default({}),
  })
  .prefault({});
