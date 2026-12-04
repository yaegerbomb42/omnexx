import Anthropic from '@anthropic-ai/sdk';
import type {
  ContentBlockParam,
  MessageCreateParamsNonStreaming,
  MessageParam,
  TextBlockParam,
  Tool,
} from '@anthropic-ai/sdk/resources/messages/messages';
import { ProviderError } from '../errors.js';
import { compareCodeUnits, pinPrefix } from './cache-pinning.js';
import { anthropicThinking } from './turn-effort.js';
import type {
  CompletionRequest,
  CompletionResponse,
  ContentBlock,
  Provider,
  StopReason,
} from './types.js';

export interface AnthropicOptions {
  apiKey: string;
  baseURL?: string;
  cacheTtl: '5m' | '1h';
  /** TTL for system-prompt breakpoints; defaults to cacheTtl. Never shorter than cacheTtl. */
  prefixTtl?: '5m' | '1h';
  timeoutMs: number;
  /** Injectable for tests (a loopback mock); defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Extra headers on every request (Anthropic-compatible gateways). */
  headers?: Readonly<Record<string, string>> | undefined;
  /** Send the key as a bearer token instead of x-api-key (some gateways want that). */
  bearer?: boolean;
}

/**
 * Messages API with prompt caching. Order on the wire is tools → system → messages; the stable
 * prefix (tools + system) ends with a breakpoint, the cycle-state message has one, and the
 * latest message has a moving one so each turn reads the previous turn from cache (plan §4.1).
 * Retries are disabled here: the harness's own backoff (retry.ts) owns waiting.
 */
export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicOptions) {
    this.client = new Anthropic({
      ...(opts.bearer ? { apiKey: null, authToken: opts.apiKey } : { apiKey: opts.apiKey }),
      ...(opts.headers ? { defaultHeaders: { ...opts.headers } } : {}),
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      maxRetries: 0,
      timeout: opts.timeoutMs,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  buildParams(req: CompletionRequest): MessageCreateParamsNonStreaming {
    const cache = { type: 'ephemeral' as const, ttl: this.opts.cacheTtl };
    // Longer TTLs must come before shorter ones; the prefix always precedes the messages.
    const prefixTtl = this.opts.cacheTtl === '1h' ? '1h' : (this.opts.prefixTtl ?? '5m');
    const prefixCache = { type: 'ephemeral' as const, ttl: prefixTtl };
    const pinnedSystem = pinPrefix(req.system);
    // At most 4 cache_control breakpoints (Anthropic's limit): last tool, last stable system
    // block, messages[0] and messages[cachedLast] (deduped).
    const lastSysBreak = pinnedSystem.reduce((acc, b, i) => (b.cacheBreakpoint ? i : acc), -1);
    const system: TextBlockParam[] = pinnedSystem.map((b, i) => ({
      type: 'text',
      text: b.text,
      ...(i === lastSysBreak ? { cache_control: prefixCache } : {}),
    }));
    const tools: Tool[] = [...req.tools]
      .sort((a, b) => compareCodeUnits(a.name, b.name))
      .map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Tool['input_schema'],
      }));
    // Keep one breakpoint at the end of Slot 0 (`tools`) so tool schemas stay warm across cycles
    // even when Slots 1–5 (`system`) change; reserve the remaining budget (up to 2) for messages.
    const lastTool = tools.at(-1);
    if (lastTool) Object.assign(lastTool, { cache_control: prefixCache });
    const budget = 4 - (lastTool ? 1 : 0) - (lastSysBreak >= 0 ? 1 : 0);
    const wanted = [...new Set(req.messageBreakpoints)].sort((a, b) => a - b);
    // Keep the first and the latest breakpoints when over budget (latest matters most).
    const kept =
      wanted.length <= budget
        ? wanted
        : budget <= 0
          ? []
          : budget === 1
            ? wanted.slice(-1)
            : [...wanted.slice(0, 1), ...wanted.slice(-(budget - 1))];
    const breakpoints = new Set(kept);
    const messages: MessageParam[] = req.messages.flatMap((m, i) => {
      // Opaque blocks are provider-specific (thinking signatures, reasoning items):
      // only Anthropic's own go back on the wire; another provider's are dropped.
      const content = m.content
        .filter((b) => b.type !== 'opaque' || b.provider === 'anthropic')
        .map((b) => toParam(b));
      if (!content.length) return [];
      const last = content.at(-1);
      if (
        breakpoints.has(i) &&
        last &&
        last.type !== 'thinking' &&
        last.type !== 'redacted_thinking'
      ) {
        Object.assign(last, { cache_control: cache });
      }
      return [{ role: m.role, content }];
    });
    const thinking = anthropicThinking(req);
    return {
      model: req.model,
      max_tokens: req.maxTokens,
      system,
      tools,
      messages,
      ...(req.toolChoice ? { tool_choice: req.toolChoice } : {}),
      ...(thinking ? { thinking } : {}),
    };
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    let res: Anthropic.Message;
    try {
      const opts = req.signal ? { signal: req.signal } : {};
      if (req.onDelta) {
        const onDelta = req.onDelta;
        const stream = this.client.messages.stream(this.buildParams(req), opts);
        stream.on('text', (text) => {
          onDelta({ text });
        });
        res = await stream.finalMessage();
      } else res = await this.client.messages.create(this.buildParams(req), opts);
    } catch (err) {
      throw toProviderError(err);
    }
    const u = res.usage;
    const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const writeTotal = u.cache_creation_input_tokens ?? 0;
    return {
      model: res.model,
      stopReason: mapStop(res.stop_reason),
      content: res.content.map((b): ContentBlock => {
        if (b.type === 'text') return { type: 'text', text: b.text };
        if (b.type === 'tool_use')
          return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
        return { type: 'opaque', provider: 'anthropic', block: b };
      }),
      usage: {
        uncached: u.input_tokens,
        cacheWrite5m: Math.max(0, writeTotal - write1h),
        cacheWrite1h: write1h,
        cacheRead: u.cache_read_input_tokens ?? 0,
        output: u.output_tokens,
      },
    };
  }
}

function toParam(b: ContentBlock): ContentBlockParam {
  switch (b.type) {
    case 'text':
      return { type: 'text', text: b.text };
    case 'tool_use':
      return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
    case 'tool_result':
      return {
        type: 'tool_result',
        tool_use_id: b.toolUseId,
        content: b.content,
        ...(b.isError ? { is_error: true } : {}),
      };
    case 'image':
      return { type: 'image', source: { type: 'base64', media_type: b.mediaType, data: b.data } };
    case 'opaque':
      return b.block as ContentBlockParam;
  }
}

function mapStop(r: string | null): StopReason {
  switch (r) {
    case 'end_turn':
    case 'tool_use':
    case 'max_tokens':
    case 'stop_sequence':
    case 'refusal':
      return r;
    default:
      return 'other';
  }
}

export function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError(`network error talking to the Anthropic API: ${err.message}`, {
      retryable: true,
      cause: err,
    });
  }
  if (err instanceof Anthropic.APIError) {
    const status: number | undefined = (err as { status?: number }).status;
    const retryable =
      status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
    const hint =
      status === 401 || status === 403
        ? 'check the key with `omnexx doctor`; set it with `omnexx auth set anthropic`'
        : status === 400
          ? 'the request was rejected; see events.jsonl for details'
          : undefined;
    return new ProviderError(`Anthropic API error${status ? ` ${status}` : ''}: ${err.message}`, {
      retryable,
      ...(status !== undefined ? { status } : {}),
      ...(hint ? { hint } : {}),
      cause: err,
    });
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return new ProviderError('request aborted', { retryable: false, cause: err });
  }
  return new ProviderError(err instanceof Error ? err.message : String(err), {
    retryable: false,
    cause: err,
  });
}
