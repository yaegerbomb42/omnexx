import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createQuotaProxy, type QuotaProxyEnv } from '../../../infra/quota-proxy/worker.js';
import { findProviderKey } from '../../../src/auth/keys.js';
import { providersTest } from '../../../src/cli/commands/providers.js';
import {
  describeFreeTierRefusal,
  formatFreeQuota,
  freeTierStatus,
  mintTrialToken,
  parseQuotaHeaders,
  setupFreeTier,
} from '../../../src/cli/free-tier.js';
import type { CliIO } from '../../../src/cli/io.js';
import { loadConfig } from '../../../src/config/load.js';
import { resolvePaths } from '../../../src/core/paths.js';
import { UsageError } from '../../../src/errors.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

const URL_BASE = 'http://proxy.test/v1';

/** The CLI talking to the real worker in-process: the contract between the two sides. */
async function rig(env: QuotaProxyEnv) {
  const upstreamCalls: string[] = [];
  const proxy = createQuotaProxy(env, {
    fetchImpl: ((url: string | URL | Request) => {
      upstreamCalls.push(url instanceof Request ? url.url : url.toString());
      return Promise.resolve(
        Response.json({ usage: { total_tokens: 1200 }, choices: [{ message: { content: 'ok' } }] }),
      );
    }) as typeof fetch,
  });
  let text = '';
  const stdout = new PassThrough();
  stdout.on('data', (c: Buffer) => {
    text += c.toString('utf8');
  });
  const io: CliIO = {
    stdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    env: await isolatedEnv({ OMNEXX_FREE_PROXY_URL: URL_BASE }),
    cwd: await tempDir(),
    isTTY: false,
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      proxy.handle(new Request(input, init))) as typeof fetch,
  };
  return { io, proxy, upstreamCalls, out: () => text };
}

describe('free tier, CLI side', () => {
  it('setup mints a trial token, stores it 0600 as the key, and status reads the seat', async () => {
    const { io, proxy } = await rig({ GROQ_KEYS: 'g1', TRIAL_SECRET: 's3cret' });
    const setup = await setupFreeTier(io);
    expect(setup.name).toBe('omnexx-free');
    expect(setup.message).toMatch(/free trial token saved \(0600\)/);
    expect(setup.message).not.toMatch(/otk_/);
    const stored = await findProviderKey(resolvePaths(io.env), io.env, 'omnexx-free');
    expect(stored?.key).toMatch(/^otk_/);
    const { config } = await loadConfig({ cwd: io.cwd, env: io.env });
    const ep = config.providers.endpoints['omnexx-free'];
    expect(ep?.base_url).toBe(URL_BASE);
    // Sent as a bearer token (not the catalog's "none"), so the proxy sees it.
    expect(ep?.auth).not.toBe('none');

    const before = await freeTierStatus(io, URL_BASE, stored?.key, Date.UTC(2026, 11, 3, 18));
    expect(before).toEqual({
      ok: true,
      line: expect.stringMatching(
        /^free trial: 100,000 of 100,000 micro tokens left · 10,000 of 10,000 planner · resets in/,
      ) as unknown as string,
    });
    // Spend through the proxy with the stored token, then read again.
    await proxy.handle(
      new Request(`${URL_BASE}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${stored?.key ?? ''}` },
        body: JSON.stringify({ model: 'omnexx-micro', messages: [] }),
      }),
    );
    const after = await freeTierStatus(io, URL_BASE, stored?.key);
    expect(after.line).toMatch(/98,800 of 100,000 micro/);
  });

  it('a proxy that issues no tokens is set up tokenless (no key stored)', async () => {
    const { io } = await rig({ GROQ_KEYS: 'g1' });
    await setupFreeTier(io);
    expect(await findProviderKey(resolvePaths(io.env), io.env, 'omnexx-free')).toBeUndefined();
  });

  it('a network out of trials gets a clear usage error, not a stack', async () => {
    const { io } = await rig({ TRIAL_SECRET: 's', TRIAL_TOKENS_PER_IP: '1' });
    await mintTrialToken(io);
    const err = await mintTrialToken(io).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toMatch(/already started its free trials today \(clears in/);
    expect((err as Error).message).toMatch(/omnexx providers add --url/);
  });

  it('an unreachable proxy is a usage error naming the URL', async () => {
    const { io } = await rig({});
    const down: CliIO = {
      ...io,
      fetch: (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch,
    };
    await expect(mintTrialToken(down)).rejects.toThrow(/could not reach http:\/\/proxy\.test\/v1/);
    expect((await freeTierStatus(down, URL_BASE, undefined)).ok).toBe(false);
  });

  it('status explains a missing or bad token', async () => {
    const { io } = await rig({ GROQ_KEYS: 'g1', TRIAL_SECRET: 's' });
    const r = await freeTierStatus(
      io,
      URL_BASE,
      'otk_AAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB',
    );
    expect(r).toEqual({
      ok: false,
      line: 'free trial: this machine has no valid trial token; run `omnexx providers add omnexx-free` to get one',
    });
  });

  it('`providers test omnexx-free` runs the call and prints what is left today', async () => {
    const { io, out } = await rig({ GROQ_KEYS: 'g1', TRIAL_SECRET: 's' });
    await setupFreeTier(io);
    const code = await providersTest(io, 'omnexx-free');
    expect(out()).toMatch(/free trial: [\d,]+ of 100,000 micro tokens left/);
    expect(code).toBe(0);
  });
});

describe('free-tier refusals read clearly', () => {
  const now = Date.UTC(2026, 11, 3, 12);
  const h = (o: Record<string, string>) => new Headers(o);

  it('pool spillover says how many keys were tried and when it clears', () => {
    expect(
      describeFreeTierRefusal(
        429,
        { code: 'UPSTREAM_POOL_EXHAUSTED', retry_after_s: 12, keys_skipped: 29 },
        h({}),
        now,
      ),
    ).toBe(
      'free trial: all 29 pooled keys are rate-limited right now (clears in 1m); or add your own key: `omnexx providers add --url <base-url>`',
    );
  });

  it('daily quota uses the reset header', () => {
    const line = describeFreeTierRefusal(
      429,
      { code: 'PLANNER_QUOTA_EXCEEDED' },
      h({
        'x-omnexx-quota-micro-remaining': '5',
        'x-omnexx-quota-micro-limit': '100000',
        'x-omnexx-quota-planner-remaining': '0',
        'x-omnexx-quota-planner-limit': '10000',
        'x-omnexx-quota-reset': '2026-12-04T00:00:00.000Z',
      }),
      now,
    );
    expect(line).toMatch(/today's planner tokens are used up \(resets in 12h\)/);
  });

  it('rate limit, seats full, unknown code', () => {
    expect(
      describeFreeTierRefusal(429, { code: 'SEAT_RATE_LIMITED' }, h({ 'retry-after': '40' }), now),
    ).toMatch(/too many requests this minute \(clears in 1m\)/);
    expect(describeFreeTierRefusal(429, { code: 'TRIAL_SEATS_FULL' }, h({}), now)).toMatch(
      /every seat is taken today/,
    );
    expect(describeFreeTierRefusal(502, { message: 'bad gateway' }, h({}), now)).toBe(
      'free trial: HTTP 502: bad gateway',
    );
  });

  it('quota headers parse only when complete', () => {
    expect(parseQuotaHeaders(h({ 'x-omnexx-quota-micro-remaining': '1' }))).toBeUndefined();
    const q = parseQuotaHeaders(
      h({
        'x-omnexx-quota-micro-remaining': '83400',
        'x-omnexx-quota-micro-limit': '100000',
        'x-omnexx-quota-planner-remaining': '10000',
        'x-omnexx-quota-planner-limit': '10000',
        'x-omnexx-quota-reset': '2026-12-03T18:12:00.000Z',
      }),
    );
    expect(q && formatFreeQuota(q, now)).toBe(
      'free trial: 83,400 of 100,000 micro tokens left · 10,000 of 10,000 planner · resets in 6h 12m',
    );
  });
});
