import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/load.js';
import type { ConfigInput } from '../../../src/config/schema.js';
import { planNodeSchema } from '../../../src/core/plan.js';
import { resolveChain, type ResolvedModel } from '../../../src/providers/pricing.js';
import { listCandidates, unfit } from '../../../src/router/candidates.js';
import { cycleAction, cycleRoute } from '../../../src/router/classify.js';
import { escalationChain, ModelRouter } from '../../../src/router/router.js';

const BASE: ConfigInput = {
  models: {
    planner: 'anthropic:opus',
    worker: ['anthropic:sonnet', 'local:qwen-coder'],
    cheap: 'local:qwen-small',
    extra: ['local:llava'],
    profiles: {
      'local:qwen-coder': { quality: 'mid', speed: 'fast', tags: ['code'] },
      'local:llava': { vision: true, tools: false, quality: 'low' },
    },
  },
  providers: { endpoints: { local: { base_url: 'http://localhost:11434/v1', free: true } } },
};

function setup(input: ConfigInput) {
  const config = defaultConfig(input);
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const router = new ModelRouter({
    config,
    roleChains: {
      planner: resolveChain(config.models.planner, config),
      worker: resolveChain(config.models.worker, config),
      cheap: resolveChain(config.models.cheap, config),
    },
    events: {
      emit: (type: string, data: Record<string, unknown>) => events.push({ type, data }),
    } as never,
    now: () => 0,
  });
  return { config, router, events };
}

const ids = (chain: { provider: string; id: string }[]): string[] =>
  chain.map((m) => `${m.provider}:${m.id}`);

describe('candidates', () => {
  it('lists every configured model once, with role-derived quality unless profiled', () => {
    const c = listCandidates(defaultConfig(BASE));
    expect(c.map((x) => x.ref)).toEqual([
      'anthropic:opus',
      'anthropic:sonnet',
      'local:qwen-coder',
      'local:qwen-small',
      'local:llava',
    ]);
    expect(c.find((x) => x.ref === 'anthropic:opus')).toMatchObject({
      quality: 'high',
      speed: 'slow',
    });
    expect(c.find((x) => x.ref === 'local:qwen-coder')).toMatchObject({
      quality: 'mid',
      speed: 'fast',
    });
    const llava = c.find((x) => x.ref === 'local:llava');
    expect(llava && unfit(llava, { tools: true })).toBe('no tool use');
  });
});

describe('ModelRouter', () => {
  it('uses the role chain, keeping it as failover', async () => {
    const { router, events } = setup(BASE);
    const d = await router.pick({ action: 'edit-small', needs: { tools: true } });
    expect(d.by).toBe('rules');
    expect(ids(d.chain)).toEqual(['anthropic:claude-sonnet-5-5', 'local:qwen-coder']);
    expect(events[0]).toMatchObject({
      type: 'route.decision',
      data: { action: 'edit-small', by: 'rules' },
    });
  });

  it('never routes to a model that lacks a needed capability', async () => {
    const { router } = setup(BASE);
    const d = await router.pick({
      action: 'edit-large',
      needs: { tools: true, minQuality: 'mid' },
    });
    expect(d.by).toBe('rules');
    expect(ids(d.chain)).toEqual(['anthropic:claude-sonnet-5-5', 'local:qwen-coder']);
  });

  it('honours pins and the rules kind', async () => {
    const pinned = setup({ ...BASE, router: { pin: { plan: 'local:qwen-coder' } } });
    const d = await pinned.router.pick({ action: 'plan' });
    expect(d.by).toBe('pin');
    expect(ids(d.chain)[0]).toBe('local:qwen-coder');
    const rules = setup({ ...BASE, router: { kind: 'rules' } });
    expect(rules.router.mode).toBe('rules');
    expect((await rules.router.pick({ action: 'edit-small' })).by).toBe('rules');
  });

  it('routes planning to the planner chain and escalated tasks away from the usual worker', async () => {
    const { router } = setup(BASE);
    expect(ids((await router.pick({ action: 'plan' })).chain)).toEqual([
      'anthropic:claude-opus-5-5',
    ]);
    const task = planNodeSchema.parse({
      id: 'M1.T01',
      title: 'add login',
      type: 'task',
      parentId: 'M1',
      escalated: true,
    });
    const d = await router.pick(cycleRoute(task));
    expect(ids(d.chain)[0]).toBe('anthropic:claude-opus-5-5');
    expect(ids(d.chain).at(-1)).toMatch(/sonnet/);
  });

  it('escalation never starts with the model the task was stuck on', () => {
    const m = (id: string) => ({ provider: 'p', id }) as unknown as ResolvedModel;
    const chain = escalationChain({ planner: [m('a'), m('b')], worker: [m('a'), m('c')] });
    expect(chain.map((x) => x.id)).toEqual(['b', 'c', 'a']);
    expect(escalationChain({ planner: [m('a')], worker: [m('a')] }).map((x) => x.id)).toEqual([
      'a',
    ]);
  });
});

describe('cycleAction', () => {
  const t = (over: Record<string, unknown>) =>
    planNodeSchema.parse({
      id: 'M1.T01',
      title: 'something',
      type: 'task',
      parentId: 'M1',
      ...over,
    });
  it('maps kind, size and failures to actions', () => {
    expect(cycleAction(t({ size: 'S' }))).toBe('edit-small');
    expect(cycleAction(t({ size: 'L' }))).toBe('edit-large');
    expect(cycleAction(t({ kind: 'tests' }))).toBe('write-tests');
    expect(cycleAction(t({ kind: 'migration' }))).toBe('refactor');
    expect(cycleAction(t({ kind: 'investigate' }))).toBe('read-explore');
    expect(cycleAction(t({ consecutiveRejections: 1 }))).toBe('debug-failure');
  });
});

describe('smart pool routing', () => {
  it('guesses tiers from model names', async () => {
    const { guessFromName } = await import('../../../src/router/candidates.js');
    expect(guessFromName('p:gpt-oss-120b')).toEqual({ quality: 'high', speed: 'slow' });
    expect(guessFromName('p:qwen3.5-9b')).toEqual({ quality: 'low', speed: 'fast' });
    expect(guessFromName('p:gemini-2.5-flash')).toEqual({ quality: 'low', speed: 'fast' });
    expect(guessFromName('p:codestral-latest')).toEqual({ quality: 'mid', speed: 'normal' });
    expect(guessFromName('p:something')).toBeUndefined();
  });

  it('never routes to a model that is out of quota', async () => {
    const pool = ['local:big-120b', 'local:small-8b', 'local:coder-32b'];
    const config = defaultConfig({
      models: { planner: pool, worker: pool, cheap: pool },
      providers: { endpoints: { local: { base_url: 'http://localhost:11434/v1', free: true } } },
    });
    const chain = resolveChain(pool, config);
    const router = new ModelRouter({
      config,
      roleChains: { planner: chain, worker: chain, cheap: chain },
      now: () => 0,
      modelExhausted: (r) => r === 'local:big-120b',
    });
    const d = await router.pick({ action: 'edit-large' });
    expect(d.by).toBe('rules');
    expect(ids(d.chain)).not.toContain('local:big-120b');
    expect(ids(d.chain)).toEqual(expect.arrayContaining(['local:small-8b', 'local:coder-32b']));
  });
});
