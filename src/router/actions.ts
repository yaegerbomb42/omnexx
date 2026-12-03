/**
 * What a model call is for. The router picks a model per action; the set is stable so routing
 * logs stay comparable across versions. Routing happens per cycle or side call, never per turn:
 * switching models mid-cycle would throw away the prompt cache.
 */
export const ROUTE_ACTIONS = [
  'plan',
  'replan',
  'split',
  'read-explore',
  'edit-small',
  'edit-large',
  'refactor',
  'debug-failure',
  'write-tests',
  'docs',
  'summarize',
  'compact',
  'browser-step',
  'review-diff',
  'intent-infer',
  'beyond-ideate',
  'commit-message',
] as const;
export type RouteAction = (typeof ROUTE_ACTIONS)[number];

export type Role = 'planner' | 'worker' | 'cheap';

/** The role whose chain handles an action when nothing better is known (today's behaviour). */
export const ACTION_ROLE: Record<RouteAction, Role> = {
  plan: 'planner',
  replan: 'planner',
  split: 'planner',
  'intent-infer': 'planner',
  'beyond-ideate': 'planner',
  'review-diff': 'planner',
  'read-explore': 'worker',
  'edit-small': 'worker',
  'edit-large': 'worker',
  refactor: 'worker',
  'debug-failure': 'worker',
  'write-tests': 'worker',
  docs: 'worker',
  'browser-step': 'worker',
  summarize: 'cheap',
  compact: 'cheap',
  'commit-message': 'cheap',
};
