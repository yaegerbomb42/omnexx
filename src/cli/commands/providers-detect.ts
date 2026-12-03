import { MICRO_TOKEN_CEILING } from '../../core/trajectory-router.js';
import { authHeaders, type EndpointAuth } from '../../providers/auth-headers.js';
import type { ApiFlavor } from '../../providers/catalog.js';

/**
 * `omnexx providers add --url …`: work out what an unknown endpoint is from its base URL alone.
 *
 * 1. Model lists, in an order the URL hints at: OpenAI-style `GET {base}/models` (adding a
 *    missing /v1), Anthropic `GET /v1/models` (recognised by `has_more`/`first_id`), Gemini
 *    `GET /v1beta/models` (`models[].name`, `inputTokenLimit`).
 * 2. For OpenAI-style servers, which API they speak: a deliberately invalid tiny request
 *    (model "omnexx-probe", 1 token) to `/chat/completions` and `/responses`. A server that
 *    answers in its API's error shape has the route; nothing is generated or billed.
 * 3. With no model list, the same shape probes decide the flavor alone.
 *
 * Context windows come from the model list when the API exposes them (OpenAI-compatible
 * gateways use several field names), then a short table of well-known families, then a
 * conservative 8k fallback — small enough that an unknown model is only trusted with
 * stateless micro turns. Never throws; never needs a pricing table.
 */

export interface DetectInput {
  baseUrl: string;
  apiKey?: string | undefined;
  auth?: EndpointAuth | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  /** Check this flavor first (the person's pick). */
  flavor?: ApiFlavor | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type ContextSource = 'api' | 'known' | 'fallback';

export interface DetectedModel {
  id: string;
  context: number;
  contextSource: ContextSource;
}

export interface Detection {
  ok: boolean;
  flavor: ApiFlavor | undefined;
  /** Every API this endpoint answered in (an OpenAI server may speak both Chat and Responses). */
  speaks: ApiFlavor[];
  /** The base URL to save, possibly corrected (a missing /v1 added, Anthropic's removed). */
  baseUrl: string;
  models: DetectedModel[];
  /** One line for a person. */
  detail: string;
}

export const FALLBACK_CONTEXT = 8_192;
const PROBE_MODEL = 'omnexx-probe';
const ANTHROPIC_VERSION = '2023-06-01';

/** Well-known families, most specific first. Only used when the API doesn't say. */
const KNOWN_CONTEXT: [RegExp, number][] = [
  [/gemini-(1\.5|2|3)/i, 1_048_576],
  [/gpt-4\.1/i, 1_047_576],
  [/gpt-5/i, 400_000],
  [/claude/i, 200_000],
  [/\bo[134](-|$)|gpt-4o|gpt-4-turbo/i, 128_000],
  [/grok/i, 131_072],
  [/llama-?3\.[1-3]|llama-?4/i, 131_072],
  [/deepseek/i, 128_000],
  [/mistral-(large|medium)|codestral|devstral/i, 128_000],
  [/qwen-?3|qwen2\.5-coder/i, 131_072],
  [/kimi|moonshot|glm-4/i, 128_000],
  [/qwen|mixtral|mistral/i, 32_768],
  [/gpt-3\.5/i, 16_385],
  [/llama-?3(?!\.)|gemma/i, 8_192],
];

/** Models that can't drive a coding turn (embeddings, speech, images, moderation). */
const NOT_CHAT = /embed|whisper|tts|dall-e|image|moderation|rerank|transcribe|audio/i;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null;

interface Answer {
  status: number;
  body: unknown;
}

const positive = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;

/** The context window a model object reports, under any of the names gateways use. */
export function contextFromModel(m: Json): number | undefined {
  const nested = (k: string, f: string): unknown => (isObject(m[k]) ? m[k][f] : undefined);
  return (
    positive(m.context_length) ??
    positive(m.context_window) ??
    positive(m.max_context_length) ??
    positive(m.max_model_len) ??
    positive(m.max_input_tokens) ??
    positive(m.inputTokenLimit) ??
    positive(nested('top_provider', 'context_length')) ??
    positive(nested('meta', 'n_ctx_train')) ??
    positive(nested('meta', 'n_ctx'))
  );
}

export function knownContext(id: string): number | undefined {
  return KNOWN_CONTEXT.find(([re]) => re.test(id))?.[1];
}

function toModels(list: unknown[], idField: 'id' | 'name'): DetectedModel[] {
  return list.flatMap((m): DetectedModel[] => {
    if (!isObject(m)) return [];
    const raw = m[idField];
    if (typeof raw !== 'string' || !raw) return [];
    // Gemini lists embedding models too; keep the ones that can generate.
    const methods = m.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes('generateContent')) return [];
    const id = raw.replace(/^models\//, '');
    const api = contextFromModel(m);
    if (api) return [{ id, context: api, contextSource: 'api' }];
    const known = knownContext(id);
    return [
      known
        ? { id, context: known, contextSource: 'known' }
        : { id, context: FALLBACK_CONTEXT, contextSource: 'fallback' },
    ];
  });
}

interface Ctx {
  input: DetectInput;
  fetchFn: typeof fetch;
  timeoutMs: number;
  base: string;
  seen: { status: number; url: string }[];
}

async function call(
  c: Ctx,
  url: string,
  headers: Record<string, string>,
  body?: Json,
): Promise<Answer> {
  try {
    const res = await c.fetchFn(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json', ...headers } : headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(c.timeoutMs),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    c.seen.push({ status: res.status, url });
    return { status: res.status, body: parsed };
  } catch {
    c.seen.push({ status: 0, url });
    return { status: 0, body: undefined };
  }
}

const bearer = (c: Ctx): Record<string, string> =>
  authHeaders(c.input.apiKey, c.input.auth, c.input.headers);

const anthropicHeaders = (c: Ctx): Record<string, string> => ({
  ...(c.input.headers ?? {}),
  'anthropic-version': ANTHROPIC_VERSION,
  ...(c.input.apiKey && c.input.auth !== 'none' ? { 'x-api-key': c.input.apiKey } : {}),
});

/** A base URL with no version segment (`/v1`, `/v4`, `/v1beta`) may be missing one. */
const candidates = (base: string): string[] =>
  /\/v\d+[a-z]*$/i.test(base) ? [base] : [base, `${base}/v1`];
const anthropicRoot = (base: string): string => base.replace(/\/v1$/i, '');

/**
 * Whether an answer to a bogus-model request came from a real API route: an error object (or
 * a completion) in that API's shape; 401/403 never count. A 404 only counts when the error is about the model —
 * OpenAI and vLLM answer an unknown model with 404, while a missing route is `{"detail":
 * "Not Found"}`, HTML or nothing.
 */
const scalar = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : '';

export function answersInShape(a: Answer): boolean {
  if (a.status === 0 || a.status === 405 || !isObject(a.body)) return false;
  const b = a.body;
  const err = isObject(b.error) ? b.error : b.object === 'error' ? b : undefined;
  if (a.status === 404) {
    const said = err ? `${scalar(err.message)} ${scalar(err.code)}` : '';
    return /model/i.test(said);
  }
  // The route may exist, but a rejected key is a failure to report, not a detection.
  if (a.status === 401 || a.status === 403) return false;
  return (
    err !== undefined ||
    Array.isArray(b.choices) ||
    Array.isArray(b.output) ||
    b.object === 'response' ||
    b.type === 'error' ||
    b.type === 'message'
  );
}

async function speaksChat(c: Ctx, base: string): Promise<boolean> {
  const body = { model: PROBE_MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
  return answersInShape(await call(c, `${base}/chat/completions`, bearer(c), body));
}

async function speaksResponses(c: Ctx, base: string): Promise<boolean> {
  const body = { model: PROBE_MODEL, max_output_tokens: 16, input: 'hi' };
  return answersInShape(await call(c, `${base}/responses`, bearer(c), body));
}

function done(
  flavor: ApiFlavor,
  speaks: ApiFlavor[],
  baseUrl: string,
  models: DetectedModel[],
  note = '',
): Detection {
  const label = LABEL[flavor];
  const also = speaks.filter((f) => f !== flavor).map((f) => LABEL[f]);
  const listed = models.length ? `${models.length} models` : 'no model list (name one yourself)';
  return {
    ok: true,
    flavor,
    speaks,
    baseUrl,
    models,
    detail: `${label}${also.length ? ` (also ${also.join(', ')})` : ''}: ${listed}${note}`,
  };
}

const LABEL: Record<ApiFlavor, string> = {
  'openai-chat': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  gemini: 'Gemini',
};

async function openaiFamily(
  c: Ctx,
  base: string,
  models: DetectedModel[],
): Promise<Detection | undefined> {
  const chat = await speaksChat(c, base);
  const responses = await speaksResponses(c, base);
  const speaks: ApiFlavor[] = [
    ...(chat ? (['openai-chat'] as const) : []),
    ...(responses ? (['openai-responses'] as const) : []),
  ];
  const note = base === c.base ? '' : ' (added /v1)';
  // Chat Completions is the broadest; Responses only when it's all the server has, or asked for.
  const wantResponses = c.input.flavor === 'openai-responses' && responses;
  if (wantResponses || (responses && !chat))
    return done('openai-responses', speaks, base, models, note);
  if (chat || models.length) return done('openai-chat', speaks, base, models, note);
  return undefined;
}

async function listOpenAI(c: Ctx): Promise<Detection | undefined> {
  for (const base of candidates(c.base)) {
    const a = await call(c, `${base}/models`, bearer(c));
    if (a.status !== 200 || !isObject(a.body)) continue;
    // Anthropic-compatible gateways answer here too, in their own list shape.
    if ('has_more' in a.body || 'first_id' in a.body) return undefined;
    const list = a.body.data ?? a.body.models;
    if (Array.isArray(list)) return openaiFamily(c, base, toModels(list, 'id'));
  }
  return undefined;
}

async function listAnthropic(c: Ctx): Promise<Detection | undefined> {
  const root = anthropicRoot(c.base);
  const a = await call(c, `${root}/v1/models`, anthropicHeaders(c));
  const b = a.body;
  if (a.status !== 200 || !isObject(b) || !('has_more' in b || 'first_id' in b)) return undefined;
  const list = Array.isArray(b.data) ? b.data : [];
  return done('anthropic', ['anthropic'], root, toModels(list, 'id'));
}

async function listGemini(c: Ctx): Promise<Detection | undefined> {
  const root = c.base.replace(/\/v1(beta)?$/i, '');
  const headers = {
    ...(c.input.headers ?? {}),
    ...(c.input.apiKey ? { 'x-goog-api-key': c.input.apiKey } : {}),
  };
  const a = await call(c, `${root}/v1beta/models`, headers);
  const list = isObject(a.body) ? a.body.models : undefined;
  if (a.status !== 200 || !Array.isArray(list)) return undefined;
  return done('gemini', ['gemini'], root, toModels(list, 'name'));
}

async function shapeOnly(c: Ctx): Promise<Detection | undefined> {
  for (const base of candidates(c.base)) {
    const found = await openaiFamily(c, base, []);
    if (found) return found;
  }
  const root = anthropicRoot(c.base);
  const body = { model: PROBE_MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
  const a = await call(c, `${root}/v1/messages`, anthropicHeaders(c), body);
  return answersInShape(a) ? done('anthropic', ['anthropic'], root, []) : undefined;
}

function failure(c: Ctx): Detection {
  const pick =
    c.seen.find((s) => s.status === 401 || s.status === 403) ??
    c.seen.find((s) => s.status === 429 || s.status >= 500) ??
    c.seen.find((s) => s.status !== 0);
  const detail = !pick
    ? `couldn't reach ${c.base}: is the URL right and the server running?`
    : pick.status === 401 || pick.status === 403
      ? `${pick.status} from ${pick.url}: the key was rejected or isn't allowed there`
      : `nothing at ${c.base} answered as OpenAI, Anthropic or Gemini (last: ${pick.status} from ${pick.url})`;
  return { ok: false, flavor: undefined, speaks: [], baseUrl: c.base, models: [], detail };
}

/** Detect an endpoint's API flavor, the base URL to save, and its models with context windows. */
export async function detectEndpoint(input: DetectInput): Promise<Detection> {
  const base = input.baseUrl.trim().replace(/\/+$/, '');
  const c: Ctx = {
    input,
    fetchFn: input.fetch ?? fetch,
    timeoutMs: input.timeoutMs ?? 8_000,
    base,
    seen: [],
  };
  if (!/^https?:\/\/[^\s/]+/i.test(base))
    return { ...failure(c), detail: 'the URL must start with http:// or https://' };
  const steps =
    input.flavor === 'gemini' || /generativelanguage\.googleapis\.com|\/v1beta$/i.test(base)
      ? [listGemini]
      : input.flavor === 'anthropic' || /anthropic/i.test(base)
        ? [listAnthropic, listOpenAI, listGemini]
        : [listOpenAI, listAnthropic, listGemini];
  for (const step of [...steps, shapeOnly]) {
    const found = await step(c);
    if (found) return found;
    // Nothing reachable at all: don't keep knocking.
    if (c.seen.length && c.seen.every((s) => s.status === 0)) break;
  }
  return failure(c);
}

/** Small/fast names: the micro executor's natural picks. */
const FAST = /mini|flash|haiku|nano|lite|small|instant|turbo|\b[1-9]b\b|-[1-9]b\b|8b/i;

/**
 * Suggest models for the two trajectory roles. The planner wants the biggest window (it holds
 * the whole task); the micro executor runs stateless turns under MICRO_TOKEN_CEILING, so a small,
 * fast model is the better buy. A model whose window can't hold a planner turn (≤ the ceiling)
 * is only ever offered as micro.
 */
export function suggestRoles(models: readonly DetectedModel[]): {
  planner?: DetectedModel;
  micro?: DetectedModel;
} {
  const chat = models.filter((m) => !NOT_CHAT.test(m.id));
  const big = chat.filter((m) => m.context > MICRO_TOKEN_CEILING);
  const planner = [...big].sort(
    (a, b) => b.context - a.context || Number(FAST.test(a.id)) - Number(FAST.test(b.id)),
  )[0];
  const rest = chat.filter((m) => m !== planner);
  const pool = rest.length ? rest : chat;
  const micro =
    pool.filter((m) => FAST.test(m.id)).sort((a, b) => a.context - b.context)[0] ??
    [...pool].sort((a, b) => a.context - b.context)[0];
  return { ...(planner ? { planner } : {}), ...(micro ? { micro } : {}) };
}
