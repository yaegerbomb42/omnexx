/**
 * String/comment-aware masking for the heuristic rename engine. Masking blanks every character
 * inside a string literal, comment or regex literal (newlines preserved, offsets unchanged), so
 * token scans over the masked text see only code — while the region map still lets the tool
 * report exactly which occurrences were skipped as string/comment decoys.
 */

export type Lang = 'ts' | 'py' | 'go' | 'rs';

export function langOf(path: string): Lang | undefined {
  if (/\.(?:[cm]?[jt]sx?)$/.test(path)) return 'ts';
  if (path.endsWith('.py')) return 'py';
  if (path.endsWith('.go')) return 'go';
  if (path.endsWith('.rs')) return 'rs';
  return undefined;
}

export interface MaskedRegion {
  start: number;
  end: number;
  kind: 'string' | 'comment' | 'regex';
}

export interface MaskedText {
  masked: string;
  regions: MaskedRegion[];
}

interface Frame {
  type: 'code' | 'lineComment' | 'blockComment' | 'string' | 'template' | 'regex' | 'rawString';
  /** code: brace depth when entered from an interpolation (template/f-string). */
  braceDepth?: number;
  fromInterp?: boolean;
  /** blockComment (Rust nesting). */
  depth?: number;
  /** string: closing quote and flags. */
  quote?: string;
  triple?: boolean;
  fstring?: boolean;
  /** rawString (Rust): number of '#' terminators. */
  hashes?: number;
  /** regex: inside a [...] character class. */
  inClass?: boolean;
  regionStart: number;
}

const TS_REGEX_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
  'throw',
]);

export function maskCode(text: string, lang: Lang): MaskedText {
  const chars = text.split('');
  const regions: MaskedRegion[] = [];
  const blank = (start: number, end: number, kind: MaskedRegion['kind']): void => {
    regions.push({ start, end, kind });
    for (let i = start; i < end; i += 1) if (chars[i] !== '\n') chars[i] = ' ';
  };

  const rootFrame: Frame = { type: 'code', regionStart: 0 };
  const stack: Frame[] = [rootFrame];
  const top = (): Frame => stack.at(-1) ?? rootFrame;
  // TS/JS: whether a '/' here may open a regex literal (previous significant token is not a value).
  let regexAllowed = true;

  const closeRegion = (frame: Frame, end: number): void => {
    const kind =
      frame.type === 'lineComment' || frame.type === 'blockComment'
        ? 'comment'
        : frame.type === 'regex'
          ? 'regex'
          : 'string';
    blank(frame.regionStart, end, kind);
  };

  let i = 0;
  const n = text.length;
  while (i < n) {
    const frame = top();
    const ch = text.charAt(i);
    const next = text[i + 1] ?? '';

    if (frame.type === 'lineComment') {
      if (ch === '\n') {
        closeRegion(frame, i);
        stack.pop();
      }
      i += 1;
      continue;
    }
    if (frame.type === 'blockComment') {
      if (lang === 'rs' && ch === '/' && next === '*') {
        frame.depth = (frame.depth ?? 1) + 1;
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        frame.depth = (frame.depth ?? 1) - 1;
        i += 2;
        if (frame.depth === 0) {
          closeRegion(frame, i);
          stack.pop();
          regexAllowed = false;
        }
        continue;
      }
      i += 1;
      continue;
    }
    if (frame.type === 'string') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (frame.triple) {
        if (text.startsWith((frame.quote ?? '"').repeat(3), i)) {
          i += 3;
          closeRegion(frame, i);
          stack.pop();
          regexAllowed = false;
          continue;
        }
      } else if (ch === frame.quote) {
        i += 1;
        closeRegion(frame, i);
        stack.pop();
        regexAllowed = false;
        continue;
      } else if (ch === '\n' && lang !== 'py') {
        // Unterminated single-line string: stop masking at the newline.
        closeRegion(frame, i);
        stack.pop();
        continue;
      }
      if (frame.fstring && ch === '{') {
        if (next === '{') {
          i += 2;
          continue;
        }
        closeRegion(frame, i + 1);
        stack.push({ type: 'code', braceDepth: 0, fromInterp: true, regionStart: i + 1 });
        i += 1;
        continue;
      }
      if (frame.fstring && ch === '}' && next === '}') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (frame.type === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        closeRegion(frame, i);
        stack.pop();
        regexAllowed = false;
        continue;
      }
      if (ch === '$' && next === '{') {
        closeRegion(frame, i + 2);
        stack.push({ type: 'code', braceDepth: 0, fromInterp: true, regionStart: i + 2 });
        i += 2;
        regexAllowed = true;
        continue;
      }
      i += 1;
      continue;
    }
    if (frame.type === 'regex') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '[') frame.inClass = true;
      else if (ch === ']') frame.inClass = false;
      else if (ch === '/' && !frame.inClass) {
        i += 1;
        while (i < n && /[a-z]/i.test(text.charAt(i))) i += 1;
        closeRegion(frame, i);
        stack.pop();
        regexAllowed = false;
        continue;
      } else if (ch === '\n') {
        closeRegion(frame, i);
        stack.pop();
        continue;
      }
      i += 1;
      continue;
    }
    if (frame.type === 'rawString') {
      if (lang === 'go') {
        if (ch === '`') {
          i += 1;
          closeRegion(frame, i);
          stack.pop();
          regexAllowed = false;
          continue;
        }
        i += 1;
        continue;
      }
      // Rust raw string: '"' followed by `hashes` '#' characters.
      if (ch === '"' && text.startsWith('#'.repeat(frame.hashes ?? 0), i + 1)) {
        i += 1 + (frame.hashes ?? 0);
        closeRegion(frame, i);
        stack.pop();
        regexAllowed = false;
        continue;
      }
      i += 1;
      continue;
    }

    // Code frame.
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (frame.fromInterp) {
      if (ch === '{') {
        frame.braceDepth = (frame.braceDepth ?? 0) + 1;
        i += 1;
        regexAllowed = true;
        continue;
      }
      if (ch === '}') {
        if ((frame.braceDepth ?? 0) === 0) {
          stack.pop();
          const parent = top();
          parent.regionStart = i;
          i += 1;
          continue;
        }
        frame.braceDepth = (frame.braceDepth ?? 0) - 1;
        i += 1;
        regexAllowed = false;
        continue;
      }
    }

    if (lang === 'py') {
      if (ch === '#') {
        stack.push({ type: 'lineComment', regionStart: i });
        i += 1;
        continue;
      }
      const str = pyStringStart(text, i);
      if (str) {
        stack.push({
          type: 'string',
          quote: str.quote,
          triple: str.triple,
          fstring: str.fstring,
          regionStart: i,
        });
        i = str.contentStart;
        continue;
      }
      i += 1;
      continue;
    }

    // ts / go / rs comments.
    if (ch === '/' && next === '/') {
      stack.push({ type: 'lineComment', regionStart: i });
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      stack.push({ type: 'blockComment', depth: 1, regionStart: i });
      i += 2;
      continue;
    }

    if (lang === 'rs') {
      const raw = rsRawStringStart(text, i);
      if (raw) {
        stack.push({ type: 'rawString', hashes: raw.hashes, regionStart: i });
        i = raw.contentStart;
        continue;
      }
      if (ch === '"') {
        stack.push({ type: 'string', quote: '"', regionStart: i });
        i += 1;
        continue;
      }
      if (ch === "'") {
        const end = rsCharLiteralEnd(text, i);
        if (end !== undefined) {
          blank(i, end, 'string');
          i = end;
          regexAllowed = false;
          continue;
        }
        i += 1; // lifetime — code
        continue;
      }
      i += 1;
      continue;
    }

    if (lang === 'go') {
      if (ch === '"') {
        stack.push({ type: 'string', quote: '"', regionStart: i });
        i += 1;
        continue;
      }
      if (ch === '`') {
        stack.push({ type: 'rawString', regionStart: i });
        i += 1;
        continue;
      }
      if (ch === "'") {
        const end = goRuneEnd(text, i);
        if (end !== undefined) {
          blank(i, end, 'string');
          i = end;
          continue;
        }
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    // ts
    if (ch === '"' || ch === "'") {
      stack.push({ type: 'string', quote: ch, regionStart: i });
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ type: 'template', regionStart: i });
      i += 1;
      continue;
    }
    if (ch === '/' && regexAllowed) {
      stack.push({ type: 'regex', inClass: false, regionStart: i });
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(text.charAt(j))) j += 1;
      const word = text.slice(i, j);
      regexAllowed = TS_REGEX_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(text.charAt(j))) j += 1;
      regexAllowed = false;
      i = j;
      continue;
    }
    if (ch === '+' && next === '+') {
      regexAllowed = false;
      i += 2;
      continue;
    }
    if (ch === '-' && next === '-') {
      regexAllowed = false;
      i += 2;
      continue;
    }
    regexAllowed = ch !== ')' && ch !== ']' && ch !== '}';
    i += 1;
  }

  // Unterminated constructs mask to EOF.
  while (stack.length > 1) {
    const frame = stack.pop();
    if (!frame) break;
    if (frame.type !== 'code') closeRegion(frame, n);
  }
  regions.sort((a, b) => a.start - b.start);
  return { masked: chars.join(''), regions };
}

interface PyStringStart {
  quote: string;
  triple: boolean;
  fstring: boolean;
  contentStart: number;
}

function pyStringStart(text: string, i: number): PyStringStart | undefined {
  const ch = text.charAt(i);
  let prefixEnd = i;
  let fstring = false;
  if (/[rRbBfFuU]/.test(ch)) {
    let j = i;
    while (j < i + 2 && j < text.length && /[rRbBfFuU]/.test(text.charAt(j))) {
      if (text[j] === 'f' || text[j] === 'F') fstring = true;
      j += 1;
    }
    if (text[j] !== "'" && text[j] !== '"') return undefined;
    // A prefix must not be the tail of a longer identifier.
    if (i > 0 && /[\w]/.test(text.charAt(i - 1))) return undefined;
    prefixEnd = j;
  } else if (ch !== "'" && ch !== '"') {
    return undefined;
  }
  const quote = text.charAt(prefixEnd);
  const triple = text.startsWith(quote.repeat(3), prefixEnd);
  return { quote, triple, fstring, contentStart: prefixEnd + (triple ? 3 : 1) };
}

function rsRawStringStart(
  text: string,
  i: number,
): { hashes: number; contentStart: number } | undefined {
  let j = i;
  if (text[j] === 'b') j += 1;
  if (text[j] !== 'r') return undefined;
  if (i > 0 && /[\w]/.test(text.charAt(i - 1))) return undefined;
  j += 1;
  let hashes = 0;
  while (text[j] === '#') {
    hashes += 1;
    j += 1;
  }
  if (text[j] !== '"') return undefined;
  return { hashes, contentStart: j + 1 };
}

/** End offset (exclusive) of a Rust char/byte-char literal at `i`, or undefined for a lifetime. */
function rsCharLiteralEnd(text: string, i: number): number | undefined {
  const start = text[i] === 'b' && text[i + 1] === "'" ? i + 1 : i;
  if (text[start] !== "'") return undefined;
  let j = start + 1;
  if (text[j] === '\\') {
    j += 1;
    if (text[j] === 'u' && text[j + 1] === '{') {
      const close = text.indexOf('}', j + 2);
      if (close === -1) return undefined;
      j = close + 1;
    } else if (text[j] === 'x') {
      j += 3;
    } else {
      j += 1;
    }
  } else if (text[j] !== undefined && text[j] !== '\n') {
    j += 1;
  } else {
    return undefined;
  }
  return text[j] === "'" ? j + 1 : undefined;
}

function goRuneEnd(text: string, i: number): number | undefined {
  let j = i + 1;
  if (text[j] === '\\') {
    j += 1;
    if (text[j] === 'u') j += 5;
    else if (text[j] === 'U') j += 9;
    else if (text[j] === 'x') j += 3;
    else j += 1;
  } else if (text[j] !== undefined && text[j] !== '\n' && text[j] !== "'") {
    j += 1;
  } else {
    return undefined;
  }
  return text[j] === "'" ? j + 1 : undefined;
}

export interface Occurrence {
  start: number;
  line: number;
  /** Set when the occurrence sits inside a masked region. */
  maskedKind?: MaskedRegion['kind'];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every token-boundary occurrence of `name`, classified code vs masked region. */
export function findOccurrences(text: string, masked: MaskedText, name: string): Occurrence[] {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`, 'g');
  const out: Occurrence[] = [];
  let line = 1;
  let scanned = 0;
  let regionIdx = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index;
    while (scanned < start) {
      if (text[scanned] === '\n') line += 1;
      scanned += 1;
    }
    let region = masked.regions[regionIdx];
    while (region && region.end <= start) {
      regionIdx += 1;
      region = masked.regions[regionIdx];
    }
    const maskedKind =
      region && start >= region.start && start < region.end ? region.kind : undefined;
    out.push({ start, line, ...(maskedKind ? { maskedKind } : {}) });
  }
  return out;
}

export interface Pair {
  open: number;
  close: number;
}

/** Matching pairs for one bracket kind over masked text (strings/comments already blanked). */
export function bracketPairs(masked: string, openCh: string, closeCh: string): Pair[] {
  const stack: number[] = [];
  const pairs: Pair[] = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] === openCh) stack.push(i);
    else if (masked[i] === closeCh) {
      const open = stack.pop();
      if (open !== undefined) pairs.push({ open, close: i });
    }
  }
  pairs.sort((a, b) => a.open - b.open);
  return pairs;
}

/** The smallest bracket pair strictly containing `pos`, if any. */
export function enclosingPair(pairs: Pair[], pos: number): Pair | undefined {
  let best: Pair | undefined;
  for (const p of pairs) {
    if (p.open < pos && pos < p.close && (!best || p.open > best.open)) best = p;
  }
  return best;
}

/** 1-based line number of an offset. */
export function lineAt(text: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

/** Previous non-whitespace character before `pos` in masked text ('' at start). */
export function prevSig(masked: string, pos: number): string {
  for (let i = pos - 1; i >= 0; i -= 1) {
    if (!/\s/.test(masked.charAt(i))) return masked.charAt(i);
  }
  return '';
}

/** Next non-whitespace character at or after `pos` in masked text ('' at end). */
export function nextSig(masked: string, pos: number): string {
  for (let i = pos; i < masked.length; i += 1) {
    if (!/\s/.test(masked.charAt(i))) return masked.charAt(i);
  }
  return '';
}

/** The identifier immediately before `pos` (skipping whitespace and one '.'), if any. */
export function identBefore(masked: string, pos: number): string | undefined {
  let i = pos - 1;
  while (i >= 0 && /\s/.test(masked.charAt(i))) i -= 1;
  if (masked[i] === '.') i -= 1;
  while (i >= 0 && /\s/.test(masked.charAt(i))) i -= 1;
  const end = i + 1;
  while (i >= 0 && /[A-Za-z0-9_$]/.test(masked.charAt(i))) i -= 1;
  return end > i + 1 ? masked.slice(i + 1, end) : undefined;
}
