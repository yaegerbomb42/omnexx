import { ProviderError } from '../errors.js';
import { authHeaders, type EndpointAuth } from './auth-headers.js';
import { sortJsonKeys, stableJsonStringify } from './cache-pinning.js';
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

function toInput(req: CompletionRequest): { role: string; content: unknown }[] {
  const out: { role: string; content: unknown }[] = [];
  const stable = req.system.filter((b) => !b.volatile).map((b) => b.text);
  let carried = req.system.filter((b) => b.volatile).map((b) => b.text);
  if (stable.length) out.push({ role: 'system', content: stable.join('\n\n') });
  if (carried.length && !req.messages.some((m) => m.role === 'user'))
    out.push({ role: 'user', content: carried.join('\n\n') });
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      for (const b of m.content) {
        if (b.type === 'text') out.push({ role: 'assistant', content: b.text });
        else if (b.type === 'tool_use')
          out.push({
            role: 'assistant',
            content: [
              {
                type: 'function_call',
                call_id: b.id,
                name: b.name,
                arguments: stableJsonStringify(b.input ?? {}),
              },
            ],
          });
      }
      continue;
    }
    if (carried.length) {
      out.push({ role: 'user', content: carried.join('\n\n') });
      carried = [];
    }
    for (const b of m.content) {
      if (b.type === 'tool_result')
        out.push({
          role: 'user',
          content: [{ type: 'function_call_output', call_id: b.toolUseId, output: b.content }],
        });
      else if (b.type === 'text') out.push({ role: 'user', content: b.text });
      else if (b.type === 'image')
        out.push({
          role: 'user',
          content: [{ type: 'input_image', image_url: `data:${b.mediaType};base64,${b.data}` }],
        });
    }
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
 * mapped to uncached/output. Implements the Provider interface in types.ts.
 */
export class ResponsesProvider implements Provider {
  readonly name: string;
  constructor(private readonly opts: ResponsesOptions) {
    this.name = opts.name;
  }
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const sortedTools = [...req.tools].sort((a, b) => a.name.localeCompare(b.name));
    const cacheKey = req.promptCacheKey ?? req.cacheKey;
    const body = {
      model: req.model,
      input: toInput(req),
      max_output_tokens: req.maxTokens,
      ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      ...(req.turnEffort === undefined ? {} : { reasoning: { effort: openaiReasoning(req) } }),
      ...(sortedTools.length
        ? {
            tools: sortedTools.map((t) => ({
              type: 'function',
              name: t.name,
              description: t.description,
              parameters: sortJsonKeys(t.inputSchema),
            })),
            parallel_tool_calls: true,
          }
        : {}),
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
    for (const item of data.output ?? []) {
      if (item.type === 'function_call') {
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
      } else if (typeof item.text === 'string' && item.text) {
        content.push({ type: 'text', text: item.text });
      }
    }
    return {
      model: data.model ?? req.model,
      stopReason: mapStop(
        data.status,
        data.incomplete_details?.reason,
        content.some((b) => b.type === 'tool_use'),
      ),
      content,
      usage: (() => {
        const totalIn = data.usage?.input_tokens ?? 0;
        const cached = Math.min(totalIn, data.usage?.input_tokens_details?.cached_tokens ?? 0);
        return {
          uncached: Math.max(0, totalIn - cached),
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          cacheRead: cached,
          output: data.usage?.output_tokens ?? 0,
        };
      })(),
    };
  }
}
