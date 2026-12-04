/**
 * Digest for unified-diff output (`git diff`, `git show`, `gh pr diff`, a patch file).
 * Raw diffs are dominated by churn the model rarely needs verbatim — lockfile rewrites,
 * generated bundles, whitespace-only hunks — while head/tail trimming cuts whole files.
 * This renders per-file stats, collapses churn to counts, and keeps real code hunks
 * intact within a budget. Presentation only: the full diff stays in read_log.
 */

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

/** Whole-result budget, matching the bash tool's output cap. */
const MAX_DIGEST_CHARS = 6_000;
/** Hunk lines shown per file before context trimming / elision kicks in. */
const MAX_FILE_HUNK_LINES = 120;
/** Snapshots are reviewable but voluminous: same treatment, tighter cap. */
const MAX_SNAPSHOT_HUNK_LINES = 30;
/** Diffs this small with nothing to collapse pass through untouched. */
const PASSTHROUGH_CHARS = 1_500;
const MAX_LINE_CHARS = 500;
const MAX_PREAMBLE_LINES = 12;
const MAX_GAP_LINES = 6;

const LOCKFILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
  'packages.lock.json',
  'flake.lock',
]);

interface Hunk {
  header: string;
  body: string[];
}

interface FileDiff {
  /** Display path (new side, or old side for deletions). */
  path: string;
  oldPath: string;
  added: number;
  removed: number;
  hunks: Hunk[];
  binary: boolean;
  isNew: boolean;
  isDeleted: boolean;
  renamed: boolean;
  modeChange?: string;
  /** Non-diff lines that preceded this section (commit headers in `git log -p`). */
  gap: string[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripSidePrefix(p: string): string {
  const unquoted = p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p;
  return unquoted.replace(/^[ab]\//, '');
}

/** `--- a/path\t2026-01-01` / `+++ b/path`: the path without prefix or timestamp. */
function headerPath(line: string): string {
  return stripSidePrefix((line.slice(4).split('\t')[0] ?? '').trim());
}

function parseHunks(lines: readonly string[], start: number): { hunks: Hunk[]; next: number } {
  const hunks: Hunk[] = [];
  let i = start;
  while (i < lines.length) {
    const m = HUNK_HEADER.exec(lines[i] ?? '');
    if (!m) break;
    const header = lines[i] ?? '';
    let oldLeft = m[2] === undefined ? 1 : Number(m[2]);
    let newLeft = m[4] === undefined ? 1 : Number(m[4]);
    const body: string[] = [];
    i += 1;
    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const line = lines[i] ?? '';
      const c = line[0];
      if (c === '\\') {
        body.push(line);
        i += 1;
        continue;
      }
      if (c === '+') newLeft -= 1;
      else if (c === '-') oldLeft -= 1;
      else {
        oldLeft -= 1;
        newLeft -= 1;
      }
      body.push(line);
      i += 1;
    }
    // A trailing "\ No newline at end of file" belongs to this hunk.
    if ((lines[i] ?? '').startsWith('\\')) {
      body.push(lines[i] ?? '');
      i += 1;
    }
    hunks.push({ header, body });
  }
  return { hunks, next: i };
}

/** Parse one `diff --git …` section starting at `start`; returns the index after it. */
function parseGitSection(
  lines: readonly string[],
  start: number,
  gap: string[],
): { file: FileDiff; next: number } {
  const file: FileDiff = {
    path: '',
    oldPath: '',
    added: 0,
    removed: 0,
    hunks: [],
    binary: false,
    isNew: false,
    isDeleted: false,
    renamed: false,
    gap,
  };
  const headerLine = lines[start] ?? '';
  const paths = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
  if (paths) {
    file.oldPath = stripSidePrefix(`a/${paths[1] ?? ''}`);
    file.path = stripSidePrefix(`b/${paths[2] ?? ''}`);
  }
  let i = start + 1;
  let oldMode = '';
  let newMode = '';
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.startsWith('diff --git ')) break;
    if (HUNK_HEADER.test(line)) {
      const { hunks, next } = parseHunks(lines, i);
      file.hunks = hunks;
      i = next;
      break;
    }
    if (line.startsWith('--- ')) {
      const p = headerPath(line);
      if (p === '/dev/null') file.isNew = true;
      else file.oldPath = p;
    } else if (line.startsWith('+++ ')) {
      const p = headerPath(line);
      if (p === '/dev/null') file.isDeleted = true;
      else file.path = p;
    } else if (line.startsWith('new file mode')) file.isNew = true;
    else if (line.startsWith('deleted file mode')) file.isDeleted = true;
    else if (line.startsWith('rename from ')) {
      file.renamed = true;
      file.oldPath = line.slice('rename from '.length).trim();
    } else if (line.startsWith('rename to ')) {
      file.renamed = true;
      file.path = line.slice('rename to '.length).trim();
    } else if (line.startsWith('old mode ')) oldMode = line.slice('old mode '.length).trim();
    else if (line.startsWith('new mode ')) newMode = line.slice('new mode '.length).trim();
    else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      file.binary = true;
      i += 1;
      // Binary patch payloads are base85 blocks; skip to the next section.
      while (i < lines.length && !(lines[i] ?? '').startsWith('diff --git ')) i += 1;
      break;
    }
    i += 1;
  }
  if (oldMode && newMode && oldMode !== newMode) file.modeChange = `${oldMode} → ${newMode}`;
  if (!file.path) file.path = file.oldPath;
  for (const h of file.hunks) {
    for (const l of h.body) {
      if (l.startsWith('+')) file.added += 1;
      else if (l.startsWith('-')) file.removed += 1;
    }
  }
  return { file, next: i };
}

interface Parsed {
  preamble: string[];
  files: FileDiff[];
}

function parseDiff(text: string): Parsed | undefined {
  const lines = text.split('\n');
  const files: FileDiff[] = [];
  let preamble: string[] = [];
  let gap: string[] = [];
  let i = 0;
  let sawGit = false;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.startsWith('diff --git ')) {
      sawGit = true;
      const { file, next } = parseGitSection(lines, i, files.length === 0 ? [] : gap);
      if (files.length === 0) preamble = gap;
      gap = [];
      files.push(file);
      i = next;
      continue;
    }
    // Plain unified diff (`diff -u`): a ---/+++ pair followed by hunks.
    if (
      line.startsWith('--- ') &&
      (lines[i + 1] ?? '').startsWith('+++ ') &&
      HUNK_HEADER.test(lines[i + 2] ?? '')
    ) {
      const oldPath = headerPath(line);
      const newPath = headerPath(lines[i + 1] ?? '');
      const { hunks, next } = parseHunks(lines, i + 2);
      const file: FileDiff = {
        path: newPath === '/dev/null' ? oldPath : newPath,
        oldPath,
        added: 0,
        removed: 0,
        hunks,
        binary: false,
        isNew: oldPath === '/dev/null',
        isDeleted: newPath === '/dev/null',
        renamed: false,
        gap: files.length === 0 ? [] : gap,
      };
      if (files.length === 0) preamble = gap;
      gap = [];
      for (const h of hunks) {
        for (const l of h.body) {
          if (l.startsWith('+')) file.added += 1;
          else if (l.startsWith('-')) file.removed += 1;
        }
      }
      files.push(file);
      i = next;
      continue;
    }
    gap.push(line);
    i += 1;
  }
  if (files.length === 0) return undefined;
  // Conservative: a real diff has hunks, a binary marker, or a mode/rename header somewhere.
  const real = files.some(
    (f) => f.hunks.length > 0 || f.binary || f.modeChange !== undefined || f.renamed,
  );
  if (!real) return undefined;
  if (!sawGit && files.every((f) => f.hunks.length === 0)) return undefined;
  return { preamble, files };
}

function basename(p: string): string {
  return p.split('/').at(-1) ?? p;
}

function isLockfile(p: string): boolean {
  return LOCKFILES.has(basename(p));
}

function isGenerated(p: string): boolean {
  const b = basename(p);
  return (
    /\.min\.(?:js|css|mjs|cjs)$/.test(b) ||
    b.endsWith('.map') ||
    p.startsWith('dist/') ||
    p.includes('/dist/')
  );
}

function isSnapshot(p: string): boolean {
  return basename(p).endsWith('.snap') || p.includes('__snapshots__/');
}

/** Added and removed text identical once whitespace is stripped (reindent, trailing space). */
function isWhitespaceOnly(f: FileDiff): boolean {
  if (f.hunks.length === 0) return false;
  let added = '';
  let removed = '';
  for (const h of f.hunks) {
    for (const l of h.body) {
      if (l.startsWith('+')) added += l.slice(1);
      else if (l.startsWith('-')) removed += l.slice(1);
    }
  }
  if (!added && !removed) return false;
  return added.replace(/\s+/g, '') === removed.replace(/\s+/g, '');
}

type Kind = 'lockfile' | 'generated' | 'binary' | 'mode' | 'whitespace' | 'code';

function kindOf(f: FileDiff): Kind {
  if (f.binary) return 'binary';
  if (isLockfile(f.path)) return 'lockfile';
  if (isGenerated(f.path)) return 'generated';
  if (f.hunks.length === 0 && f.modeChange) return 'mode';
  if (isWhitespaceOnly(f)) return 'whitespace';
  return 'code';
}

function counts(f: FileDiff): string {
  return `+${String(f.added)}/−${String(f.removed)}`;
}

function fileLabel(f: FileDiff): string {
  const name = f.renamed && f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path;
  const marks: string[] = [];
  if (f.isNew) marks.push('new');
  if (f.isDeleted) marks.push('deleted');
  if (f.renamed && f.hunks.length === 0) marks.push('renamed');
  if (f.modeChange && f.hunks.length > 0) marks.push(`mode ${f.modeChange}`);
  return marks.length ? `${name} (${marks.join(', ')})` : name;
}

function clipLine(l: string): string {
  return l.length > MAX_LINE_CHARS
    ? `${l.slice(0, MAX_LINE_CHARS)}… [${String(l.length)} chars]`
    : l;
}

/** Keep changed lines plus one context line around each change; mark the hunk trimmed. */
function trimHunkContext(h: Hunk): Hunk {
  const changed = h.body.map((l) => l.startsWith('+') || l.startsWith('-') || l.startsWith('\\'));
  const keep = changed.map((c, i) => c || changed[i - 1] === true || changed[i + 1] === true);
  if (keep.every(Boolean)) return h;
  const body: string[] = [];
  let dropped = false;
  h.body.forEach((l, i) => {
    if (keep[i]) {
      if (dropped) body.push('…');
      dropped = false;
      body.push(l);
    } else dropped = true;
  });
  return { header: `${h.header} (context trimmed)`, body };
}

function renderHunks(f: FileDiff, lineBudget: number, trimContext = false): string[] {
  const totalLines = f.hunks.reduce((n, h) => n + h.body.length, 0);
  let hunks = f.hunks;
  if (trimContext || totalLines > lineBudget) hunks = hunks.map(trimHunkContext);
  const bodyLines = hunks.reduce((n, h) => n + h.body.length, 0);
  const out: string[] = [];
  let shown = 0;
  for (const h of hunks) {
    if (shown >= lineBudget) break;
    out.push(h.header);
    for (const l of h.body) {
      if (shown >= lineBudget) break;
      out.push(clipLine(l));
      shown += 1;
    }
  }
  if (shown < bodyLines)
    out.push(`… ${String(bodyLines - shown)} more hunk lines in this file (${counts(f)} total)`);
  return out;
}

function renderFile(f: FileDiff, trimContext = false): string[] {
  const kind = kindOf(f);
  const label = fileLabel(f);
  switch (kind) {
    case 'binary':
      return [`${label} (binary, changed)`];
    case 'lockfile':
      return [`${label} (${counts(f)}) — lockfile churn collapsed`];
    case 'generated':
      return [`${label} (${counts(f)}) — generated file collapsed`];
    case 'mode':
      return [`${label} (mode ${f.modeChange ?? ''})`];
    case 'whitespace':
      return [`${label} (${counts(f)}, whitespace only)`];
    case 'code': {
      const budget = isSnapshot(f.path) ? MAX_SNAPSHOT_HUNK_LINES : MAX_FILE_HUNK_LINES;
      return [`${label} (${counts(f)})`, ...renderHunks(f, budget, trimContext)];
    }
  }
}

function renderGap(gap: readonly string[], max: number): string[] {
  const kept = gap.filter((l, i, a) => l.trim() !== '' || (i > 0 && a[i - 1]?.trim() !== ''));
  const trimmed = kept.slice(0, max);
  const out = trimmed.map(clipLine);
  if (kept.length > max) out.push(`… ${String(kept.length - max)} more lines`);
  return out;
}

/**
 * Diff digest, or undefined when the output is not a recognizable diff. Small plain diffs
 * (≤1500 chars, nothing to collapse) return the output unchanged: a digest would only add
 * header overhead. Callers fall back to generic trimming on undefined.
 */
export function diffDigest(output: string, logId: string): string | undefined {
  const text = output.replace(ANSI, '').replace(/\r\n/g, '\n');
  const parsed = parseDiff(text);
  if (!parsed) return undefined;
  const { preamble, files } = parsed;

  const plain = files.every((f) => kindOf(f) === 'code' && !f.renamed);
  if (text.length <= PASSTHROUGH_CHARS && files.length <= 2 && plain) return output;

  const totalAdded = files.reduce((n, f) => n + f.added, 0);
  const totalRemoved = files.reduce((n, f) => n + f.removed, 0);
  const binaryCount = files.filter((f) => f.binary).length;
  const header =
    `diff: ${String(files.length)} file${files.length === 1 ? '' : 's'}` +
    (binaryCount ? ` (${String(binaryCount)} binary)` : '') +
    `, +${String(totalAdded)}/−${String(totalRemoved)} lines\nread_log id="${logId}"`;

  // Medium diffs shed 3-line context to 1 line before any file elides: the changed lines
  // plus one neighbor stay reviewable, the rest is padding the model re-reads every turn.
  const roughTotal = files.reduce((n, f) => n + renderFile(f).join('\n').length, 0);
  const trimContext = roughTotal > 3_000;

  const parts: string[] = [header, ...renderGap(preamble, MAX_PREAMBLE_LINES)];
  let length = parts.join('\n').length;
  let rendered = 0;
  let elidedFiles = 0;
  let elidedAdded = 0;
  let elidedRemoved = 0;
  for (const f of files) {
    const blockText = [...renderGap(f.gap, MAX_GAP_LINES), ...renderFile(f, trimContext)].join(
      '\n',
    );
    // Always render the first file; after that, whole files elide once the budget is spent.
    if (elidedFiles > 0 || (rendered > 0 && length + blockText.length + 1 > MAX_DIGEST_CHARS)) {
      elidedFiles += 1;
      elidedAdded += f.added;
      elidedRemoved += f.removed;
      continue;
    }
    parts.push(blockText);
    rendered += 1;
    length += blockText.length + 1;
  }
  if (elidedFiles > 0)
    parts.push(
      `… ${String(elidedFiles)} more file${elidedFiles === 1 ? '' : 's'} (+${String(elidedAdded)}/−${String(elidedRemoved)}) — full diff in log`,
    );
  const digest = parts.join('\n');
  // A digest that saves nothing on a plain diff is overhead; keep the original bytes.
  if (plain && digest.length >= text.length) return output;
  return digest.length <= MAX_DIGEST_CHARS
    ? digest
    : `${digest.slice(0, MAX_DIGEST_CHARS)}\n… [cut at ${String(MAX_DIGEST_CHARS)} chars; read_log id="${logId}"]`;
}
