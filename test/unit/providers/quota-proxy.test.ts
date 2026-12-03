import { describe, expect, it } from 'vitest';
import { createQuotaProxy } from '../../../infra/quota-proxy/worker.js';

describe('Omnexx Edge Quota Proxy', () => {
  it('rotates upstream pool keys on 429 and tracks per-seat daily quota', async () => {
    const seenAuth: string[] = [];
    const nowMs = 1_700_000_000_000;
    const proxy = createQuotaProxy(
      {
        GROQ_KEYS: 'gsk_1,gsk_2',
        MICRO_DAILY_TOKENS: '1000',
        MAX_TRIAL_SEATS: '2',
      },
      {
        now: () => nowMs,
        fetchImpl: (_url, init) => {
          const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
          seenAuth.push(auth);
          if (auth.includes('gsk_1')) {
            return Promise.resolve(new Response('rate limit', { status: 429 }));
          }
          return Promise.resolve(
            Response.json({
              model: 'llama-3.3-70b-versatile',
              usage: { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 },
              choices: [{ message: { content: 'ok' } }],
            }),
          );
        },
      },
    );

    const makeReq = (seat: string) =>
      new Request('https://api.omnexx.org/v1/chat/completions', {
        method: 'POST',
        headers: { 'x-omnexx-trial-id': seat },
        body: JSON.stringify({ model: 'omnexx-micro', messages: [] }),
      });

    // First call hits 429 on gsk_1, rotates to gsk_2 and succeeds (600 tokens used).
    const r1 = await proxy.handle(makeReq('user-a'));
    expect(r1.status).toBe(200);
    expect(seenAuth).toEqual(['Bearer gsk_1', 'Bearer gsk_2']);

    // Second call uses remaining 400 budget and succeeds (total 1200 >= 1000 cap).
    const r2 = await proxy.handle(makeReq('user-a'));
    expect(r2.status).toBe(200);

    // Third call from user-a hits MICRO_QUOTA_EXCEEDED.
    const r3 = await proxy.handle(makeReq('user-a'));
    expect(r3.status).toBe(429);
    const err3 = (await r3.json()) as { error: { code: string } };
    expect(err3.error.code).toBe('MICRO_QUOTA_EXCEEDED');

    // Second seat user-b succeeds; third concurrent seat user-c is capped at MAX_TRIAL_SEATS=2.
    expect((await proxy.handle(makeReq('user-b'))).status).toBe(200);
    const rFull = await proxy.handle(makeReq('user-c'));
    expect(rFull.status).toBe(429);
    expect(((await rFull.json()) as { error: { code: string } }).error.code).toBe(
      'TRIAL_SEATS_FULL',
    );
  });
});
