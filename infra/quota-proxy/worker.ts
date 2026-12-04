/**
 * Omnexx Edge Quota Proxy ("Supplier of Quota" Free Hosted Tier)
 *
 * Keeps all upstream API keys (Groq / Mistral pools + frontier planner key) strictly
 * server-side in environment secrets while giving early users instant zero-config
 * access via `omnexx-free`.
 *
 * - Anonymous trial tokens: `POST /v1/trial` mints `otk_<id>.<hmac>` (signed with TRIAL_SECRET,
 *   a few per client IP per day). With TRIAL_SECRET set every call must carry a valid token, so
 *   a seat can neither be minted by rotating a header nor borrowed by guessing someone's id.
 * - Per-user fairness: daily micro/planner token caps per seat, a per-seat requests-per-minute
 *   cap so one user cannot burn the shared pool's rate limits, and `max_tokens` clamped to what
 *   the seat has left so one call cannot overshoot the cap.
 * - Per-user quota headers on every seat response (`x-omnexx-quota-*`, `retry-after` on 429),
 *   and `GET /v1/quota` to read them without spending anything.
 * - Graceful 429 spillover: a rate-limited key cools down for the upstream's Retry-After, the
 *   next key is tried, and micro traffic spills from Groq to Mistral before giving up; the
 *   response says which upstream served it and how many keys were skipped.
 * - Streaming responses are passed through as they arrive and still counted (usage chunk, or
 *   a content-length estimate when the upstream sends none), so `stream: true` is not free.
 *
 * State is per isolate (in memory); compatible with Cloudflare Workers (`export default
 * { fetch }`) and Node/Vitest. Only Web APIs are used (fetch, crypto.subtle, streams).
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
  /**
   * HMAC secret for anonymous trial tokens. When set, every call needs a token from
   * `POST /v1/trial`; when unset (local dev), the legacy `x-omnexx-trial-id` header,
   * bearer value or client IP names the seat.
   */
  TRIAL_SECRET?: string;
  /** Trial tokens one client IP may mint per UTC day (default 3). */
  TRIAL_TOKENS_PER_IP?: string;
  /** Requests per minute per seat (default 30). */
  SEAT_RPM?: string;
}

export type Tier = 'micro' | 'planner';
export type UpstreamName = 'groq' | 'mistral' | 'planner';

interface SeatUsage {
  day: string;
  microTokens: number;
  plannerTokens: number;
  /** Request timestamps in the last minute (per-seat RPM). */
  recent: number[];
}

/** One upstream's keys with per-key cooldowns. */
class UpstreamPool {
  private cursor = 0;
  private readonly cooldownUntil: number[];

  constructor(
    readonly name: UpstreamName,
    readonly baseUrl: string,
    readonly model: string,
    private readonly keys: readonly string[],
  ) {
    this.cooldownUntil = new Array<number>(keys.length).fill(0);
  }

  get size(): number {
    return this.keys.length;
  }

  pick(nowMs: number): { index: number; key: string } | undefined {
    const n = this.keys.length;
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

  coolDown(index: number, untilMs: number): void {
    this.cooldownUntil[index] = Math.max(this.cooldownUntil[index] ?? 0, untilMs);
  }

  /** When the first cooled key is usable again (ms epoch), or undefined if none is cooling. */
  nextFree(nowMs: number): number | undefined {
    const pending = this.cooldownUntil.filter((t) => t > nowMs);
    return pending.length ? Math.min(...pending) : undefined;
  }
}

export interface QuotaProxyOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const DEFAULT_COOLDOWN_MS = 60_000;
/** A rejected key (401/403) is parked for an hour instead of being retried every call. */
const BAD_KEY_COOLDOWN_MS = 3_600_000;
const RPM_WINDOW_MS = 60_000;
const TOKEN_RE = /^otk_([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{16,128})$/;

function splitKeys(raw: string | undefined): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean),
    ),
  ];
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function nextUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function header(req: Request, name: string): string | undefined {
  const v = req.headers.get(name)?.trim();
  if (!v) return undefined;
  return v;
}

function bearer(req: Request): string | undefined {
  const v = header(req, 'authorization')
    ?.replace(/^Bearer\s+/i, '')
    .trim();
  if (!v) return undefined;
  return v;
}

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
  return base64url(sig.slice(0, 24));
}

/** Constant-time string compare (both are short base64url signatures). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function jsonError(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Response {
  return json(status, { error: { code, message, ...extra } }, headers);
}

interface UsageShape {
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
}

function usageTokens(body: UsageShape): number | undefined {
  const u = body.usage;
  if (!u) return undefined;
  const total = u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

/**
 * Pass an SSE stream through unchanged while tallying its usage. Counts the last `usage`
 * chunk; with none (an upstream that ignores include_usage), estimates ~4 chars per token
 * from the streamed bytes plus the request, so streaming never bypasses the daily cap.
 */
function meteredStream(
  body: ReadableStream<Uint8Array>,
  requestChars: number,
  onDone: (tokens: number) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = '';
  let reported: number | undefined;
  let streamedChars = 0;
  const scan = (line: string): void => {
    const data = line.startsWith('data:') ? line.slice(5).trim() : '';
    if (!data || data === '[DONE]') return;
    streamedChars += data.length;
    try {
      const t = usageTokens(JSON.parse(data) as UsageShape);
      if (t !== undefined) reported = t;
    } catch {
      // A partial or non-JSON line: counted by length only.
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const l of lines) scan(l.trim());
      },
      flush() {
        if (buffer.trim()) scan(buffer.trim());
        onDone(reported ?? Math.ceil((requestChars + streamedChars) / 4));
      },
    }),
  );
}

export function createQuotaProxy(env: QuotaProxyEnv, opts: QuotaProxyOptions = {}) {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const trim = (u: string): string => u.replace(/\/+$/, '');
  const groq = new UpstreamPool(
    'groq',
    trim(env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1'),
    'llama-3.3-70b-versatile',
    splitKeys(env.GROQ_KEYS),
  );
  const mistral = new UpstreamPool(
    'mistral',
    trim(env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1'),
    'mistral-small-latest',
    splitKeys(env.MISTRAL_KEYS),
  );
  const planner = new UpstreamPool(
    'planner',
    trim(env.PLANNER_BASE_URL ?? 'https://api.openai.com/v1'),
    'gpt-4o',
    splitKeys(env.PLANNER_KEY),
  );
  /** Micro spills Groq → Mistral; the planner has its own pool. */
  const chains: Record<Tier, UpstreamPool[]> = {
    micro: [groq, mistral].filter((p) => p.size > 0),
    planner: [planner].filter((p) => p.size > 0),
  };

  const seats = new Map<string, SeatUsage>();
  const issuedPerIp = new Map<string, { day: string; count: number }>();
  const maxSeats = positiveInt(env.MAX_TRIAL_SEATS, 10);
  const caps: Record<Tier, number> = {
    micro: positiveInt(env.MICRO_DAILY_TOKENS, 100_000),
    planner: positiveInt(env.PLANNER_DAILY_TOKENS, 10_000),
  };
  const tokensPerIp = positiveInt(env.TRIAL_TOKENS_PER_IP, 3);
  const seatRpm = positiveInt(env.SEAT_RPM, 30);
  const secret = env.TRIAL_SECRET?.trim() ? env.TRIAL_SECRET.trim() : undefined;

  const used = (seat: SeatUsage, tier: Tier): number =>
    tier === 'planner' ? seat.plannerTokens : seat.microTokens;
  const remaining = (seat: SeatUsage, tier: Tier): number =>
    Math.max(0, caps[tier] - used(seat, tier));

  /** The per-user quota headers every seat response carries. */
  function quotaHeaders(seat: SeatUsage, nowMs: number): Record<string, string> {
    return {
      'x-omnexx-quota-micro-limit': String(caps.micro),
      'x-omnexx-quota-micro-remaining': String(remaining(seat, 'micro')),
      'x-omnexx-quota-planner-limit': String(caps.planner),
      'x-omnexx-quota-planner-remaining': String(remaining(seat, 'planner')),
      'x-omnexx-quota-reset': new Date(nextUtcMidnight(nowMs)).toISOString(),
    };
  }

  function clientIp(req: Request): string {
    return header(req, 'cf-connecting-ip') ?? 'anon-local';
  }

  async function mintToken(req: Request, nowMs: number): Promise<Response> {
    if (!secret)
      return jsonError(
        503,
        'TRIAL_DISABLED',
        'This proxy has no TRIAL_SECRET, so it does not issue trial tokens.',
      );
    const ip = clientIp(req);
    const day = utcDay(nowMs);
    const issued = issuedPerIp.get(ip);
    const count = issued?.day === day ? issued.count : 0;
    const resetAt = nextUtcMidnight(nowMs);
    if (count >= tokensPerIp)
      return jsonError(
        429,
        'TRIAL_TOKENS_EXHAUSTED',
        `This network already started ${tokensPerIp} free trials today. Reuse your token, or add your own key with \`omnexx providers add\`.`,
        { 'retry-after': String(Math.ceil((resetAt - nowMs) / 1000)) },
      );
    issuedPerIp.set(ip, { day, count: count + 1 });
    const id = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const token = `otk_${id}.${await hmac(secret, id)}`;
    return json(201, {
      token,
      quota: { micro: caps.micro, planner: caps.planner },
      resets_at: new Date(resetAt).toISOString(),
    });
  }

  /** The seat a request belongs to, or an error response (bad/missing token). */
  async function seatFor(req: Request): Promise<{ id: string } | { error: Response }> {
    if (!secret) {
      const id = header(req, 'x-omnexx-trial-id') ?? bearer(req) ?? header(req, 'cf-connecting-ip');
      return { id: id ?? 'anon-local' };
    }
    const token = bearer(req) ?? header(req, 'x-omnexx-trial-token');
    if (!token)
      return {
        error: jsonError(
          401,
          'TRIAL_TOKEN_REQUIRED',
          'The free trial needs a token: run `omnexx providers add omnexx-free` (it gets one for you).',
        ),
      };
    const m = TOKEN_RE.exec(token);
    const [, id = '', sig = ''] = m ?? [];
    if (!m || !safeEqual(sig, await hmac(secret, id)))
      return {
        error: jsonError(
          401,
          'INVALID_TRIAL_TOKEN',
          'That trial token is not valid: run `omnexx providers add omnexx-free` for a new one.',
        ),
      };
    return { id };
  }

  function evictStale(day: string): void {
    for (const [id, usage] of seats.entries()) if (usage.day !== day) seats.delete(id);
    for (const [ip, issued] of issuedPerIp.entries())
      if (issued.day !== day) issuedPerIp.delete(ip);
  }

  /** Cooldown for a failed key: the upstream's Retry-After (seconds or a date), else 60 s. */
  function cooldownUntil(res: Response, nowMs: number): number {
    if (res.status === 401 || res.status === 403) return nowMs + BAD_KEY_COOLDOWN_MS;
    const ra = res.headers.get('retry-after')?.trim();
    if (ra) {
      const secs = Number(ra);
      if (Number.isFinite(secs) && secs >= 0) return nowMs + Math.max(1, secs) * 1000;
      const at = Date.parse(ra);
      if (Number.isFinite(at) && at > nowMs) return at;
    }
    return nowMs + DEFAULT_COOLDOWN_MS;
  }

  async function forward(
    tier: Tier,
    seat: SeatUsage,
    parsed: Record<string, unknown>,
    rawLength: number,
    nowMs: number,
  ): Promise<Response> {
    const left = remaining(seat, tier);
    // Never let one call overshoot the seat's cap: clamp the completion budget to what is left.
    const body: Record<string, unknown> = { ...parsed };
    for (const k of ['max_tokens', 'max_completion_tokens'] as const) {
      const v = body[k];
      if (typeof v === 'number' && v > left) body[k] = left;
    }
    // With no budget given, only cap when the seat is nearly out (a big default could fail upstream).
    if (body.max_tokens === undefined && body.max_completion_tokens === undefined && left < 4096)
      body.max_tokens = left;
    const streaming = body.stream === true;
    if (streaming) {
      const so = body.stream_options;
      body.stream_options = {
        ...(typeof so === 'object' && so !== null ? so : {}),
        include_usage: true,
      };
    }
    const charge = (tokens: number): void => {
      if (tier === 'planner') seat.plannerTokens += tokens;
      else seat.microTokens += tokens;
    };

    let skipped = 0;
    const chain = chains[tier];
    for (const [hop, pool] of chain.entries()) {
      const upstreamBody = JSON.stringify({ ...body, model: pool.model });
      for (let i = 0; i < pool.size; i++) {
        const picked = pool.pick(nowMs);
        if (!picked) break;
        const res = await fetchFn(`${pool.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${picked.key}` },
          body: upstreamBody,
        });
        if (res.status === 429 || res.status === 401 || res.status === 403) {
          pool.coolDown(picked.index, cooldownUntil(res, nowMs));
          await res.body?.cancel();
          skipped += 1;
          continue;
        }
        const telemetry = {
          'x-omnexx-upstream': pool.name,
          'x-omnexx-spillover': String(skipped),
          ...(hop > 0 ? { 'x-omnexx-spilled-from': chain[0]?.name ?? '' } : {}),
        };
        if (streaming && res.ok && res.body) {
          const stream = meteredStream(res.body, rawLength, charge);
          return new Response(stream, {
            status: res.status,
            headers: {
              'content-type': res.headers.get('content-type') ?? 'text/event-stream',
              ...quotaHeaders(seat, nowMs),
              ...telemetry,
            },
          });
        }
        const text = await res.text();
        if (res.ok) {
          try {
            charge(
              usageTokens(JSON.parse(text) as UsageShape) ??
                Math.ceil((rawLength + text.length) / 4),
            );
          } catch {
            charge(Math.ceil((rawLength + text.length) / 4));
          }
        }
        return new Response(text, {
          status: res.status,
          headers: {
            'content-type': 'application/json',
            ...quotaHeaders(seat, nowMs),
            ...telemetry,
          },
        });
      }
    }

    const frees = chain.map((p) => p.nextFree(nowMs)).filter((t): t is number => t !== undefined);
    const retryS = frees.length ? Math.max(1, Math.ceil((Math.min(...frees) - nowMs) / 1000)) : 60;
    return jsonError(
      429,
      chain.length ? 'UPSTREAM_POOL_EXHAUSTED' : 'TIER_UNAVAILABLE',
      chain.length
        ? `All pooled free-tier keys are rate-limited right now; retry in ${retryS}s or run \`omnexx providers add\`.`
        : `The free ${tier} tier is not configured on this proxy. Run \`omnexx providers add\` to use your own key.`,
      {
        'retry-after': String(retryS),
        ...quotaHeaders(seat, nowMs),
        'x-omnexx-spillover': String(skipped),
      },
      { retry_after_s: retryS, keys_skipped: skipped },
    );
  }

  return {
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const nowMs = now();
      const day = utcDay(nowMs);
      evictStale(day);

      if (req.method === 'GET' && url.pathname.endsWith('/models')) {
        return json(200, {
          data: [
            { id: 'omnexx-micro', context_window: 32_768 },
            { id: 'omnexx-planner', context_window: 128_000 },
          ],
        });
      }
      if (req.method === 'POST' && url.pathname.endsWith('/trial')) return mintToken(req, nowMs);
      const isQuota = req.method === 'GET' && url.pathname.endsWith('/quota');
      const isChat = req.method === 'POST' && url.pathname.endsWith('/chat/completions');
      // Anything else (an API-flavor probe, a stray GET) is not a chat call: it must not take a
      // seat, count toward the RPM window, or reach an upstream key.
      if (!isQuota && !isChat)
        return jsonError(404, 'NOT_FOUND', `No route for ${req.method} ${url.pathname}`);

      const who = await seatFor(req);
      if ('error' in who) return who.error;

      let seat = seats.get(who.id);
      if (!seat) {
        if (req.method === 'GET' && url.pathname.endsWith('/quota')) {
          // Reading quota never takes a seat.
          return json(
            200,
            { seat: 'new', micro_remaining: caps.micro, planner_remaining: caps.planner },
            quotaHeaders({ day, microTokens: 0, plannerTokens: 0, recent: [] }, nowMs),
          );
        }
        if (seats.size >= maxSeats) {
          return jsonError(
            429,
            'TRIAL_SEATS_FULL',
            `Free hosted trial is currently at capacity (${maxSeats} active daily seats). Add your own key with \`omnexx providers add\`.`,
            { 'retry-after': String(Math.ceil((nextUtcMidnight(nowMs) - nowMs) / 1000)) },
          );
        }
        seat = { day, microTokens: 0, plannerTokens: 0, recent: [] };
        seats.set(who.id, seat);
      }

      if (req.method === 'GET' && url.pathname.endsWith('/quota')) {
        return json(
          200,
          {
            seat: 'active',
            micro_remaining: remaining(seat, 'micro'),
            planner_remaining: remaining(seat, 'planner'),
          },
          quotaHeaders(seat, nowMs),
        );
      }

      // Per-seat fairness: a sliding one-minute request window.
      seat.recent = seat.recent.filter((t) => nowMs - t < RPM_WINDOW_MS);
      if (seat.recent.length >= seatRpm) {
        const oldest = seat.recent[0] ?? nowMs;
        const retryS = Math.max(1, Math.ceil((oldest + RPM_WINDOW_MS - nowMs) / 1000));
        return jsonError(
          429,
          'SEAT_RATE_LIMITED',
          `Free trial seats are limited to ${seatRpm} requests per minute; retry in ${retryS}s.`,
          { 'retry-after': String(retryS), ...quotaHeaders(seat, nowMs) },
          { retry_after_s: retryS },
        );
      }

      let rawBody: string;
      let parsed: Record<string, unknown>;
      try {
        rawBody = await req.text();
        const value: unknown = rawBody ? JSON.parse(rawBody) : {};
        if (typeof value !== 'object' || value === null || Array.isArray(value))
          throw new Error('not an object');
        parsed = value as Record<string, unknown>;
      } catch {
        return jsonError(400, 'INVALID_JSON', 'Request body must be a JSON object');
      }

      const requestedModel = typeof parsed.model === 'string' ? parsed.model : 'omnexx-micro';
      const tier: Tier = requestedModel.includes('planner') ? 'planner' : 'micro';
      if (remaining(seat, tier) <= 0) {
        const resetS = Math.ceil((nextUtcMidnight(nowMs) - nowMs) / 1000);
        return jsonError(
          429,
          tier === 'planner' ? 'PLANNER_QUOTA_EXCEEDED' : 'MICRO_QUOTA_EXCEEDED',
          `Daily free ${tier} quota (${caps[tier]} tokens) reached. Run \`omnexx providers add\` to connect your own key.`,
          { 'retry-after': String(resetS), ...quotaHeaders(seat, nowMs) },
          { retry_after_s: resetS },
        );
      }
      seat.recent.push(nowMs);
      return forward(tier, seat, parsed, rawBody.length, nowMs);
    },
  };
}

export type QuotaProxy = ReturnType<typeof createQuotaProxy>;

/**
 * One proxy per env per isolate. Building a fresh proxy on every request (as before) dropped
 * every seat's usage, every key cooldown and every RPM window between calls, so no cap held.
 */
const proxies = new WeakMap<QuotaProxyEnv, QuotaProxy>();

export function proxyFor(env: QuotaProxyEnv, opts?: QuotaProxyOptions): QuotaProxy {
  let p = proxies.get(env);
  if (!p) {
    p = createQuotaProxy(env, opts);
    proxies.set(env, p);
  }
  return p;
}

export default {
  async fetch(request: Request, env: QuotaProxyEnv): Promise<Response> {
    return proxyFor(env).handle(request);
  },
};
