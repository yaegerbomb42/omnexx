import { estimateTokens } from '../core/tokens.js';
import { ProviderError } from '../errors.js';
import { stableJsonStringify } from './cache-pinning.js';
import {
  estimateGeminiContentsTokens,
  type GeminiCacheManager,
} from './gemini-cache.js';
import { toGeminiTools } from './gemini-schema.js';
import { geminiThinking } from './turn-effort.js';
import type {
  CompletionRequest,
  CompletionResponse,
  ContentBlock,
  Provider,
  StopReason,
} from './types.js';

export interface GeminiOptions {
  apiKey: string | undefined;
  /** e.g. https://generativelanguage.googleapis.com (tests inject a loopback URL). */
  baseUrl?: string;
  timeoutMs: number;
  fetch?: typeof fetch;
  headers?: Readonly<Record<string, string>> | undefined;
  cacheManager?: GeminiCacheManager;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name?: string; args?: unknown };
  functionResponse?: { name?: string; response?: unknown };
  inlineData?: { mimeType: string; data: string };
}
interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}
interface GeminiResponse {
  candidates?: { content?: GeminiContent; finishReason?: string }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  error?: { message?: string };
}

/** Opaque payload for Gemini-only continuity data (thought signatures, thought parts). */
interface GeminiOpaque {
  thoughtSignature?: string;
  part?: GeminiPart;
}

function geminiOpaque(b: ContentBlock): GeminiOpaque | undefined {
  if (b.type !== 'opaque' || b.provider !== 'gemini') return undefined;
  return b.block as GeminiOpaque;
}

/** One message as a Gemini content turn; undefined when nothing in it is sendable. */
function messageContent(m: CompletionRequest['messages'][number], nameForId: Map<string, string>): GeminiContent | undefined {
  const parts: GeminiPart[] = [];
  if (m.role === 'assistant') {
    let last: GeminiPart | undefined;
    for (const b of m.content) {
      if (b.type === 'text' && b.text) {
        last = { text: b.text };
        parts.push(last);
      } else if (b.type === 'tool_use') {
        last = { functionCall: { name: b.name, args: b.input ?? {} } };
        parts.push(last);
      } else {
        const opaque = geminiOpaque(b);
        if (opaque?.part) {
          last = opaque.part;
          parts.push(last);
        } else if (opaque?.thoughtSignature && last) {
          // Gemini 3 wants the signature back on the part it arrived with.
          last.thoughtSignature = opaque.thoughtSignature;
        }
      }
    }
    return parts.length ? { role: 'model', parts } : undefined;
  }
  for (const b of m.content) {
    if (b.type === 'tool_result')
      parts.push({
        functionResponse: {
          name: nameForId.get(b.toolUseId) ?? b.toolUseId,
          response: b.isError ? { error: b.content } : { result: b.content },
        },
      });
    else if (b.type === 'text') parts.push({ text: b.text });
    else if (b.type === 'image')
      parts.push({ inlineData: { mimeType: b.mediaType, data: b.data } });
  }
  return parts.length ? { role: 'user', parts } : undefined;
}

/** Every message mapped, aligned by index (undefined = nothing sendable). */
function mapMessages(req: CompletionRequest): (GeminiContent | undefined)[] {
  const nameForId = new Map<string, string>();
  for (const m of req.messages) {
    if (m.role !== 'assistant') continue;
    for (const b of m.content) {
      if (b.type === 'tool_use') nameForId.set(b.id, b.name);
    }
  }
  return req.messages.map((m) => messageContent(m, nameForId));
}

/** Volatile system text rides the first user content, after any cached prefix. */
function prependVolatile(contents: GeminiContent[], volatileTexts: readonly string[]): GeminiContent[] {
  if (!volatileTexts.length) return contents;
  const parts = volatileTexts.map((text) => ({ text }));
  const firstUser = contents.findIndex((c) => c.role === 'user');
  if (firstUser === -1) return [{ role: 'user', parts }, ...contents];
  return contents.map((c, i) =>
    i === firstUser ? { ...c, parts: [...parts, ...(c.parts ?? [])] } : c,
  );
}

function mapStop(r: string | undefined, hasCalls: boolean): StopReason {
  if (hasCalls || r === 'TOOL_CALL' || r === 'FUNCTION_CALL') return 'tool_use';
  if (r === 'STOP') return 'end_turn';
  if (r === 'MAX_TOKENS') return 'max_tokens';
  if (r === 'SAFETY' || r === 'BLOCKLIST' || r === 'PROHIBITED_CONTENT') return 'refusal';
  return 'other';
}

/**
 * Native Gemini provider: `generateContent` with function calling and usage
 * metadata. Plain `fetch`, no SDK. Cache discipline mirrors the other
 * adapters: stable system text in `system_instruction`, volatile blocks in
 * the first user content (never dropped, even with an explicit cache entry),
 * sorted tool declarations with schemas rewritten into Gemini's OpenAPI
 * subset, stable JSON on the wire, and explicit context caching over the
 * stable message prefix when it clears 32k tokens. Implements the Provider
 * interface in types.ts.
 */
export class GeminiProvider implements Provider {
  readonly name = 'gemini';
  constructor(private readonly opts: GeminiOptions) {}

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const base = (this.opts.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(
      /\/+$/,
      '',
    );

    const stableSystem = req.system.filter((b) => !b.volatile);
    const volatileTexts = req.system.filter((b) => b.volatile).map((b) => b.text);
    const mapped = mapMessages(req);
    const allContents = mapped.filter((c): c is GeminiContent => c !== undefined);

    // The cacheable prefix ends at the last model turn at or before the last
    // message breakpoint, so the live request continues with a user turn.
    const cachedLast = req.messageBreakpoints.length
      ? Math.max(...req.messageBreakpoints)
      : -1;
    let prefixCount = 0;
    if (allContents[0]?.role === 'user') {
      let seen = 0;
      for (let i = 0; i <= Math.min(cachedLast, mapped.length - 1); i++) {
        const c = mapped[i];
        if (!c) continue;
        seen++;
        if (c.role === 'model') prefixCount = seen;
      }
    }
    const prefixContents = allContents.slice(0, prefixCount);

    let cacheEntry: { name: string } | undefined;
    let sendContents = allContents;
    if (this.opts.cacheManager && prefixCount < allContents.length) {
      const estimatedTokens =
        estimateTokens(stableSystem.map((b) => b.text).join('\n\n')) +
        estimateTokens(stableJsonStringify(toGeminiTools(req.tools))) +
        estimateGeminiContentsTokens(prefixContents);
      const resolved = await this.opts.cacheManager.getOrCreateCache({
        model: req.model,
        system: req.system,
        tools: req.tools,
        contents: prefixContents,
        estimatedTokens,
        timeoutMs: this.opts.timeoutMs,
      });
      if (resolved) {
        cacheEntry = resolved.entry;
        sendContents = allContents.slice(resolved.covered);
      }
    }
    const contents = prependVolatile(sendContents, volatileTexts);

    const tools = cacheEntry ? [] : toGeminiTools(req.tools);
    const toolConfig =
      req.tools.length && req.toolChoice?.type === 'tool'
        ? { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [req.toolChoice.name] } }
        : req.tools.length && req.toolChoice?.type === 'none'
          ? { functionCallingConfig: { mode: 'NONE' } }
          : undefined;
    const body: Record<string, unknown> = {
      ...(cacheEntry ? { cachedContent: cacheEntry.name } : {}),
      ...(!cacheEntry && stableSystem.length
        ? { system_instruction: { parts: stableSystem.map((b) => ({ text: b.text })) } }
        : {}),
      contents,
      ...(tools.length ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      generationConfig: {
        maxOutputTokens: req.maxTokens,
        ...(geminiThinking(req) ? { thinkingConfig: geminiThinking(req) } : {}),
      },
    };
    const signals = [AbortSignal.timeout(this.opts.timeoutMs), ...(req.signal ? [req.signal] : [])];
    const url = `${base}/v1beta/models/${encodeURIComponent(req.model)}:generateContent`;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.opts.headers ?? {}),
          ...(this.opts.apiKey ? { 'x-goog-api-key': this.opts.apiKey } : {}),
        },
        body: stableJsonStringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (req.signal?.aborted)
        throw new ProviderError('request aborted', { retryable: false, cause: err });
      throw new ProviderError(`network error talking to gemini: ${(err as Error).message}`, {
        retryable: true,
        cause: err,
      });
    }
    let data: GeminiResponse;
    try {
      data = (await res.json()) as GeminiResponse;
    } catch (err) {
      const isAbort =
        err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError');
      if (isAbort)
        throw new ProviderError('gemini timed out reading the response', {
          retryable: true,
          cause: err,
        });
      throw new ProviderError(`gemini returned non-JSON (HTTP ${res.status})`, {
        retryable: res.status >= 500,
        status: res.status,
        cause: err,
      });
    }
    if (!res.ok) {
      const s = res.status;
      if (s === 404 && cacheEntry) {
        this.opts.cacheManager?.invalidate(cacheEntry.name);
      }
      throw new ProviderError(`gemini error ${s}: ${data.error?.message ?? 'request failed'}`, {
        retryable: s === 408 || s === 409 || s === 429 || s >= 500,
        status: s,
        ...(s === 401 || s === 403 ? { hint: 'check the key for gemini' } : {}),
      });
    }
    const cand = data.candidates?.[0];
    const content: ContentBlock[] = [];
    let reasoning = '';
    // Ids stay unique across turns (seeded by the calls already in history), so
    // functionResponse name resolution never confuses two turns' calls.
    let callSeq = 0;
    for (const m of req.messages)
      for (const b of m.content) if (b.type === 'tool_use') callSeq++;
    for (const p of cand?.content?.parts ?? []) {
      if (p.thought) {
        if (p.text) reasoning += p.text;
        if (p.text || p.thoughtSignature)
          content.push({
            type: 'opaque',
            provider: 'gemini',
            block: {
              part: {
                ...(p.text ? { text: p.text } : {}),
                thought: true,
                ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
              },
            } satisfies GeminiOpaque,
          });
        continue;
      }
      if (typeof p.text === 'string' && p.text) {
        content.push({ type: 'text', text: p.text });
        if (p.thoughtSignature)
          content.push({
            type: 'opaque',
            provider: 'gemini',
            block: { thoughtSignature: p.thoughtSignature } satisfies GeminiOpaque,
          });
      }
      if (p.functionCall) {
        content.push({
          type: 'tool_use',
          id: `call_${callSeq++}`,
          name: p.functionCall.name ?? '',
          input: p.functionCall.args ?? {},
        });
        if (p.thoughtSignature)
          content.push({
            type: 'opaque',
            provider: 'gemini',
            block: { thoughtSignature: p.thoughtSignature } satisfies GeminiOpaque,
          });
      }
    }
    const cachedTokens = data.usageMetadata?.cachedContentTokenCount ?? 0;
    const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const uncached = Math.max(0, promptTokens - cachedTokens);
    return {
      model: req.model,
      stopReason: mapStop(
        cand?.finishReason,
        content.some((b) => b.type === 'tool_use'),
      ),
      content,
      ...(reasoning ? { reasoning } : {}),
      usage: {
        uncached,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        cacheRead: cachedTokens,
        output: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  }
}
