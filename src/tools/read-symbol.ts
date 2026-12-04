import { z } from 'zod';
import { CHARS_PER_TOKEN } from '../core/tokens.js';
import { OmnexxError } from '../errors.js';
import { FingerprintCache } from '../guard/file-replay.js';
import { onHost } from './post-edit.js';
import { readSymbolsHeuristic, symbolTreeSignature } from './symbol-heuristic.js';
import { readSymbolTs } from './symbol-ts.js';
import type {
  CallSite,
  SourceBlock,
  SymbolFound,
  SymbolQuery,
  SymbolRef,
  SymbolResult,
} from './symbol-types.js';
import { fail, ok, type Tool, type ToolContext } from './types.js';

/** Whole answer budget: about 2.5k tokens. */
export const MAX_CHARS = 2_500 * CHARS_PER_TOKEN;
/** A signature type longer than this shows only its first lines. */
const MAX_TYPE_LINES = 25;
/** A callee body longer than this shows signature + first lines only. */
const MAX_CALLEE_LINES = 30;
/** Most symbols one batch call accepts. */
export const MAX_BATCH = 6;
/** The language service gets this long; a cold start that takes longer falls back. */
const TS_TIMEOUT_MS = 8_000;

const schema = z.strictObject({
  symbol: z.string().min(1).optional().describe('Symbol name'),
  symbols: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_BATCH)
    .optional()
    .describe(`Names (max ${String(MAX_BATCH)})`),
  path: z.string().optional().describe('Definition file'),
  depth: z
    .union([z.literal(0), z.literal(1), z.literal(2)])
    .optional()
    .describe('1: signatures; 2: +callee bodies'),
});

const refLine = (r: SymbolRef): string => `  ${r.file}:${String(r.line)}  ${r.text}`;

function renderBlock(b: SourceBlock, maxLines = b.lines.length): string {
  const shown = b.lines.slice(0, maxLines);
  const rows = shown.map((l, i) => `${String(b.start + i).padStart(5)} ${l}`);
  if (shown.length < b.lines.length) {
    const from = b.start + shown.length;
    rows.push(
      `  … lines ${String(from)}-${String(b.end)} not shown (read ${b.file} start ${String(from)})`,
    );
  }
  return [`${b.file}:${String(b.start)}-${String(b.end)}`, ...rows].join('\n');
}

function refSection(title: string, refs: readonly SymbolRef[], total: number): string[] {
  if (!total) return [`${title}: none found`];
  const more = total > refs.length ? `, showing ${String(refs.length)}` : '';
  return [`${title} (${String(total)}${more}):`, ...refs.map(refLine)];
}

/** The definition, its signature types and (depth 1) callers and callees, within `budget`. */
export function renderFound(r: SymbolFound, depth: 0 | 1, budget = MAX_CHARS): string {
  const tail: string[] = [];
  if (r.types.length) {
    tail.push('Types in its signature:', ...r.types.map((t) => renderBlock(t, MAX_TYPE_LINES)));
  }
  if (depth) {
    tail.push(...refSection('Callers', r.callers, r.callerTotal));
    tail.push(...refSection('Callees', r.callees, r.calleeTotal));
  }
  const tailText = tail.join('\n');
  const full = renderBlock(r.def);
  if (full.length + (tailText ? tailText.length + 1 : 0) <= budget) {
    return [full, tailText].filter(Boolean).join('\n');
  }
  // Too long: keep as many definition lines as fit beside the tail and the cap note.
  const note = '(output capped; read the remaining lines, or narrow with path)';
  const room = Math.max(200, budget - tailText.length - note.length - 2);
  let lines = r.def.lines.length;
  let def = full;
  while (lines > 1 && def.length > room) {
    lines = Math.max(1, Math.floor(lines * 0.8));
    def = renderBlock(r.def, lines);
  }
  return [def, tailText, note].filter(Boolean).join('\n').slice(0, budget);
}

function sectionHeader(title: string, total: number, shown: number): string {
  if (!total) return `${title}: none found`;
  const more = shown < total ? `, showing ${String(shown)}` : '';
  return `${title} (${String(total)}${more}):`;
}

function renderSite(s: CallSite): string {
  const rows = s.context.lines.map((l, i) => {
    const n = s.context.start + i;
    return `${n === s.line ? '>' : ' '}${String(n).padStart(5)} ${l}`;
  });
  return [`${s.context.file}:${String(s.line)}`, ...rows].join('\n');
}

/** A callee body reduced to its signature line plus how to read the rest. */
function stubOf(b: SourceBlock): string {
  const n = b.end - b.start + 1;
  const first = (b.lines[0] ?? '').trim();
  return `${b.file}:${String(b.start)}-${String(b.end)}  ${first} … (${String(n)} lines; read ${b.file} start ${String(b.start)})`;
}

/**
 * The packed 1-hop slice (depth 2): the definition, its signature types, callee bodies in
 * call order, call sites with context, then calls that could not be proven — greedy-packed
 * under `budget` in that order. A callee body that does not fit degrades to a signature
 * stub; anything still left out is counted in one overflow line, never silently dropped.
 */
export function renderSlice(r: SymbolFound, budget = MAX_CHARS): string {
  const sections: string[] = [];
  let used = 0;
  const add = (text: string): void => {
    sections.push(text);
    used += text.length + (sections.length > 1 ? 1 : 0);
  };
  // Headers and the overflow line are always shown, so packing reserves their room up front.
  // Header lengths use the widest "showing" count; the rendered header is never longer.
  const calleeHeaderMax = sectionHeader('Callees', r.calleeTotal, r.calleeBodies.length).length;
  const siteHeaderMax = sectionHeader('Call sites', r.callSiteTotal, r.callSites.length).length;
  const unresolvedHeaderMax = r.unresolvedTotal
    ? sectionHeader('Unresolved', r.unresolvedTotal, r.unresolved.length).length
    : 0;
  const overflowReserve = 220;
  const reserve = calleeHeaderMax + siteHeaderMax + unresolvedHeaderMax + overflowReserve + 4;
  const omitted = {
    types: 0,
    bodies: Math.max(0, r.calleeTotal - r.calleeBodies.length),
    sites: Math.max(0, r.callSiteTotal - r.callSites.length),
    unresolved: Math.max(0, r.unresolvedTotal - r.unresolved.length),
  };

  // 1. The definition. With a neighborhood to show it keeps at most 55% of the budget.
  const hasNeighborhood = r.calleeTotal > 0 || r.callSiteTotal > 0;
  const defRoom = Math.max(
    300,
    hasNeighborhood ? Math.min(budget - reserve, Math.floor(budget * 0.55)) : budget - reserve,
  );
  let defText = renderBlock(r.def);
  let lines = r.def.lines.length;
  while (lines > 1 && defText.length > defRoom) {
    lines = Math.max(1, Math.floor(lines * 0.8));
    defText = renderBlock(r.def, lines);
  }
  add(defText);

  // 2. Signature types, capped at 30% of the budget when a neighborhood follows.
  if (r.types.length) {
    const cap = hasNeighborhood ? Math.floor(budget * 0.3) : budget;
    const kept: string[] = [];
    let cost = 'Types in its signature:'.length;
    for (const t of r.types) {
      const text = renderBlock(t, MAX_TYPE_LINES);
      if (cost + text.length + 1 <= cap && used + cost + text.length + 1 <= budget - reserve) {
        kept.push(text);
        cost += text.length + 1;
      } else {
        omitted.types++;
      }
    }
    if (kept.length) add(['Types in its signature:', ...kept].join('\n'));
  }

  // 3. Callee bodies in call order; full (line-capped), else stub, else counted.
  // Unresolved lines are reserved in full up front: they cost one line each and stop
  // the model guessing, so bodies and call-site context yield to them.
  const unresolvedTexts = r.unresolved.map(
    (u) => `  ${u.name} — ${u.reason} (${u.file}:${String(u.line)})`,
  );
  const unresolvedCost =
    unresolvedHeaderMax + unresolvedTexts.reduce((n, t) => n + t.length + 1, 0);
  const bodyTexts: string[] = [];
  let bodyCost = 0;
  const bodyLimit = budget - siteHeaderMax - unresolvedCost - overflowReserve;
  for (const b of r.calleeBodies) {
    const full = renderBlock(b, MAX_CALLEE_LINES);
    if (used + calleeHeaderMax + bodyCost + full.length + 1 <= bodyLimit) {
      bodyTexts.push(full);
      bodyCost += full.length + 1;
      continue;
    }
    const stub = stubOf(b);
    if (used + calleeHeaderMax + bodyCost + stub.length + 1 <= bodyLimit) {
      bodyTexts.push(stub);
      bodyCost += stub.length + 1;
      continue;
    }
    omitted.bodies++;
  }
  add([sectionHeader('Callees', r.calleeTotal, bodyTexts.length), ...bodyTexts].join('\n'));

  // 4. Unresolved lines (packed now, rendered after the call sites below).
  const unresolvedShown: string[] = [];
  if (r.unresolvedTotal) {
    let cost = 0;
    for (const text of unresolvedTexts) {
      if (used + unresolvedHeaderMax + cost + text.length + 1 <= budget - overflowReserve) {
        unresolvedShown.push(text);
        cost += text.length + 1;
      } else {
        omitted.unresolved++;
      }
    }
  }

  // 5. Call sites with context, in whatever room remains.
  const siteTexts: string[] = [];
  let siteCost = 0;
  const siteLimit = budget - unresolvedCost - overflowReserve;
  for (const s of r.callSites) {
    const text = renderSite(s);
    if (used + siteHeaderMax + siteCost + text.length + 1 <= siteLimit) {
      siteTexts.push(text);
      siteCost += text.length + 1;
    } else {
      omitted.sites++;
    }
  }
  add([sectionHeader('Call sites', r.callSiteTotal, siteTexts.length), ...siteTexts].join('\n'));

  // 6. Calls that could not be proven, with the reason.
  if (r.unresolvedTotal) {
    add(
      [
        sectionHeader('Unresolved', r.unresolvedTotal, unresolvedShown.length),
        ...unresolvedShown,
      ].join('\n'),
    );
  }

  // 7. One overflow line counting everything left out.
  const left: string[] = [];
  if (omitted.bodies) left.push(`${String(omitted.bodies)} callee bodies`);
  if (omitted.sites) left.push(`${String(omitted.sites)} call sites`);
  if (omitted.types) left.push(`${String(omitted.types)} signature types`);
  if (omitted.unresolved) left.push(`${String(omitted.unresolved)} unresolved calls`);
  if (left.length) {
    add(
      `… omitted for budget: ${left.join(', ')} (depth 1 lists every caller/callee; read ranges for bodies)`,
    );
  }
  return sections.join('\n').slice(0, budget);
}

export function renderResult(q: SymbolQuery, r: SymbolResult, budget = MAX_CHARS): string {
  if (r.kind === 'found') {
    return q.depth === 2 ? renderSlice(r, budget) : renderFound(r, q.depth, budget);
  }
  if (r.kind === 'ambiguous') {
    return [
      `${String(r.candidates.length)} definitions named ${q.symbol}; call again with path set to one:`,
      ...r.candidates.slice(0, 20).map(refLine),
    ]
      .join('\n')
      .slice(0, budget);
  }
  const near = r.suggestions.length ? ` Close names: ${r.suggestions.join(', ')}.` : '';
  const where = q.path ? ` in ${q.path}` : '';
  return `no definition of ${q.symbol}${where}.${near}`;
}

/** Several symbols in one answer: each section packed in request order under one budget. */
export function renderBatch(
  entries: readonly { q: SymbolQuery; r: SymbolResult }[],
  budget = MAX_CHARS,
): string {
  const sections: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const { q, r } of entries) {
    const heading = `=== ${q.symbol} ===`;
    const remaining = budget - used - heading.length - 1 - 160;
    if (remaining < 200) {
      omitted.push(q.symbol);
      continue;
    }
    const section = `${heading}\n${renderResult(q, r, remaining)}`;
    sections.push(section);
    used += section.length + 1;
  }
  if (omitted.length) {
    sections.push(`… omitted for budget: ${omitted.join(', ')} (read them in a separate call)`);
  }
  return sections.join('\n').slice(0, budget);
}

/**
 * Language service first (TS/JS repos with their own typescript, on the host), else heuristic.
 * Queries the language service cannot answer share one heuristic repo index.
 */
export async function lookupSymbols(
  ctx: ToolContext,
  qs: readonly SymbolQuery[],
  timeoutMs = TS_TIMEOUT_MS,
): Promise<SymbolResult[]> {
  const root = ctx.jail.resolve('.', 'read');
  const out: (SymbolResult | undefined)[] = qs.map(() => undefined);
  if (onHost(ctx)) {
    for (let i = 0; i < qs.length; i++) {
      const q = qs[i];
      if (!q) continue;
      const viaTs = await readSymbolTs(root, q, timeoutMs);
      if (viaTs && viaTs.kind !== 'missing') out[i] = viaTs;
    }
  }
  const pending = out.flatMap((r, i) => (r ? [] : [i]));
  if (pending.length) {
    const fallback = await readSymbolsHeuristic(
      root,
      pending.map((i) => qs[i]).filter((q): q is SymbolQuery => q !== undefined),
    );
    pending.forEach((idx, k) => {
      out[idx] = fallback[k];
    });
  }
  return out.map((r) => r ?? { kind: 'missing', suggestions: [] });
}

/** A byte block a read_symbol result shows: file plus the line range on display. */
export interface SymbolShownTarget {
  path: string;
  start: number;
  end: number;
}

const BLOCK_HEADER = /^(.+):(\d+)-(\d+)$/;
const SYMBOL_ROW = /^ {0,4}(\d+) /;
const REF_LINE = /^ {2}(.+):(\d+) {2}/;

/**
 * The byte blocks a read_symbol result actually shows (the definition and any signature
 * types): a `file:start-end` header followed by numbered rows. The range comes from the
 * rows, so a capped block claims only the lines on display, never the header's full end.
 * The pruning rules key on this — a read_symbol call's input names a symbol, not the
 * files its answer shows, so coverage can only come from the result.
 */
export function symbolShownTargets(content: string): SymbolShownTarget[] {
  const lines = content.split('\n');
  const out: SymbolShownTarget[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s/.test(line)) continue; // headers start flush-left; rows and refs are indented
    const h = BLOCK_HEADER.exec(line);
    if (!h?.[1]) continue;
    let first: number | undefined;
    let last = 0;
    for (let j = i + 1; j < lines.length; j++) {
      const r = SYMBOL_ROW.exec(lines[j] ?? '');
      if (!r) break;
      const n = Number(r[1]);
      first ??= n;
      last = n;
    }
    // Rows must start at the header's start line; anything else is not a block this tool rendered.
    if (first !== undefined && first === Number(h[2]))
      out.push({ path: h[1], start: first, end: last });
  }
  return out;
}

/**
 * Files named by a result's caller/callee ref lines. Those one-line snippets (path, line,
 * text) go stale when their file is edited, and no plain read replaces the caller/callee
 * information itself — the pruning rules treat results carrying them more conservatively.
 */
export function symbolRefFiles(content: string): string[] {
  const out = new Set<string>();
  let inRefs = false;
  for (const line of content.split('\n')) {
    if (/^(Callers|Callees) \(/.test(line)) {
      inRefs = true;
      continue;
    }
    if (!/^\s/.test(line)) {
      inRefs = false; // a block header or section title ends the ref list
      continue;
    }
    if (!inRefs) continue;
    const m = REF_LINE.exec(line);
    if (m?.[1]) out.add(m[1]);
  }
  return [...out];
}

/** Language service first (TS/JS repos with their own typescript, on the host), else heuristic. */
export async function lookupSymbol(
  ctx: ToolContext,
  q: SymbolQuery,
  timeoutMs = TS_TIMEOUT_MS,
): Promise<SymbolResult> {
  const [r] = await lookupSymbols(ctx, [q], timeoutMs);
  return r ?? { kind: 'missing', suggestions: [] };
}

/**
 * Rendered answers replay while the repo signature holds: a repeat lookup
 * costs a walk + stats instead of a language-service query or a full
 * re-index. Stored pre-redaction (redaction is per-context); `missing`
 * answers are failures and never stored.
 */
const replay = new FingerprintCache<string>(64, 256_000, (s) => s.length);
let executions = 0;

export const _internal = {
  /** Lookups actually executed (replays excluded). */
  executions: (): number => executions,
  replayStats: () => replay.stats(),
  resetReplay: (): void => {
    replay.clear();
    executions = 0;
  },
};

export const readSymbolTool: Tool<typeof schema> = {
  name: 'read_symbol',
  description: 'Read a symbol: definition, lines, types; depth 2 adds callees.',
  schema,
  readOnly: true,
  concurrent: true,
  async run(input, ctx) {
    const single = input.symbol?.trim();
    const names = [...new Set((input.symbols ?? []).map((s) => s.trim()).filter(Boolean))];
    if (single && names.length) return fail('pass symbol or symbols, not both');
    if (!single && !names.length) return fail('pass symbol (one name) or symbols (several)');
    if (names.length > MAX_BATCH) return fail(`symbols takes at most ${String(MAX_BATCH)} names`);
    if (input.path) {
      try {
        ctx.jail.resolve(input.path, 'read');
      } catch (err) {
        return fail(err instanceof OmnexxError ? err.message : String(err));
      }
    }
    const path = input.path ? input.path.replace(/^\.\//, '').replace(/\/$/, '') : undefined;
    const depth = input.depth ?? 0;
    const query = (symbol: string): SymbolQuery => ({
      symbol,
      depth,
      ...(path ? { path } : {}),
    });
    const root = ctx.jail.resolve('.', 'read');
    const signature = await symbolTreeSignature(root);
    const key = `${root}\0${(single ? [single] : names).join('\0')}\0${path ?? ''}\0${String(depth)}`;
    const hit = replay.get(key, signature);
    if (hit !== undefined) return ok(ctx.redactor.text(`${hit}\n[cached: repo unchanged]`));
    executions++;
    if (single) {
      const q = query(single);
      const r = await lookupSymbol(ctx, q);
      const rendered = renderResult(q, r);
      if (r.kind !== 'missing') replay.set(key, signature, rendered);
      const text = ctx.redactor.text(rendered);
      return r.kind === 'missing' ? fail(text) : ok(text);
    }
    const qs = names.map(query);
    const results = await lookupSymbols(ctx, qs);
    const rendered = renderBatch(
      qs.map((q, i) => ({ q, r: results[i] ?? { kind: 'missing', suggestions: [] } })),
    );
    if (results.some((r) => r.kind !== 'missing')) replay.set(key, signature, rendered);
    const text = ctx.redactor.text(rendered);
    return results.some((r) => r.kind !== 'missing') ? ok(text) : fail(text);
  },
};
