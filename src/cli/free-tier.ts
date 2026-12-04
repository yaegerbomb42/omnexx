import { UsageError } from '../errors.js';
import type { CliIO } from './io.js';
import { setupProvider, type SetupResult } from './provider-setup.js';

/**
 * The CLI side of the hosted free trial (infra/quota-proxy/worker.ts): get an anonymous trial
 * token so the seat is yours (and cannot be borrowed), and read back what is left of it.
 */

export const FREE_TIER_PROVIDER = 'omnexx-free';

export function freeTierUrl(io: CliIO): string {
  return (
    io.env.OMNEXX_FREE_PROXY_URL ?? 'https://omnexx-quota-proxy.yaeger-james42.workers.dev/v1'
  ).replace(/\/+$/, '');
}

const fetchOf = (io: CliIO): typeof fetch => io.fetch ?? globalThis.fetch;

interface ProxyError {
  code?: string;
  message?: string;
  retry_after_s?: number;
  keys_skipped?: number;
}

async function errorOf(res: Response): Promise<ProxyError> {
  try {
    const body = (await res.json()) as { error?: ProxyError };
    return body.error ?? {};
  } catch {
    return {};
  }
}

export interface FreeQuota {
  microRemaining: number;
  microLimit: number;
  plannerRemaining: number;
  plannerLimit: number;
  /** ms epoch of the daily reset. */
  resetAt: number;
}

/** The `x-omnexx-quota-*` headers every free-tier response carries, or undefined without them. */
export function parseQuotaHeaders(headers: Headers): FreeQuota | undefined {
  const num = (name: string): number | undefined => {
    const v = headers.get(`x-omnexx-quota-${name}`);
    const n = v === null ? NaN : Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const microRemaining = num('micro-remaining');
  const microLimit = num('micro-limit');
  const plannerRemaining = num('planner-remaining');
  const plannerLimit = num('planner-limit');
  const resetAt = Date.parse(headers.get('x-omnexx-quota-reset') ?? '');
  if (
    microRemaining === undefined ||
    microLimit === undefined ||
    plannerRemaining === undefined ||
    plannerLimit === undefined ||
    !Number.isFinite(resetAt)
  )
    return undefined;
  return { microRemaining, microLimit, plannerRemaining, plannerLimit, resetAt };
}

function inDuration(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  return mins % 60 ? `${h}h ${mins % 60}m` : `${h}h`;
}

const n = (x: number): string => x.toLocaleString('en-US');

export function formatFreeQuota(q: FreeQuota, now: number): string {
  return `free trial: ${n(q.microRemaining)} of ${n(q.microLimit)} micro tokens left · ${n(q.plannerRemaining)} of ${n(q.plannerLimit)} planner · resets in ${inDuration(q.resetAt - now)}`;
}

/**
 * One clear line for a free-tier refusal: what happened, when it clears, what to do. Pool
 * spillover is reported too, so "rate-limited" says how many pooled keys were already tried.
 */
export function describeFreeTierRefusal(
  status: number,
  err: ProxyError,
  headers: Headers,
  now: number,
): string {
  const retryS = err.retry_after_s ?? Number(headers.get('retry-after') ?? NaN);
  const when = Number.isFinite(retryS) ? ` (clears in ${inDuration(retryS * 1000)})` : '';
  const own = 'or add your own key: `omnexx providers add --url <base-url>`';
  switch (err.code) {
    case 'TRIAL_TOKEN_REQUIRED':
    case 'INVALID_TRIAL_TOKEN':
      return `free trial: this machine has no valid trial token; run \`omnexx providers add ${FREE_TIER_PROVIDER}\` to get one`;
    case 'MICRO_QUOTA_EXCEEDED':
    case 'PLANNER_QUOTA_EXCEEDED': {
      const q = parseQuotaHeaders(headers);
      const reset = q ? ` (resets in ${inDuration(q.resetAt - now)})` : when;
      return `free trial: today's ${err.code.startsWith('PLANNER') ? 'planner' : 'micro'} tokens are used up${reset}; ${own}`;
    }
    case 'SEAT_RATE_LIMITED':
      return `free trial: too many requests this minute${when}; omnexx slows down on its own`;
    case 'UPSTREAM_POOL_EXHAUSTED': {
      const skipped = err.keys_skipped ?? Number(headers.get('x-omnexx-spillover') ?? 0);
      return `free trial: all ${skipped} pooled keys are rate-limited right now${when}; ${own}`;
    }
    case 'TRIAL_SEATS_FULL':
      return `free trial: every seat is taken today${when}; ${own}`;
    case 'TRIAL_TOKENS_EXHAUSTED':
      return `free trial: this network already started its free trials today${when}; ${own}`;
    case 'TIER_UNAVAILABLE':
      return `free trial: that tier is not offered by this proxy; ${own}`;
    default:
      return `free trial: HTTP ${status}${err.message ? `: ${err.message}` : ''}`;
  }
}

export type MintResult =
  | { token: string; resetsAt: string }
  /** The proxy issues no tokens (no TRIAL_SECRET, e.g. a local dev proxy): use it tokenless. */
  | { tokenless: true };

export async function mintTrialToken(io: CliIO, baseUrl = freeTierUrl(io)): Promise<MintResult> {
  let res: Response;
  try {
    res = await fetchOf(io)(`${baseUrl}/trial`, { method: 'POST' });
  } catch (err) {
    throw new UsageError(
      `free trial: could not reach ${baseUrl} (${(err as Error).message})`,
      'check your connection, or add your own key: `omnexx providers add --url <base-url>`',
    );
  }
  if (res.status === 201) {
    const body = (await res.json().catch(() => ({}))) as { token?: unknown; resets_at?: unknown };
    if (typeof body.token === 'string' && body.token.startsWith('otk_'))
      return {
        token: body.token,
        resetsAt: typeof body.resets_at === 'string' ? body.resets_at : '',
      };
    return { tokenless: true };
  }
  const err = res.ok ? {} : await errorOf(res);
  // A real refusal from a token-issuing proxy is reported; a proxy that issues no tokens
  // (TRIAL_DISABLED, an older proxy without /trial) is simply used tokenless.
  if (err.code && err.code !== 'TRIAL_DISABLED' && err.code !== 'NOT_FOUND')
    throw new UsageError(describeFreeTierRefusal(res.status, err, res.headers, Date.now()));
  return { tokenless: true };
}

/**
 * Set up `omnexx-free`: mint a trial token and store it 0600 as the provider's key (sent as a
 * bearer token), so the seat is this machine's alone. A proxy without tokens is set up as-is.
 */
export async function setupFreeTier(io: CliIO): Promise<SetupResult> {
  const url = freeTierUrl(io);
  const minted = await mintTrialToken(io, url);
  if ('tokenless' in minted) return setupProvider(io, { provider: FREE_TIER_PROVIDER, url });
  const setup = await setupProvider(io, {
    provider: FREE_TIER_PROVIDER,
    url,
    key: minted.token,
    auth: 'bearer',
  });
  return {
    ...setup,
    message: `${setup.message}\nfree trial token saved (0600); \`omnexx providers test ${FREE_TIER_PROVIDER}\` shows what is left today`,
  };
}

/** Read the seat's quota without spending any (`GET /quota`): the line, or why it failed. */
export async function freeTierStatus(
  io: CliIO,
  baseUrl: string,
  token: string | undefined,
  now = Date.now(),
): Promise<{ ok: boolean; line: string }> {
  let res: Response;
  try {
    res = await fetchOf(io)(`${baseUrl.replace(/\/+$/, '')}/quota`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  } catch (err) {
    return {
      ok: false,
      line: `free trial: could not reach ${baseUrl} (${(err as Error).message})`,
    };
  }
  const q = res.ok ? parseQuotaHeaders(res.headers) : undefined;
  if (q) return { ok: true, line: formatFreeQuota(q, now) };
  return {
    ok: false,
    line: describeFreeTierRefusal(res.status, await errorOf(res), res.headers, now),
  };
}
