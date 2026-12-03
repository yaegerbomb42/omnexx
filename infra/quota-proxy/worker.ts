/**
 * Omnexx Edge Quota Proxy ("Supplier of Quota" Free Hosted Tier)
 *
 * Keeps all upstream API keys (Groq / Mistral pools + frontier planner key) strictly
 * server-side in environment secrets while giving 5-10 early users instant zero-config
 * access via `omnexx-free`.
 *
 * Compatible with Cloudflare Workers (`export default { fetch }`) and Node/Vitest.
 */

export interface QuotaProxyEnv {
  /** Comma-separated Groq keys (e.g. your 14-key pool). */
  GROQ_KEYS?: string;
  /** Comma-separated Mistral keys (e.g. your 15-key pool). */
  MISTRAL_KEYS?: string;
  /** Optional frontier planner key (Anthropic/OpenAI/OpenRouter). */
  PLANNER_KEY?: string;
  PLANNER_BASE_URL?: string;
  GROQ_BASE_URL?: string;
  MISTRAL_BASE_URL?: string;
  /** Concurrent daily trial seat limit (default 10). */
  MAX_TRIAL_SEATS?: string;
  /** Daily micro-tier token cap per seat (default 100,000). */
  MICRO_DAILY_TOKENS?: string;
  /** Daily planner-tier token cap per seat (default 10,000). */
  PLANNER_DAILY_TOKENS?: string;
}

interface SeatUsage {
  day: string;
  microTokens: number;
  plannerTokens: number;
}

class UpstreamPool {
  private cursor = 0;
  private readonly cooldownUntil: number[];

  constructor(private readonly keys: readonly string[]) {
    this.cooldownUntil = new Array<number>(keys.length).fill(0);
  }

  get size(): number {
    return this.keys.length;
  }

  pick(nowMs: number): { index: number; key: string } | undefined {
    const n = this.keys.length;
    if (n === 0) return undefined;
    for (let i = 0; i < n; i++) {
      const idx = (this.cursor + i) % n;
      if ((this.cooldownUntil[idx] ?? 0) <= nowMs) {
        this.cursor = (idx + 1) % n;
        const key = this.keys[idx];
        if (key) return { index: idx, key };
      }
    }
    return undefined;
  }

  coolDown(index: number, nowMs: number, ms = 60_000): void {
    this.cooldownUntil[index] = nowMs + ms;
  }
}

export interface QuotaProxyOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function splitKeys(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((k) => k.trim()).filter(Boolean))];
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function createQuotaProxy(env: QuotaProxyEnv, opts: QuotaProxyOptions = {}) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const groqPool = new UpstreamPool(splitKeys(env.GROQ_KEYS));
  const mistralPool = new UpstreamPool(splitKeys(env.MISTRAL_KEYS));
  const plannerPool = new UpstreamPool(splitKeys(env.PLANNER_KEY));
  const seats = new Map<string, SeatUsage>();

  const maxSeats = Number(env.MAX_TRIAL_SEATS ?? 10);
  const microCap = Number(env.MICRO_DAILY_TOKENS ?? 100_000);
  const plannerCap = Number(env.PLANNER_DAILY_TOKENS ?? 10_000);

  return {
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'omnexx-micro', context_window: 32_768 },
              { id: 'omnexx-planner', context_window: 128_000 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const nowMs = now();
      const day = utcDay(nowMs);
      // Evict stale seat entries from previous UTC days.
      for (const [id, usage] of seats.entries()) {
        if (usage.day !== day) seats.delete(id);
      }

      const seatId =
        req.headers.get('x-omnexx-trial-id')?.trim() ??
        req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ??
        req.headers.get('cf-connecting-ip') ??
        'anon-local';

      let seat = seats.get(seatId);
      if (!seat) {
        if (seats.size >= maxSeats) {
          return jsonError(
            429,
            'TRIAL_SEATS_FULL',
            `Free hosted trial is currently at capacity (${maxSeats} active daily seats). Add your own key with \`omnexx providers add\`.`,
          );
        }
        seat = { day, microTokens: 0, plannerTokens: 0 };
        seats.set(seatId, seat);
      }

      let rawBody: string;
      let parsed: { model?: string };
      try {
        rawBody = await req.text();
        parsed = rawBody ? (JSON.parse(rawBody) as { model?: string }) : {};
      } catch {
        return jsonError(400, 'INVALID_JSON', 'Request body must be valid JSON');
      }

      const requestedModel = parsed.model ?? 'omnexx-micro';
      const isPlanner = requestedModel.includes('planner');

      if (isPlanner && seat.plannerTokens >= plannerCap) {
        return jsonError(
          429,
          'PLANNER_QUOTA_EXCEEDED',
          `Daily free planner quota (${plannerCap} tokens) reached. Run \`omnexx providers add\` to connect your own key.`,
        );
      }
      if (!isPlanner && seat.microTokens >= microCap) {
        return jsonError(
          429,
          'MICRO_QUOTA_EXCEEDED',
          `Daily free micro quota (${microCap} tokens) reached. Run \`omnexx providers add\` to connect your own key.`,
        );
      }

      const pool = isPlanner
        ? plannerPool
        : groqPool.size > 0
          ? groqPool
          : mistralPool;
      const upstreamBase = (
        isPlanner
          ? env.PLANNER_BASE_URL ?? 'https://api.openai.com/v1'
          : groqPool.size > 0
            ? env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1'
            : env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1'
      ).replace(/\/+$/, '');
      const upstreamModel = isPlanner
        ? 'gpt-4o'
        : groqPool.size > 0
          ? 'llama-3.3-70b-versatile'
          : 'mistral-small-latest';

      const upstreamBody = JSON.stringify({ ...parsed, model: upstreamModel });
      const attempts = Math.max(1, pool.size);

      for (let i = 0; i < attempts; i++) {
        const picked = pool.pick(nowMs);
        if (!picked) break;
        const upstreamRes = await fetchFn(`${upstreamBase}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${picked.key}`,
          },
          body: upstreamBody,
        });
        if (upstreamRes.status === 429) {
          pool.coolDown(picked.index, nowMs);
          continue;
        }
        const text = await upstreamRes.text();
        try {
          const bodyJson = JSON.parse(text) as {
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
          };
          const used =
            bodyJson.usage?.total_tokens ??
            (bodyJson.usage?.prompt_tokens ?? 0) + (bodyJson.usage?.completion_tokens ?? 0);
          if (isPlanner) seat.plannerTokens += used;
          else seat.microTokens += used;
        } catch {
          // Non-JSON or error response still returns upstream status cleanly.
        }
        return new Response(text, {
          status: upstreamRes.status,
          headers: { 'content-type': 'application/json' },
        });
      }

      return jsonError(
        429,
        'UPSTREAM_POOL_EXHAUSTED',
        'All pooled free-tier keys are temporarily rate-limited. Retry shortly or run `omnexx providers add`.',
      );
    },
  };
}

export default {
  async fetch(request: Request, env: QuotaProxyEnv): Promise<Response> {
    return createQuotaProxy(env).handle(request);
  },
};
