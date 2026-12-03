import { describe, expect, it } from 'vitest';
import worker, { createQuotaProxy, type QuotaProxyEnv } from '../../../infra/quota-proxy/worker.js';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const BASE = 'https://api.omnexx.org/v1';

interface Call {
  url: string;
  auth: string;
  body: Record<string, unknown>;
}

/** A fake upstream: `reply` decides each call's response; every call is recorded. */
function upstream(reply: (c: Call, n: number) => Response) {
  const calls: Call[] = [];
  const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const c: Call = {
      url: url instanceof Request ? url.url : url.toString(),
      auth: headers.authorization ?? '',
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
    };
    calls.push(c);
    return Promise.resolve(reply(c, calls.length));
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (tokens = 100) =>
  Response.json({ usage: { total_tokens: tokens }, choices: [{ message: { content: 'ok' } }] });

function chat(headers: Record<string, string>, body: Record<string, unknown> = {}): Request {
  return new Request(`${BASE}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'omnexx-micro', messages: [], ...body }),
  });
}

const errCode = async (r: Response): Promise<string> =>
  ((await r.json()) as { error: { code: string } }).error.code;

describe('quota proxy: state survives between requests', () => {
  it('the Workers entry point keeps seats across calls, so the daily cap holds', async () => {
    const env: QuotaProxyEnv = { MICRO_DAILY_TOKENS: '150' };
    // No keys: the tier is unavailable, but the seat and its quota headers still persist.
    const r1 = await worker.fetch(chat({ 'x-omnexx-trial-id': 'a' }), env);
    expect(await errCode(r1)).toBe('TIER_UNAVAILABLE');
    const q = await worker.fetch(
      new Request(`${BASE}/quota`, { headers: { 'x-omnexx-trial-id': 'a' } }),
      env,
    );
    expect(((await q.json()) as { seat: string }).seat).toBe('active');
  });
});

describe('quota proxy: anonymous trial tokens', () => {
  const env: QuotaProxyEnv = {
    GROQ_KEYS: 'g1',
    TRIAL_SECRET: 'test-secret',
    TRIAL_TOKENS_PER_IP: '2',
  };
  const mint = (ip = '1.2.3.4') =>
    new Request(`${BASE}/trial`, { method: 'POST', headers: { 'cf-connecting-ip': ip } });

  it('mints a signed token that then opens a seat', async () => {
    const up = upstream(() => ok());
    const proxy = createQuotaProxy(env, { now: () => T0, fetchImpl: up.fetchImpl });
    const r = await proxy.handle(mint());
    expect(r.status).toBe(201);
    const { token, quota, resets_at } = (await r.json()) as {
      token: string;
      quota: { micro: number };
      resets_at: string;
    };
    expect(token).toMatch(/^otk_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(quota.micro).toBe(100_000);
    expect(resets_at).toBe('2026-12-04T00:00:00.000Z');
    const used = await proxy.handle(chat({ authorization: `Bearer ${token}` }));
    expect(used.status).toBe(200);
    // The pooled key, never the trial token, goes upstream.
    expect(up.calls[0]?.auth).toBe('Bearer g1');
  });

  it('refuses a missing, forged or tampered token, and legacy ids', async () => {
    const proxy = createQuotaProxy(env, {
      now: () => T0,
      fetchImpl: upstream(() => ok()).fetchImpl,
    });
    const { token } = (await (await proxy.handle(mint())).json()) as { token: string };
    const tampered = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(await errCode(await proxy.handle(chat({})))).toBe('TRIAL_TOKEN_REQUIRED');
    expect(await errCode(await proxy.handle(chat({ 'x-omnexx-trial-id': 'someone' })))).toBe(
      'TRIAL_TOKEN_REQUIRED',
    );
    const forged = await proxy.handle(
      chat({ authorization: 'Bearer otk_AAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB' }),
    );
    expect(forged.status).toBe(401);
    expect(await errCode(forged)).toBe('INVALID_TRIAL_TOKEN');
    expect(await errCode(await proxy.handle(chat({ authorization: `Bearer ${tampered}` })))).toBe(
      'INVALID_TRIAL_TOKEN',
    );
    // Also accepted in its own header.
    expect((await proxy.handle(chat({ 'x-omnexx-trial-token': token }))).status).toBe(200);
  });

  it('caps tokens per client IP per day, then resets at UTC midnight', async () => {
    let now = T0;
    const proxy = createQuotaProxy(env, { now: () => now });
    expect((await proxy.handle(mint())).status).toBe(201);
    expect((await proxy.handle(mint())).status).toBe(201);
    const third = await proxy.handle(mint());
    expect(third.status).toBe(429);
    expect(await errCode(third)).toBe('TRIAL_TOKENS_EXHAUSTED');
    expect(third.headers.get('retry-after')).toBe(String(12 * 3600));
    expect((await proxy.handle(mint('5.6.7.8'))).status).toBe(201);
    now = Date.UTC(2026, 11, 4, 0, 0, 1);
    expect((await proxy.handle(mint())).status).toBe(201);
  });

  it('does not issue tokens without TRIAL_SECRET', async () => {
    const r = await createQuotaProxy({}).handle(mint());
    expect(r.status).toBe(503);
    expect(await errCode(r)).toBe('TRIAL_DISABLED');
  });
});

describe('quota proxy: per-user quota headers and fairness', () => {
  it('every seat response says what is left and when it resets', async () => {
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1', MICRO_DAILY_TOKENS: '1000' },
      { now: () => T0, fetchImpl: upstream(() => ok(250)).fetchImpl },
    );
    const r = await proxy.handle(chat({ 'x-omnexx-trial-id': 'a' }));
    expect(r.headers.get('x-omnexx-quota-micro-limit')).toBe('1000');
    // Counted after the call: the 250 tokens it just used are already off.
    expect(r.headers.get('x-omnexx-quota-micro-remaining')).toBe('750');
    expect(r.headers.get('x-omnexx-quota-planner-remaining')).toBe('10000');
    expect(r.headers.get('x-omnexx-quota-reset')).toBe('2026-12-04T00:00:00.000Z');
    const q = await proxy.handle(
      new Request(`${BASE}/quota`, { headers: { 'x-omnexx-trial-id': 'a' } }),
    );
    expect(await q.json()).toEqual({
      seat: 'active',
      micro_remaining: 750,
      planner_remaining: 10_000,
    });
  });

  it('reading quota never takes one of the limited seats', async () => {
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1', MAX_TRIAL_SEATS: '1' },
      { now: () => T0, fetchImpl: upstream(() => ok()).fetchImpl },
    );
    const peek = await proxy.handle(
      new Request(`${BASE}/quota`, { headers: { 'x-omnexx-trial-id': 'peeker' } }),
    );
    expect(((await peek.json()) as { seat: string }).seat).toBe('new');
    expect((await proxy.handle(chat({ 'x-omnexx-trial-id': 'worker' }))).status).toBe(200);
    expect(await errCode(await proxy.handle(chat({ 'x-omnexx-trial-id': 'peeker' })))).toBe(
      'TRIAL_SEATS_FULL',
    );
  });

  it('one seat cannot hog the pool: a per-seat requests-per-minute window', async () => {
    let now = T0;
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1', SEAT_RPM: '2' },
      { now: () => now, fetchImpl: upstream(() => ok()).fetchImpl },
    );
    const a = { 'x-omnexx-trial-id': 'hog' };
    expect((await proxy.handle(chat(a))).status).toBe(200);
    now += 10_000;
    expect((await proxy.handle(chat(a))).status).toBe(200);
    now += 10_000;
    const limited = await proxy.handle(chat(a));
    expect(limited.status).toBe(429);
    expect(await errCode(limited)).toBe('SEAT_RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('40');
    // Others are unaffected, and the hog gets back in once the window slides.
    expect((await proxy.handle(chat({ 'x-omnexx-trial-id': 'polite' }))).status).toBe(200);
    now = T0 + 60_001;
    expect((await proxy.handle(chat(a))).status).toBe(200);
  });

  it('clamps max_tokens to what the seat has left so one call cannot overshoot', async () => {
    const up = upstream(() => ok(900));
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1', MICRO_DAILY_TOKENS: '1000' },
      { now: () => T0, fetchImpl: up.fetchImpl },
    );
    const a = { 'x-omnexx-trial-id': 'a' };
    await proxy.handle(chat(a, { max_tokens: 8000 }));
    expect(up.calls[0]?.body.max_tokens).toBe(1000);
    await proxy.handle(chat(a, { max_completion_tokens: 8000 }));
    expect(up.calls[1]?.body.max_completion_tokens).toBe(100);
    const out = await proxy.handle(chat(a));
    expect(await errCode(out)).toBe('MICRO_QUOTA_EXCEEDED');
    expect(out.headers.get('x-omnexx-quota-micro-remaining')).toBe('0');
    expect(out.headers.get('retry-after')).toBe(String(12 * 3600));
  });

  it('only chat completions reach an upstream; probes of other routes take no seat', async () => {
    const up = upstream(() => ok());
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1', MAX_TRIAL_SEATS: '1' },
      { now: () => T0, fetchImpl: up.fetchImpl },
    );
    const probe = await proxy.handle(
      new Request(`${BASE}/messages`, {
        method: 'POST',
        headers: { 'x-omnexx-trial-id': 'prober' },
        body: '{}',
      }),
    );
    expect(probe.status).toBe(404);
    expect(up.calls).toHaveLength(0);
    expect((await proxy.handle(chat({ 'x-omnexx-trial-id': 'real' }))).status).toBe(200);
  });

  it('rejects a body that is not a JSON object', async () => {
    const proxy = createQuotaProxy({ GROQ_KEYS: 'g1' });
    const r = await proxy.handle(
      new Request(`${BASE}/chat/completions`, { method: 'POST', body: '[1,2]' }),
    );
    expect(r.status).toBe(400);
  });
});

describe('quota proxy: graceful 429 spillover with telemetry', () => {
  it('cools rate-limited Groq keys for their Retry-After and spills micro to Mistral', async () => {
    let now = T0;
    const up = upstream((c) =>
      c.url.includes('groq')
        ? new Response('slow down', { status: 429, headers: { 'retry-after': '7' } })
        : ok(),
    );
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1,g2', MISTRAL_KEYS: 'm1' },
      { now: () => now, fetchImpl: up.fetchImpl },
    );
    const a = { 'x-omnexx-trial-id': 'a' };
    const r = await proxy.handle(chat(a));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-omnexx-upstream')).toBe('mistral');
    expect(r.headers.get('x-omnexx-spillover')).toBe('2');
    expect(r.headers.get('x-omnexx-spilled-from')).toBe('groq');
    expect(up.calls.map((c) => c.auth)).toEqual(['Bearer g1', 'Bearer g2', 'Bearer m1']);
    expect(up.calls[2]?.body.model).toBe('mistral-small-latest');
    // Within the cooldown Groq is not retried at all.
    now += 5_000;
    await proxy.handle(chat(a));
    expect(up.calls.slice(3).map((c) => c.auth)).toEqual(['Bearer m1']);
    // After it, Groq is tried again first.
    now += 3_000;
    await proxy.handle(chat(a));
    expect(up.calls[4]?.auth).toBe('Bearer g1');
  });

  it('when every key is limited, answers 429 with the real time until one frees up', async () => {
    const up = upstream(
      (c) =>
        new Response('', {
          status: 429,
          headers: { 'retry-after': c.auth.includes('m1') ? '30' : '12' },
        }),
    );
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'g1', MISTRAL_KEYS: 'm1' },
      { now: () => T0, fetchImpl: up.fetchImpl },
    );
    const r = await proxy.handle(chat({ 'x-omnexx-trial-id': 'a' }));
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('12');
    expect(r.headers.get('x-omnexx-spillover')).toBe('2');
    expect(r.headers.get('x-omnexx-quota-micro-remaining')).toBe('100000');
    const body = (await r.json()) as {
      error: { code: string; retry_after_s: number; keys_skipped: number };
    };
    expect(body.error).toMatchObject({
      code: 'UPSTREAM_POOL_EXHAUSTED',
      retry_after_s: 12,
      keys_skipped: 2,
    });
  });

  it('parks a rejected key for an hour instead of retrying it every call', async () => {
    let now = T0;
    const up = upstream((c) => (c.auth.includes('bad') ? new Response('', { status: 401 }) : ok()));
    const proxy = createQuotaProxy(
      { GROQ_KEYS: 'bad,good' },
      { now: () => now, fetchImpl: up.fetchImpl },
    );
    const a = { 'x-omnexx-trial-id': 'a' };
    for (let i = 0; i < 3; i++) {
      now += 61_000;
      expect((await proxy.handle(chat(a))).status).toBe(200);
    }
    expect(up.calls.filter((c) => c.auth === 'Bearer bad')).toHaveLength(1);
  });

  it('says plainly when a tier has no keys on this proxy', async () => {
    const proxy = createQuotaProxy({ GROQ_KEYS: 'g1' });
    const r = await proxy.handle(chat({ 'x-omnexx-trial-id': 'a' }, { model: 'omnexx-planner' }));
    expect(r.status).toBe(429);
    expect(await errCode(r)).toBe('TIER_UNAVAILABLE');
  });
});

describe('quota proxy: streaming is passed through and still metered', () => {
  const sse = (lines: string[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          const enc = new TextEncoder();
          // Split mid-line to exercise the line buffer.
          const text = lines.map((l) => `data: ${l}\n\n`).join('');
          const mid = Math.floor(text.length / 2);
          c.enqueue(enc.encode(text.slice(0, mid)));
          c.enqueue(enc.encode(text.slice(mid)));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

  it('charges the usage chunk the proxy asks the upstream for', async () => {
    const up = upstream(() =>
      sse([
        JSON.stringify({ choices: [{ delta: { content: 'hel' } }] }),
        JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }),
        JSON.stringify({ choices: [], usage: { total_tokens: 321 } }),
        '[DONE]',
      ]),
    );
    const proxy = createQuotaProxy({ GROQ_KEYS: 'g1' }, { now: () => T0, fetchImpl: up.fetchImpl });
    const a = { 'x-omnexx-trial-id': 'a' };
    const r = await proxy.handle(chat(a, { stream: true }));
    expect(r.headers.get('content-type')).toBe('text/event-stream');
    expect(up.calls[0]?.body.stream_options).toEqual({ include_usage: true });
    const text = await r.text();
    expect(text).toContain('"content":"hel"');
    expect(text).toContain('[DONE]');
    const q = await proxy.handle(new Request(`${BASE}/quota`, { headers: a }));
    expect(((await q.json()) as { micro_remaining: number }).micro_remaining).toBe(100_000 - 321);
  });

  it('estimates usage when the upstream streams none, so streaming is never free', async () => {
    const up = upstream(() =>
      sse([JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(400) } }] }), '[DONE]']),
    );
    const proxy = createQuotaProxy({ GROQ_KEYS: 'g1' }, { now: () => T0, fetchImpl: up.fetchImpl });
    const a = { 'x-omnexx-trial-id': 'a' };
    await (await proxy.handle(chat(a, { stream: true }))).text();
    const q = await proxy.handle(new Request(`${BASE}/quota`, { headers: a }));
    const left = ((await q.json()) as { micro_remaining: number }).micro_remaining;
    expect(left).toBeLessThan(100_000 - 100);
  });
});
