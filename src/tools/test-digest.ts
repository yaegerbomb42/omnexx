import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parseGoTest, parseJestLike, parsePytest } from '../verify/parsers/index.js';
import { relevantLines } from '../verify/triage.js';
import { testSummary } from './output-summary.js';

/**
 * Failure digest for a bash test command. `classify` / `renderTriage` take gate results, a
 * baseline, and a diff, so they cannot eat a raw runner log. `parseJestLike` and `parseGoTest`
 * read JSON reporters (`--reporter=json`, `go test -json`); `parsePytest` reads `FAILED path::test`
 * short lines. Those are used when the log is actually in that shape. The human transcripts vitest,
 * jest, go, and cargo print from a normal `bash` call are parsed here. `relevantLines` still
 * chooses the assertion text versus project frames once a failure block is isolated.
 */

const MAX_DIGEST_CHARS = 1200;
const PARSE = { gate: 'bash', exitCode: 1, cwd: '' };
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

const ENV = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const BIN = String.raw`(?:npx\s+|bunx\s+|pnpm\s+(?:exec\s+)?|yarn(?:\s+dlx)?\s+)?(?:\S*/)?`;
const VITEST = new RegExp(String.raw`^${ENV}${BIN}vitest(?:\.m?js)?(?:\s|$)`);
const JEST = new RegExp(String.raw`^${ENV}${BIN}jest(?:\.m?js)?(?:\s|$)`);
const PYTEST = new RegExp(
  String.raw`^${ENV}(?:(?:uv\s+run|poetry\s+run|pipenv\s+run)\s+)?(?:python3?\s+-m\s+)?(?:\S*/)?pytest(?:\s|$)`,
);
const GO_TEST = new RegExp(String.raw`^${ENV}go\s+test(?:\s|$)`);
const CARGO_TEST = new RegExp(String.raw`^${ENV}cargo\s+test(?:\s|$)`);
const NPM_TEST =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm\s+t|(?:(?:npm|pnpm|yarn)(?:\s+run)?|bun(?:\s+run)?)\s+test(?:[:.-][\w.-]+)?)(?:\s|$)/;

/** `&&`, pipes, and `;` hide which half failed. Redirections (`2>&1`) stay one command. */
const COMPOUND = /&&|\|\||[;\n]|`|\$\(|(?:^|[^>])\||(?:^|[^>&])&(?!&)/;

const FRAME_LINE = /^\s*(?:at |File "|\S+\.\w+:\d+)/;
const PROJECT_LOC = /((?:[\w.@+-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs):\d+(?::\d+)?)/;
const RUNNER_PATH =
  /node_modules|site-packages|node:internal|\(internal\/|[/\\]_pytest[/\\]|[/\\]pluggy[/\\]|[/\\]rustc[/\\]|[/\\]library[/\\](?:core|std|alloc)[/\\]|[/\\]src[/\\]testing[/\\]testing\.go\b/;
const ASSERT_LINE =
  /AssertionError|\bError:|\bassert(?:ion)?\b|Expected:|Received:|\bleft:|\bright:|\bgot\b|\bwant\b|\bpanic(?:ked)?\b/i;
const DROP_LINE =
  /^(?:\s*(?:----+.*----|failures:|note: run with\b.*|running \d+ tests|=== RUN\b.*|--- (?:FAIL|PASS|SKIP):.*|thread '.*' panicked at .*|test \S+ \.\.\. (?:ok|FAILED)|[⎯─=]{3,}.*)\s*)$/;

type Kind = 'vitest' | 'jest' | 'pytest' | 'go' | 'cargo' | 'script';

interface DigestFailure {
  name: string;
  assertion: string;
  /** The expected value, when the runner printed one separately from the assertion. */
  expected?: string | undefined;
  /** The actual/received value, paired with `expected`. */
  actual?: string | undefined;
  frame?: string | undefined;
  /** The failing source line's text, read from disk when the output didn't show it. */
  sourceLine?: string | undefined;
}

function unquoted(command: string): string {
  return command.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""');
}

/** Which runner this command is, or a package-manager `test` script. Compound commands are neither. */
function testCommandKind(command: string): Kind | undefined {
  const flat = command.trim().replace(/[ \t]+/g, ' ');
  if (!flat || COMPOUND.test(unquoted(flat))) return undefined;
  if (VITEST.test(flat)) return 'vitest';
  if (JEST.test(flat)) return 'jest';
  if (PYTEST.test(flat)) return 'pytest';
  if (GO_TEST.test(flat)) return 'go';
  if (CARGO_TEST.test(flat)) return 'cargo';
  if (NPM_TEST.test(flat)) return 'script';
  return undefined;
}

/** Whether `command` is a single recognized test run (the digest/guard notion of a test gate). */
export function isTestCommand(command: string): boolean {
  return testCommandKind(command) !== undefined;
}

function clipText(text: string, max = 300): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function normalizeBlock(block: string): string {
  return block
    .split('\n')
    .map((l) => l.replace(/^(\s*)❯\s+/, '$1at '))
    .filter((l) => !RUNNER_PATH.test(l))
    .join('\n');
}

function projectFrame(text: string): string | undefined {
  for (const line of text.split('\n')) {
    if (RUNNER_PATH.test(line)) continue;
    const loc = PROJECT_LOC.exec(line)?.[1];
    if (loc && !RUNNER_PATH.test(loc)) return loc;
  }
  return undefined;
}

function messageAfterLocation(text: string, frame: string | undefined): string {
  if (!frame) return '';
  for (const line of text.split('\n')) {
    const idx = line.indexOf(frame);
    if (idx < 0) continue;
    const rest = line
      .slice(idx + frame.length)
      .replace(/^[\s:.-]+/, '')
      .trim();
    if (rest) return rest;
  }
  return '';
}

/** The first `- `/`+ ` value line after a diff header, skipping context and the opposite header. */
function diffValue(lines: readonly string[], from: number, sign: '-' | '+'): string | undefined {
  const opposite = sign === '-' ? '+ Received' : '- Expected';
  const otherSign = sign === '-' ? '+' : '-';
  for (let i = from; i < Math.min(lines.length, from + 12); i++) {
    const raw = lines[i] ?? '';
    if (raw.startsWith(`${sign} `)) return clipText(raw.slice(2), 160);
    const l = raw.trim();
    // Blank lines, the opposite header/value, and space-prefixed diff context are skippable.
    if (l === '' || l === opposite || raw.startsWith(' ') || raw.startsWith(`${otherSign} `)) {
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Expected/actual values the runner printed as separate lines: vitest/jest `- Expected` /
 * `+ Received` diff blocks, jest `Expected:` / `Received:`, cargo `left:` / `right:`.
 * These carry the failure's whole signal and are kept even when the assertion line is terse.
 */
function expectedActual(text: string): { expected?: string; actual?: string } {
  const lines = text.split('\n');
  let expected: string | undefined;
  let actual: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] ?? '').trim();
    if (l === '- Expected') expected ??= diffValue(lines, i + 1, '-');
    else if (l === '+ Received') actual ??= diffValue(lines, i + 1, '+');
    else {
      expected ??= /^Expected:\s*(.+)$/.exec(l)?.[1];
      actual ??= /^(?:Received|Actual):\s*(.+)$/.exec(l)?.[1];
    }
    expected ??= /^left:\s*(.+)$/.exec(l)?.[1];
    actual ??= /^right:\s*(.+)$/.exec(l)?.[1];
    if (expected && actual) break;
  }
  return {
    ...(expected ? { expected: clipText(expected, 160) } : {}),
    ...(actual ? { actual: clipText(actual, 160) } : {}),
  };
}

const FRAME_PARTS = /^(.*\.[a-z]+):(\d+)(?::\d+)?$/i;
const MAX_SOURCE_BYTES = 512_000;

/** The text of the failing line, read from disk; undefined when unreadable or already shown. */
function sourceLineFor(
  frame: string | undefined,
  block: string,
  cwd: string | undefined,
): string | undefined {
  if (!frame || !cwd) return undefined;
  const m = FRAME_PARTS.exec(frame);
  if (!m) return undefined;
  const file = m[1] ?? '';
  const lineNo = Number(m[2]);
  if (!file || !lineNo || RUNNER_PATH.test(file)) return undefined;
  try {
    const abs = isAbsolute(file) ? file : join(cwd, file);
    if (statSync(abs).size > MAX_SOURCE_BYTES) return undefined;
    const line = readFileSync(abs, 'utf8').split('\n')[lineNo - 1]?.trim();
    if (!line) return undefined;
    // Runners that print a code frame already showed this line; don't pay for it twice.
    if (block.includes(line)) return undefined;
    return clipText(line, 160);
  } catch {
    return undefined;
  }
}

/** Assertion text via `relevantLines`, expected/actual values, then the first project span. */
function parts(block: string, cwd?: string): Omit<DigestFailure, 'name'> {
  const text = normalizeBlock(block);
  const frame = projectFrame(text);
  const kept = relevantLines(
    text
      .split('\n')
      .filter((l) => !DROP_LINE.test(l))
      .join('\n'),
  ).filter((l) => !FRAME_LINE.test(l));
  const interesting = kept.filter((l) => ASSERT_LINE.test(l));
  const chosen = (interesting.length > 0 ? interesting : kept).slice(0, 4).join('\n');
  const assertion = clipText(chosen || messageAfterLocation(text, frame)) || 'failed';
  const pair = expectedActual(text);
  // The assertion often already states both values ("expected 4 to be 5"); repeat them
  // only when it doesn't.
  const stated =
    pair.expected !== undefined &&
    pair.actual !== undefined &&
    assertion.includes(pair.expected) &&
    assertion.includes(pair.actual);
  const sourceLine = sourceLineFor(frame, text, cwd);
  return {
    assertion,
    ...(stated ? {} : pair),
    ...(frame ? { frame } : {}),
    ...(sourceLine ? { sourceLine } : {}),
  };
}

function between(lines: readonly string[], start: number, stop: (line: string) => boolean): string {
  const body: string[] = [];
  for (let j = start; j < lines.length; j++) {
    const line = lines[j] ?? '';
    if (stop(line)) break;
    body.push(line);
  }
  return body.join('\n');
}

function jestJson(output: string, cwd?: string): DigestFailure[] | undefined {
  if (!output.includes('"testResults"')) return undefined;
  const parsed = parseJestLike(output, PARSE);
  if (!parsed.structured || parsed.failures.length === 0) return undefined;
  return parsed.failures.map((f) => ({ name: f.id, ...parts(f.message, cwd) }));
}

function parseVitest(output: string, cwd?: string): DigestFailure[] | undefined {
  const fromJson = jestJson(output, cwd);
  if (fromJson) return fromJson;
  if (!/^ FAIL\s+/m.test(output) || !/(^ ❯ |^ Test Files |^⎯)/m.test(output)) return undefined;
  const lines = output.split('\n');
  const out: DigestFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = /^ FAIL\s+(?:\|[^|]*\|\s+)?(\S.*?)\s*$/.exec(lines[i] ?? '')?.[1];
    if (!name) continue;
    const body = between(
      lines,
      i + 1,
      (l) =>
        l.startsWith(' FAIL') ||
        l.startsWith('⎯') ||
        l.startsWith(' Test Files ') ||
        /^\s+Tests\s{2}/.test(l),
    );
    out.push({ name: clipText(name, 180), ...parts(body, cwd) });
  }
  return out.length > 0 ? out : undefined;
}

function parseJest(output: string, cwd?: string): DigestFailure[] | undefined {
  const fromJson = jestJson(output, cwd);
  if (fromJson) return fromJson;
  if (!/^ FAIL\s+\S/m.test(output) || !output.includes('●')) return undefined;
  const lines = output.split('\n');
  const out: DigestFailure[] = [];
  let file = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const failFile = /^ FAIL\s+(\S+)/.exec(line)?.[1];
    if (failFile) file = failFile;
    const title = /^\s+●\s+(.+?)\s*$/.exec(line)?.[1];
    if (!title) continue;
    const body = between(
      lines,
      i + 1,
      (l) =>
        /^\s+●\s+/.test(l) ||
        l.startsWith(' FAIL') ||
        l.startsWith('Test Suites:') ||
        l.startsWith('Tests:'),
    );
    const name = file ? `${file} > ${title}` : title;
    out.push({ name: clipText(name, 180), ...parts(body, cwd) });
  }
  return out.length > 0 ? out : undefined;
}

function pytestSection(output: string, id: string): string | undefined {
  const name = id.split('::').at(-1);
  if (!name) return undefined;
  const header = new RegExp(`^_+\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+_+$`);
  const lines = output.split('\n');
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return undefined;
  return between(lines, start + 1, (l) => /^_+\s+\S/.test(l) || /^=+/.test(l));
}

function parsePytestDigest(output: string, cwd?: string): DigestFailure[] | undefined {
  const parsed = parsePytest(output, PARSE);
  if (!parsed.structured || parsed.failures.length === 0) return undefined;
  return parsed.failures.map((f) => {
    const section = pytestSection(output, f.id);
    const fromSection = section ? parts(section, cwd) : undefined;
    const fromMessage = parts(f.message, cwd);
    const chosen =
      fromSection && fromSection.assertion !== 'failed' ? fromSection : fromMessage;
    const frame = chosen.frame ?? fromSection?.frame ?? fromMessage.frame;
    const sourceLine = chosen.sourceLine ?? fromSection?.sourceLine ?? fromMessage.sourceLine;
    return {
      name: f.id,
      ...chosen,
      ...(frame ? { frame } : {}),
      ...(sourceLine ? { sourceLine } : {}),
    };
  });
}

function parseGo(output: string, cwd?: string): DigestFailure[] | undefined {
  if (output.includes('"Action"') && /^\{/m.test(output)) {
    const parsed = parseGoTest(output, PARSE);
    if (parsed.structured && parsed.failures.length > 0)
      return parsed.failures.map((f) => ({ name: f.id, ...parts(f.message, cwd) }));
  }
  const lines = output.split('\n');
  const out: DigestFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = /^[ \t]*--- FAIL: (\S+)/.exec(lines[i] ?? '')?.[1];
    if (!name) continue;
    const body = between(
      lines,
      i + 1,
      (l) => /^[ \t]*--- (?:FAIL|PASS|SKIP):/.test(l) || /^(?:=== RUN|FAIL|ok)\b/.test(l),
    );
    const failure = parts(body, cwd);
    if (failure.assertion === 'failed' && !failure.frame) continue;
    out.push({ name, ...failure });
  }
  return out.length > 0 ? out : undefined;
}

function parseCargo(output: string, cwd?: string): DigestFailure[] | undefined {
  if (!/^---- .+ stdout ----$/m.test(output) && !/^test result: FAILED/m.test(output))
    return undefined;
  const lines = output.split('\n');
  const out: DigestFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const name = /^---- (.+) stdout ----$/.exec(lines[i] ?? '')?.[1];
    if (!name) continue;
    const body = between(
      lines,
      i + 1,
      (l) => /^---- .+ stdout ----$/.test(l) || /^failures:\s*$/.test(l),
    );
    out.push({ name, ...parts(body, cwd) });
  }
  return out.length > 0 ? out : undefined;
}

const PARSERS: Record<
  Exclude<Kind, 'script'>,
  (output: string, cwd?: string) => DigestFailure[] | undefined
> = {
  vitest: parseVitest,
  jest: parseJest,
  pytest: parsePytestDigest,
  go: parseGo,
  cargo: parseCargo,
};

function extract(kind: Kind, output: string, cwd?: string): DigestFailure[] | undefined {
  if (kind !== 'script') return PARSERS[kind](output, cwd);
  for (const parse of Object.values(PARSERS)) {
    const found = parse(output, cwd);
    if (found && found.length > 0) return found;
  }
  return undefined;
}

function counts(output: string, failed: number): string {
  const summary = testSummary(output);
  if (summary) return summary;
  const passed =
    output.match(/^[ \t]*--- PASS:/gm)?.length ??
    output.match(/^test \S+ \.\.\. ok$/gm)?.length ??
    0;
  return `${passed} passed, ${failed} failed`;
}

interface DedupedFailure extends DigestFailure {
  count: number;
}

function deduplicateFailures(failures: readonly DigestFailure[]): DedupedFailure[] {
  const map = new Map<string, DedupedFailure>();
  for (const f of failures) {
    const key = `${f.name}::${f.assertion}::${f.expected ?? ''}::${f.actual ?? ''}::${f.frame ?? ''}`;
    const existing = map.get(key);
    if (existing) {
      existing.count++;
    } else {
      map.set(key, { ...f, count: 1 });
    }
  }
  return [...map.values()];
}

function formatFailure(f: DedupedFailure): string {
  const countTag = f.count > 1 ? ` (repeats ${String(f.count)}x)` : '';
  const assertion = f.assertion.replace(/\n/g, '\n  ');
  return [
    `- ${f.name}${countTag}`,
    `  ${assertion}`,
    ...(f.expected ? [`  expected: ${f.expected}`] : []),
    ...(f.actual ? [`  actual: ${f.actual}`] : []),
    ...(f.frame ? [`  ${f.frame}`] : []),
    ...(f.sourceLine ? [`    ${f.sourceLine}`] : []),
  ].join('\n');
}

function joinDigest(header: string, kept: readonly string[], omitted: number): string {
  const note = omitted > 0 ? `… ${omitted} more failures omitted` : '';
  return [header, ...kept, note].filter((p) => p.length > 0).join('\n');
}

function renderDigest(
  summary: string,
  logId: string,
  rawFailures: readonly DigestFailure[],
): string {
  const header = `tests: ${summary}\nread_log id="${logId}"`;
  const failures = deduplicateFailures(rawFailures);
  const blocks = failures.map(formatFailure);
  const kept: string[] = [];
  for (const block of blocks) {
    const omittedAfter = blocks.length - (kept.length + 1);
    if (joinDigest(header, [...kept, block], omittedAfter).length <= MAX_DIGEST_CHARS) {
      kept.push(block);
      continue;
    }
    if (kept.length === 0) {
      const note = blocks.length > 1 ? `\n… ${blocks.length - 1} more failures omitted` : '';
      const room = MAX_DIGEST_CHARS - header.length - note.length - 1;
      kept.push(block.slice(0, Math.max(1, room)));
    }
    break;
  }
  const text = joinDigest(header, kept, blocks.length - kept.length);
  if (text.length <= MAX_DIGEST_CHARS) return text;
  const cut = text.slice(0, MAX_DIGEST_CHARS - 1);
  return cut.includes(`read_log id="${logId}"`) ? `${cut}…` : `${header}\n…`;
}

/**
 * Failing-test digest (≤ 1200 chars) plus the read_log id, or undefined when `command` is not a
 * single test run or the output has no recognizable failure. Callers then use `trimOutput`.
 * Each failure keeps its name, assertion, expected/actual values, first project span, and
 * (with `cwd`, when the output didn't already show it) the failing source line's text.
 */
export function testDigest(
  command: string,
  output: string,
  logId: string,
  opts: { cwd?: string } = {},
): string | undefined {
  const kind = testCommandKind(command);
  if (!kind) return undefined;
  const text = output.replace(ANSI, '').replace(/\r/g, '');
  const failures = extract(kind, text, opts.cwd);
  if (!failures || failures.length === 0) return undefined;
  return renderDigest(counts(text, failures.length), logId, failures);
}
