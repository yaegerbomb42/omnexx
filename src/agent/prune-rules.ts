import type { ContentBlock, Message } from '../providers/types.js';
import { readTargets, shownReadTargets, type ReadTarget } from '../tools/read.js';
import { symbolRefFiles, symbolShownTargets } from '../tools/read-symbol.js';

/**
 * Continuous, model-free pruning of material later steps made dead weight, on top of
 * `pruneSuperseded` (re-reads, failed-then-passed commands). Each rule stubs a tool result or an
 * old narration text in place, so every tool_use keeps its tool_result and the history stays
 * valid for every provider. Pure: returns new messages.
 *
 * Rules:
 * - stale read (evicted): a `read` of a file a newer read in this history supersedes. The whole
 *   body goes, leaving a one-line pointer to the newest version; the head of the original is kept
 *   so the cached prompt prefix still hits up to that block;
 * - stale read: a `read`/`read_symbol` of a file that was edited or rewritten afterwards (its
 *   lines moved on; a read_symbol's files come from the blocks its result shows);
 * - failed edit: an edit that failed on a file a later edit of the same file changed;
 * - covered search: a `search`/`list` result whose files were all read afterwards;
 * - narration: assistant text of old turns that also called tools ("let me look at …"),
 *   outside the last `keepTurns` assistant turns.
 */

export const PRUNED_PREFIX = '[pruned by omnexx:';
const OTHER_STUBS = ['[superseded by omnexx:', '[cleared by omnexx:', '[digest by omnexx:'];
/** Results shorter than this aren't worth the cache miss a stub causes. */
const MIN_PRUNE_CHARS = 400;
/** Narration shorter than this stays: a stub would be about as long. */
const MIN_NARRATION_CHARS = 160;
/** A search counts as covered when the lines naming no later-read file are under this share. */
const UNCOVERED_SHARE = 0.2;
const NARRATION_KEEP_CHARS = 80;
/**
 * Head of an evicted read kept verbatim. Prompt caches key on a prefix of the conversation, so an
 * unchanged head means every block before this one still hits the cache; only the evicted body is
 * re-sent. 80 chars is enough to name the file and its first lines.
 */
const EVICTED_HEAD_CHARS = 80;

/**
 * The real registry names the pruning rules key on, shared with `pruneSuperseded`. A
 * registry-consistency test holds these to the tool objects, so a renamed tool breaks the
 * test instead of silently disabling a rule (the old `grep`/`glob`/`edit` names matched
 * nothing and ~40% of prune savings never fired).
 */
export const EDIT_TOOLS: ReadonlySet<string> = new Set([
  'str_replace',
  'multi_edit',
  'write_file',
  'replace_lines',
]);
export const READ_TOOLS: ReadonlySet<string> = new Set(['read', 'read_symbol']);
export const SEARCH_TOOLS: ReadonlySet<string> = new Set(['search', 'outline', 'list']);

interface Result {
  at: readonly [number, number];
  name: string;
  /** Every file the call targeted (a batched read has several; edits and searches one). */
  targets: readonly ReadTarget[];
  /** Byte blocks the result still shows: a read's shown sections, a read_symbol's blocks. */
  shown: readonly { path: string; start: number; end: number }[];
  /** Files named by a read_symbol result's caller/callee refs (empty for every other tool). */
  refFiles: readonly string[];
  isError: boolean;
  content: string;
}

export interface PruneOutcome {
  messages: Message[];
  pruned: number;
  chars: number;
  /** How many of each rule fired, for events and tests. */
  byRule: Readonly<Record<PruneRule, number>>;
  /**
   * Characters actually removed from the history by stale-read eviction (body length minus the
   * pointer that replaced it). This is the number the token benchmark measures.
   */
  evictedChars: number;
}

export type PruneRule =
  | 'stale_read_evict'
  | 'stale_read'
  | 'failed_edit'
  | 'covered_search'
  | 'narration'
  | 'applied_edit_input';

const isStub = (s: string): boolean =>
  s.startsWith(PRUNED_PREFIX) || OTHER_STUBS.some((p) => s.startsWith(p));

function pathOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const p = (input as Record<string, unknown>).path;
  if (typeof p === 'string') return p;
  const files = (input as Record<string, unknown>).files;
  if (
    Array.isArray(files) &&
    files.length === 1 &&
    typeof files[0] === 'object' &&
    files[0] !== null
  ) {
    const fPath = (files[0] as Record<string, unknown>).path;
    if (typeof fPath === 'string') return fPath;
  }
  return undefined;
}

/** Targets of any call: a read's files, else its single `path` (edits, searches). */
function targetsOf(name: string, input: unknown): readonly ReadTarget[] {
  if (name === 'read') return readTargets(input);
  if (typeof input !== 'object' || input === null) return [];
  const p = (input as Record<string, unknown>).path;
  return typeof p === 'string' ? [{ path: p }] : [];
}

/**
 * Byte blocks a result shows. A plain read's come from its numbered rows; a read_symbol's
 * from its `file:start-end` blocks — its input names a symbol, so only the result says
 * which files (and ranges) the model actually saw.
 */
function shownOf(
  name: string,
  content: string,
  targets: readonly ReadTarget[],
): readonly { path: string; start: number; end: number }[] {
  if (name === 'read') return shownReadTargets(content, targets);
  if (name === 'read_symbol') return symbolShownTargets(content);
  return [];
}

function results(messages: readonly Message[]): Result[] {
  const calls = new Map<string, { name: string; input: unknown }>();
  for (const m of messages)
    for (const b of m.content)
      if (b.type === 'tool_use') calls.set(b.id, { name: b.name, input: b.input });
  const out: Result[] = [];
  messages.forEach((m, i) => {
    m.content.forEach((b, j) => {
      if (b.type !== 'tool_result') return;
      const call = calls.get(b.toolUseId);
      if (!call) return;
      const targets = targetsOf(call.name, call.input);
      out.push({
        at: [i, j],
        name: call.name,
        targets,
        shown: shownOf(call.name, b.content, targets),
        refFiles: call.name === 'read_symbol' ? symbolRefFiles(b.content) : [],
        isError: b.isError === true,
        content: b.content,
      });
    });
  });
  return out;
}

const laterEditOf = (later: readonly Result[], path: string): boolean =>
  later.some((l) => EDIT_TOOLS.has(l.name) && !l.isError && l.targets[0]?.path === path);

function coveredBy(content: string, readPaths: ReadonlySet<string>): boolean {
  if (!readPaths.size) return false;
  const lines = content.split('\n').filter((l) => l.trim());
  if (!lines.length) return false;
  const named = (l: string) => [...readPaths].some((p) => l.includes(p));
  if (!lines.some(named)) return false;
  const uncovered = lines.filter((l) => !named(l)).join('\n').length;
  return uncovered < content.length * UNCOVERED_SHARE;
}

/** Why a tool result is dead weight, or undefined. */
function ruleFor(
  r: Result,
  later: readonly Result[],
): { rule: PruneRule; why: string } | undefined {
  if (r.content.length < MIN_PRUNE_CHARS || isStub(r.content)) return undefined;
  // A read is stale only when every file it shows was edited afterwards; one edited file in a
  // batch leaves the other sections current, so the result stays. A read_symbol's shown files
  // come from its result blocks, and its caller/callee refs count too: their line snippets
  // stay valid until their own files are edited.
  if (READ_TOOLS.has(r.name) && !r.isError) {
    const files =
      r.name === 'read_symbol'
        ? r.shown.length
          ? [...new Set([...r.shown.map((t) => t.path), ...r.refFiles])]
          : []
        : r.targets.map((t) => t.path);
    if (files.length > 0 && files.every((p) => laterEditOf(later, p)))
      return {
        rule: 'stale_read',
        why:
          files.length === 1
            ? `${String(files[0])} was edited after this read; read it again`
            : 'every file in this read was edited after it; read them again',
      };
  }
  const editPath = r.targets[0]?.path;
  if (EDIT_TOOLS.has(r.name) && r.isError && editPath && laterEditOf(later, editPath))
    return { rule: 'failed_edit', why: `this edit of ${editPath} failed; a later edit succeeded` };
  if (SEARCH_TOOLS.has(r.name) && !r.isError) {
    const read = new Set(
      later.flatMap((l) =>
        READ_TOOLS.has(l.name) && !l.isError ? l.shown.map((t) => t.path) : [],
      ),
    );
    if (coveredBy(r.content, read))
      return { rule: 'covered_search', why: 'every file it found was read afterwards' };
  }
  return undefined;
}

/**
 * Position in `all` of the newest live read of each path. "Live" means it still carries the file's
 * body, so an evicted or cleared read can never be the version a pointer sends the model to. A
 * batched read registers only the sections that actually show bytes. Only plain reads register:
 * a read_symbol shows one symbol's lines, so pointing an evicted full read at it would claim
 * coverage the symbol result doesn't have.
 */
function newestReadOf(all: readonly Result[]): Map<string, number> {
  const newest = new Map<string, number>();
  all.forEach((r, k) => {
    if (r.name !== 'read' || r.isError || isStub(r.content)) return;
    for (const t of r.shown) newest.set(t.path, k);
  });
  return newest;
}

/** The one-line pointer that replaces an evicted read's body, head kept for the prompt cache. */
function evictedStub(r: Result, shownPaths: readonly string[]): string {
  const head = r.content.slice(0, EVICTED_HEAD_CHARS).replace(/\s+$/, '');
  const what =
    shownPaths.length === 1
      ? `${String(shownPaths[0])} has a newer version in this history; that read is current.`
      : 'every file in this read has a newer version in this history; those reads are current.';
  return `${head}\n…${PRUNED_PREFIX} stale_read_evict] ${what}`;
}

/** What to do with one result: replace it with `stub`, counting `saved` characters removed. */
interface Hit {
  rule: PruneRule;
  stub: string;
  saved: number;
}

function hitFor(
  r: Result,
  k: number,
  newest: ReadonlyMap<string, number>,
  later: readonly Result[],
): Hit | undefined {
  if (r.content.length < MIN_PRUNE_CHARS || isStub(r.content)) return undefined;
  // Eviction beats the plain stale-read stub: when a newer version of the file is already in the
  // history the old body is pure duplication, and the pointer says where the current one is. A
  // batched read evicts only when every section it shows has a newer live read. A read_symbol
  // evicts the same way — a newer plain read of every file it shows covers its bytes — unless it
  // carries caller/callee refs, whose cross-file information no plain read replaces.
  if (READ_TOOLS.has(r.name) && !r.isError && !r.refFiles.length) {
    const shown = r.shown;
    if (shown.length > 0 && shown.every((t) => (newest.get(t.path) ?? -1) > k)) {
      const stub = evictedStub(
        r,
        shown.map((t) => t.path),
      );
      const saved = r.content.length - stub.length;
      if (saved > 0) return { rule: 'stale_read_evict', stub, saved };
    }
  }
  const why = ruleFor(r, later);
  if (!why) return undefined;
  const stub = `${PRUNED_PREFIX} ${why.why}]`;
  return { rule: why.rule, stub, saved: r.content.length - stub.length };
}

/** Indices of assistant messages older than the last `keepTurns` that also call tools. */
function oldNarrators(messages: readonly Message[], keepTurns: number): Set<number> {
  const assistants = messages.flatMap((m, i) => (m.role === 'assistant' ? [i] : []));
  const old = assistants.slice(0, Math.max(0, assistants.length - keepTurns));
  return new Set(
    // Opaque blocks (signed thinking) bind the turn's text: leave those turns as they are.
    old.filter((i) => {
      const c = messages[i]?.content ?? [];
      return c.some((b) => b.type === 'tool_use') && !c.some((b) => b.type === 'opaque');
    }),
  );
}

function narrationStub(text: string): string {
  const head = text.trim().replace(/\s+/g, ' ').slice(0, NARRATION_KEEP_CHARS);
  return `${PRUNED_PREFIX} narration] ${head}…`;
}

function compactedEditInput(
  name: string,
  input: unknown,
  pairResult: Result | undefined,
  later: readonly Result[],
): { compacted: Record<string, unknown>; savedChars: number } | undefined {
  if (!EDIT_TOOLS.has(name) || typeof input !== 'object' || input === null || '_pruned' in input) {
    return undefined;
  }
  const path = pathOf(input);
  const supersededFail = Boolean(pairResult?.isError && path && laterEditOf(later, path));
  const applied = Boolean(pairResult && !pairResult.isError);
  if (!applied && !supersededFail) return undefined;
  const rawLen = JSON.stringify(input).length;
  if (rawLen < MIN_PRUNE_CHARS) return undefined;
  const status = supersededFail ? 'superseded failed' : 'applied';
  const compacted: Record<string, unknown> = {
    ...(path ? { path } : {}),
    _pruned: `${PRUNED_PREFIX} ${status} ${name} (${String(rawLen)} chars); read file for current content]`,
  };
  const savedChars = rawLen - JSON.stringify(compacted).length;
  return savedChars > 0 ? { compacted, savedChars } : undefined;
}

export function pruneRules(messages: readonly Message[], keepTurns: number): PruneOutcome {
  const all = results(messages);
  const resultIndexByMsg = new Map<string, number>();
  const resultByToolUse = new Map<string, number>();
  all.forEach((r, k) => resultIndexByMsg.set(String(r.at), k));
  messages.forEach((m, msgIdx) => {
    m.content.forEach((b, blockIdx) => {
      if (b.type === 'tool_result') {
        const idx = resultIndexByMsg.get(String([msgIdx, blockIdx]));
        if (idx !== undefined) resultByToolUse.set(b.toolUseId, idx);
      }
    });
  });
  const newest = newestReadOf(all);
  const stubs = new Map<string, string>();
  const byRule: Record<PruneRule, number> = {
    stale_read_evict: 0,
    stale_read: 0,
    failed_edit: 0,
    covered_search: 0,
    narration: 0,
    applied_edit_input: 0,
  };
  let chars = 0;
  let evictedChars = 0;
  all.forEach((r, k) => {
    const hit = hitFor(r, k, newest, all.slice(k + 1));
    if (!hit) return;
    stubs.set(String(r.at), hit.stub);
    byRule[hit.rule]++;
    chars += r.content.length;
    if (hit.rule === 'stale_read_evict') evictedChars += hit.saved;
  });
  const oldTurns = oldNarrators(messages, keepTurns);
  const out = messages.map((m, i) => {
    const isOld = oldTurns.has(i);
    const compactedInputs = isOld
      ? m.content.map((b) => {
          if (b.type !== 'tool_use') return undefined;
          const rIdx = resultByToolUse.get(b.id);
          const pair = rIdx !== undefined ? all[rIdx] : undefined;
          const later = rIdx !== undefined ? all.slice(rIdx + 1) : [];
          return compactedEditInput(b.name, b.input, pair, later);
        })
      : [];
    const hasEditCompact = compactedInputs.some(Boolean);
    if (!isOld && !hasEditCompact && !m.content.some((_, j) => stubs.has(String([i, j])))) return m;
    const content = m.content.map((b, j): ContentBlock => {
      const stub = stubs.get(String([i, j]));
      if (stub && b.type === 'tool_result') return { ...b, content: stub };
      const editCompact = compactedInputs[j];
      if (editCompact && b.type === 'tool_use') {
        byRule.applied_edit_input++;
        chars += editCompact.savedChars;
        return { ...b, input: editCompact.compacted };
      }
      if (
        isOld &&
        b.type === 'text' &&
        b.text.length >= MIN_NARRATION_CHARS &&
        !b.text.startsWith(PRUNED_PREFIX)
      ) {
        byRule.narration++;
        chars += b.text.length;
        return { ...b, text: narrationStub(b.text) };
      }
      return b;
    });
    return { ...m, content };
  });
  const pruned = Object.values(byRule).reduce((a, b) => a + b, 0);
  return { messages: pruned ? out : [...messages], pruned, chars, byRule, evictedChars };
}
