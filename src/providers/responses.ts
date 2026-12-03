import { ProviderError } from '../errors.js';
import { authHeaders, type EndpointAuth } from './auth-headers.js';
import { compareCodeUnits, sortJsonKeys, stableJsonStringify } from './cache-pinning.js';
import { openaiReasoning } from './turn-effort.js';
import type {
  CompletionRequest,
  CompletionResponse,
  ContentBlock,
  Provider,
  StopReason,
} from './types.js';

export interface ResponsesOptions {
  name: string;
  baseUrl: string;
  apiKey: string | undefined;
  timeoutMs: number;
  fetch?: typeof fetch;
  auth?: EndpointAuth | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
}

interface ResponsesOutputItem {
  type?: string;
  text?: string;
  name?: string;
  arguments?: string;
  call_id?: string;
  id?: string;
  content?: { type?: string; text?: string }[];
  summary?: { type?: string; text?: string }[];
  encrypted_content?: string;
}
interface ResponsesBody {
  model?: string;
  status?: string;
  incomplete_details?: { reason?: string };
  output?: ResponsesOutputItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string };
}

type InputItem = Record<string, unknown>;

/**
 * Map our provider-neutral conversation to Responses input items. Function calls and
 * their outputs are top-level items (the canonical Responses shape), reasoning items
 * captured from earlier turns replay through their encrypted content (the provider is
 * stateless: `store: false`, so an id-only reasoning reference names nothing server-side
 * and is dropped), and volatile system blocks ride the first user item so the stable
 * system text stays a byte-stable cached prefix — the same discipline as the Chat
 * Completions adapter.
 */
function reasoningItem(block: unknown): InputItem | undefined {
  if (typeof block !== 'object' || block === null) return undefined;
  const b = block as Record<string, unknown>;
  if (b.type !== 'reasoning') return b;
  const encrypted = b.encrypted_content;
  if (typeof encrypted !== 'string' || !encrypted) return undefined;
  const summary = Array.isArray(b.summary) && b.summary.length ? { summary: b.summary } : {};
  return { type: 'reasoning', encrypted_content: encrypted, ...summary };
}
function toInput(req: CompletionRequest): InputItem[] {
  const out: InputItem[] = [];
  const stable = req.system.filter((b) => !b.volatile).map((b) => b.text);
  let carried = req.system.filter((b) => b.volatile).map((b) => b.text);
  if (stable.length) out.push({ role: 'system', content: stable.join('\n\n') });
  if (carried.length && !req.messages.some((m) => m.role === 'user'))
    out.push({ role: 'user', content: carried.join('\n\n') });
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const texts: string[] = [];
      const flush = (): void => {
        if (texts.length)
          out.push({
            role: 'assistant',
            content: texts.map((text) => ({ type: 'output_text', text })),
          });
        texts.length = 0;
      };
      for (const b of m.content) {
        if (b.type === 'text') {
          if (b.text) texts.push(b.text);
        } else if (b.type === 'tool_use') {
          flush();
          out.push({
            type: 'function_call',
            call_id: b.id,
            name: b.name,
            arguments: stableJsonStringify(b.input ?? {}),
          });
        } else if (b.type === 'opaque' && b.provider === 'responses') {
          const item = reasoningItem(b.block);
          if (item) {
            flush();
            out.push(item);
          }
        }
      }
      flush();
      continue;
    }
    const parts: InputItem[] = [];
    const texts: string[] = [...carried];
    carried = [];
    const flush = (): void => {
      if (texts.length) parts.push({ type: 'input_text', text: texts.join('\n\n') });
      texts.length = 0;
      if (parts.length) out.push({ role: 'user', content: [...parts] });
      parts.length = 0;
    };
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        flush();
        out.push({
          type: 'function_call_output',
          call_id: b.toolUseId,
          output: b.isError ? `ERROR: ${b.content}` : b.content,
        });
      } else if (b.type === 'text') texts.push(b.text);
      else if (b.type === 'image') {
        if (texts.length) {
          parts.push({ type: 'input_text', text: texts.join('\n\n') });
          texts.length = 0;
        }
        parts.push({
          type: 'input_image',
          image_url: `data:${b.mediaType};base64,${b.data}`,
        });
      }
    }
    flush();
  }
  return out;
}

function mapStop(
  status: string | undefined,
  reason: string | undefined,
  hasCalls: boolean,
): StopReason {
  if (hasCalls) return 'tool_use';
  if (status === 'completed') return 'end_turn';
  if (reason === 'max_output_tokens') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  return 'other';
}

/**
 * OpenAI Responses API provider (`kind = "responses"` endpoint). One POST to
 * `{base_url}/responses` with input items, tools as function tools, and usage
 * mapped to uncached/cacheRead/output. Cache discipline mirrors the Chat
 * Completions adapter: stable system prefix, volatile blocks carried into the
 * first user item, sorted tools, stable JSON, `prompt_cache_key` routing.
 * Fully stateless: `store: false` with `reasoning.encrypted_content` included,
 * so reasoning state round-trips through the conversation instead of server
 * storage. Implements the Provider interface in types.ts.
 */
export class ResponsesProvider implements Provider {
  readonly name: string;
  constructor(private readonly opts: ResponsesOptions) {
    this.name = opts.name;
  }
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const body = {
      model: req.model,
      input: toInput(req),
      max_output_tokens: req.maxTokens,
      // Stateless: nothing is stored server-side, and reasoning items come back with
      // their encrypted content so the next turn can replay them (see reasoningItem).
      store: false,
      include: ['reasoning.encrypted_content'],
      ...(req.turnEffort === undefined ? {} : { reasoning: { effort: openaiReasoning(req) } }),
      ...(req.tools.length
        ? {
            tools: [...req.tools]
              .sort((a, b) => compareCodeUnits(a.name, b.name))
              .map((t) => ({
                type: 'function',
                name: t.name,
                description: t.description,
                parameters: sortJsonKeys(t.inputSchema) as Record<string, unknown>,
              })),
            parallel_tool_calls: true,
          }
        : {}),
      ...(req.toolChoice?.type === 'tool'
        ? { tool_choice: { type: 'function', name: req.toolChoice.name } }
        : req.toolChoice?.type === 'none' && req.tools.length
          ? { tool_choice: 'none' }
          : {}),
      ...(req.promptCacheKey ? { prompt_cache_key: req.promptCacheKey } : {}),
    };
    const signals = [AbortSignal.timeout(this.opts.timeoutMs), ...(req.signal ? [req.signal] : [])];
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${this.opts.baseUrl.replace(/\/+$/, '')}/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...authHeaders(this.opts.apiKey, this.opts.auth, this.opts.headers),
        },
        body: stableJsonStringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (req.signal?.aborted)
        throw new ProviderError('request aborted', { retryable: false, cause: err });
      throw new ProviderError(`network error talking to ${this.name}: ${(err as Error).message}`, {
        retryable: true,
        cause: err,
      });
    }
    let data: ResponsesBody;
    try {
      data = (await res.json()) as ResponsesBody;
    } catch (err) {
      const isAbort =
        err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError');
      if (isAbort)
        throw new ProviderError(`${this.name} timed out reading the response`, {
          retryable: true,
          cause: err,
        });
      throw new ProviderError(`${this.name} returned non-JSON (HTTP ${res.status})`, {
        retryable: res.status >= 500,
        status: res.status,
        cause: err,
      });
    }
    if (!res.ok) {
      const s = res.status;
      throw new ProviderError(
        `${this.name} error ${s}: ${data.error?.message ?? 'request failed'}`,
        {
          retryable: s === 408 || s === 409 || s === 429 || s >= 500,
          status: s,
          ...(s === 401 || s === 403 ? { hint: `check the key for ${this.name}` } : {}),
        },
      );
    }
    const content: ContentBlock[] = [];
    let reasoning = '';
    for (const item of data.output ?? []) {
      if (item.type === 'reasoning') {
        // Replay next turn through the encrypted content (stateless: the id alone
        // names nothing the server kept); the summary doubles as visible reasoning.
        if (item.encrypted_content || item.id)
          content.push({
            type: 'opaque',
            provider: 'responses',
            block: {
              type: 'reasoning',
              ...(item.id ? { id: item.id } : {}),
              summary: item.summary ?? [],
              ...(item.encrypted_content ? { encrypted_content: item.encrypted_content } : {}),
            },
          });
        const summary = (item.summary ?? []).map((s) => s.text ?? '').join('');
        if (summary) reasoning += summary;
      } else if (item.type === 'function_call') {
        let input: unknown;
        try {
          input = JSON.parse(
            item.arguments === undefined || item.arguments === '' ? '{}' : item.arguments,
          );
        } catch {
          input = { _unparseable_arguments: item.arguments ?? '' };
        }
        content.push({
          type: 'tool_use',
          id: item.call_id ?? item.id ?? 'call_0',
          name: item.name ?? '',
          input,
        });
      } else if (item.type === 'message') {
        for (const part of item.content ?? []) {
          if (part.type === 'output_text' && part.text)
            content.push({ type: 'text', text: part.text });
        }
      } else if (typeof item.text === 'string' && item.text) {
        content.push({ type: 'text', text: item.text });
      }
    }
    const inputTokens = data.usage?.input_tokens ?? 0;
    const cached = Math.min(inputTokens, data.usage?.input_tokens_details?.cached_tokens ?? 0);
    return {
      model: data.model ?? req.model,
      stopReason: mapStop(
        data.status,
        data.incomplete_details?.reason,
        content.some((b) => b.type === 'tool_use'),
      ),
      content,
      ...(reasoning ? { reasoning } : {}),
      usage: {
        uncached: inputTokens - cached,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRead: cached,
        output: data.usage?.output_tokens ?? 0,
      },
    };
  }
}
