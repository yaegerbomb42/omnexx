/**
 * Same-length source masking: string and comment contents become spaces (newlines kept),
 * so call/scope scanning sees only code. Interpolation interiors (Python f-strings,
 * TS template literals) stay visible because calls inside them are real calls.
 */

export type MaskLang = 'python' | 'go' | 'ts' | 'rust';

export function langOf(file: string): MaskLang {
  if (file.endsWith('.py')) return 'python';
  if (file.endsWith('.go')) return 'go';
  if (file.endsWith('.rs')) return 'rust';
  return 'ts';
}

interface Frame {
  kind: 'string';
  quote: string;
  triple: boolean; // python: closing needs three quotes
  multiline: boolean; // newlines allowed inside (triple-quoted, templates, raw strings)
  raw: boolean;
  interp: boolean; // f-string / template: braces re-enter code
  dollar: boolean; // template literals need ${ to interpolate; f-strings use {
  braces: number; // interpolation brace depth (0 = in string text)
  rawHashes?: number; // rust raw strings: closing quote needs this many '#'
}

const isIdent = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);

/** Blank every char of `text` that is inside a string or comment, preserving length. */
export function maskSource(text: string, lang: MaskLang): string {
  const out = text.split('');
  const blank = (i: number): void => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  const stack: Frame[] = [];
  let i = 0;
  const n = text.length;
  // Last significant code char/word, for TS regex-vs-division decisions.
  let prev = '';
  let prevWord = '';

  const top = (): Frame | undefined => stack.at(-1);

  while (i < n) {
    const ch = text[i] ?? '';
    const frame = top();

    if (frame) {
      // Inside a string frame.
      if (frame.interp && frame.braces > 0) {
        // Interpolation code: braces nest; quotes open nested strings; rest is code.
        if (ch === '{') {
          frame.braces++;
          i++;
          continue;
        }
        if (ch === '}') {
          frame.braces--;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          stack.push({
            kind: 'string',
            quote: ch,
            triple: false,
            multiline: ch === '`',
            raw: false,
            interp: ch === '`',
            dollar: ch === '`',
            braces: 0,
          });
          blank(i);
          i++;
          continue;
        }
        i++;
        continue;
      }
      // String text.
      if (frame.rawHashes !== undefined) {
        // Rust raw string: ends at quote + rawHashes '#'.
        if (
          ch === frame.quote &&
          text.slice(i + 1, i + 1 + frame.rawHashes) === '#'.repeat(frame.rawHashes)
        ) {
          for (let k = 0; k <= frame.rawHashes; k++) blank(i + k);
          i += 1 + frame.rawHashes;
          stack.pop();
          prev = frame.quote;
          prevWord = '';
          continue;
        }
        blank(i);
        i++;
        continue;
      }
      if (!frame.raw && ch === '\\') {
        blank(i);
        blank(i + 1);
        i += 2;
        continue;
      }
      if (frame.interp && frame.dollar && ch === '$' && text[i + 1] === '{') {
        frame.braces = 1;
        i += 2;
        continue;
      }
      if (frame.interp && !frame.dollar && ch === '{') {
        if (text[i + 1] === '{') {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        frame.braces = 1;
        i++;
        continue;
      }
      if (frame.interp && !frame.dollar && ch === '}' && text[i + 1] === '}') {
        blank(i);
        blank(i + 1);
        i += 2;
        continue;
      }
      if (ch === frame.quote) {
        if (frame.triple) {
          if (text.slice(i, i + 3) === frame.quote.repeat(3)) {
            blank(i);
            blank(i + 1);
            blank(i + 2);
            i += 3;
            stack.pop();
            prev = frame.quote;
            prevWord = '';
            continue;
          }
          blank(i);
          i++;
          continue;
        }
        blank(i);
        i++;
        stack.pop();
        prev = frame.quote;
        prevWord = '';
        continue;
      }
      if (ch === '\n' && !frame.multiline) {
        // Unterminated single-line string: resync at the newline.
        stack.pop();
        i++;
        continue;
      }
      blank(i);
      i++;
      continue;
    }

    // Code context.
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    // Comments.
    if (lang === 'python' && ch === '#') {
      while (i < n && text[i] !== '\n') blank(i++);
      continue;
    }
    if (lang !== 'python' && ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') blank(i++);
      continue;
    }
    if (lang !== 'python' && ch === '/' && text[i + 1] === '*') {
      let depth = 1;
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          if (lang === 'rust') depth++;
          blank(i);
          blank(i + 1);
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth--;
          blank(i);
          blank(i + 1);
          i += 2;
        } else {
          blank(i);
          i++;
        }
      }
      prev = '/';
      prevWord = '';
      continue;
    }

    if (lang === 'python' && (ch === '"' || ch === "'")) {
      // Look back for a string prefix (r, b, f, u combos) attached to the quote.
      let j = i - 1;
      let prefix = '';
      while (j >= 0 && /[rRbBfFuU]/.test(text[j] ?? '') && prefix.length < 3) {
        prefix = (text[j] ?? '') + prefix;
        j--;
      }
      const attached = j < 0 || !isIdent(text[j] ?? '');
      const p = attached ? prefix.toLowerCase() : '';
      const triple = text.slice(i, i + 3) === ch.repeat(3);
      stack.push({
        kind: 'string',
        quote: ch,
        triple,
        multiline: triple,
        raw: p.includes('r'),
        interp: p.includes('f'),
        dollar: false,
        braces: 0,
      });
      blank(i);
      if (triple) {
        blank(i + 1);
        blank(i + 2);
        i += 3;
      } else {
        i++;
      }
      continue;
    }

    if (lang === 'go') {
      if (ch === '"' || ch === '`') {
        stack.push({
          kind: 'string',
          quote: ch,
          triple: false,
          multiline: ch === '`',
          raw: ch === '`',
          interp: false,
          dollar: false,
          braces: 0,
        });
        blank(i);
        i++;
        continue;
      }
      if (ch === "'") {
        stack.push({
          kind: 'string',
          quote: "'",
          triple: false,
          multiline: false,
          raw: false,
          interp: false,
          dollar: false,
          braces: 0,
        });
        blank(i);
        i++;
        continue;
      }
    }

    if (lang === 'rust') {
      const rawMatch = /^(?:b)?r(#+)"/.exec(text.slice(i, i + 12));
      if (rawMatch && (i === 0 || !isIdent(text[i - 1] ?? ''))) {
        const hashes = rawMatch[1]?.length ?? 0;
        for (let k = 0; k < rawMatch[0].length; k++) blank(i + k);
        i += rawMatch[0].length;
        stack.push({
          kind: 'string',
          quote: '"',
          triple: false,
          multiline: true,
          raw: true,
          interp: false,
          dollar: false,
          braces: 0,
          rawHashes: hashes,
        });
        continue;
      }
      if (ch === '"' || (ch === 'b' && text[i + 1] === '"')) {
        const at = ch === '"' ? i : i + 1;
        if (ch === 'b') blank(i);
        stack.push({
          kind: 'string',
          quote: '"',
          triple: false,
          multiline: false,
          raw: false,
          interp: false,
          dollar: false,
          braces: 0,
        });
        blank(at);
        i = at + 1;
        continue;
      }
      if (ch === "'") {
        // Char literal '(\\.|[^'\\])' vs lifetime 'a: only a closed form is a char.
        const charMatch = /^'(?:\\.|[^'\\])'/.exec(text.slice(i, i + 6));
        if (charMatch) {
          for (let k = 0; k < charMatch[0].length; k++) blank(i + k);
          i += charMatch[0].length;
          prev = "'";
          prevWord = '';
          continue;
        }
        prev = ch;
        prevWord = '';
        i++;
        continue;
      }
    }

    if (lang === 'ts') {
      if (ch === '"' || ch === "'") {
        stack.push({
          kind: 'string',
          quote: ch,
          triple: false,
          multiline: false,
          raw: false,
          interp: false,
          dollar: false,
          braces: 0,
        });
        blank(i);
        i++;
        continue;
      }
      if (ch === '`') {
        stack.push({
          kind: 'string',
          quote: '`',
          triple: false,
          multiline: true,
          raw: false,
          interp: true,
          dollar: true,
          braces: 0,
        });
        blank(i);
        i++;
        continue;
      }
      if (ch === '/') {
        // Regex literal when the previous significant token cannot end an expression.
        const regexPrev =
          prev === '' ||
          '(,=:[!&|?{};+-*%<>^~'.includes(prev) ||
          [
            'return',
            'typeof',
            'case',
            'in',
            'of',
            'new',
            'delete',
            'void',
            'yield',
            'await',
            'do',
            'else',
          ].includes(prevWord);
        if (regexPrev) {
          let inClass = false;
          blank(i);
          i++;
          while (i < n) {
            const c = text[i] ?? '';
            if (c === '\\') {
              blank(i);
              blank(i + 1);
              i += 2;
              continue;
            }
            if (c === '[') inClass = true;
            if (c === ']') inClass = false;
            blank(i);
            i++;
            if (c === '/' && !inClass) break;
            if (c === '\n') break;
          }
          prev = '/';
          prevWord = '';
          continue;
        }
      }
    }

    if (isIdent(ch)) {
      let j = i;
      while (j < n && isIdent(text[j] ?? '')) j++;
      prevWord = text.slice(i, j);
      prev = text[j - 1] ?? '';
      i = j;
      continue;
    }
    prev = ch;
    prevWord = '';
    i++;
  }
  return out.join('');
}

/** Masked lines: `maskSource` split back into lines (same count, same lengths). */
export function maskLines(lines: readonly string[], lang: MaskLang): string[] {
  return maskSource(lines.join('\n'), lang).split('\n');
}
