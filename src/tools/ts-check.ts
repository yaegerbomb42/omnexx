import { askTsWorker, disposeTsWorkers, hasRepoTypescript, LS_PRELUDE } from './ts-worker.js';

/** One diagnostic on the edited file or an affected reverse-importer. */
export interface Diag {
  file?: string;
  line: number;
  code: string;
  message: string;
}

export interface DiagPair {
  before: Diag[];
  after: Diag[];
}

/** The worker answers "diagnostics for this file and affected reverse-importers before and after the edit". */
const WORKER_SOURCE = `${LS_PRELUDE}
const path = require('node:path');

function getDiagnosticsForFile(f, targetFile) {
  const isTarget = f === targetFile;
  const raw = isTarget
    ? [...ls.getSyntacticDiagnostics(f), ...ls.getSemanticDiagnostics(f)]
    : ls.getSemanticDiagnostics(f);

  const relFile = path.relative(root, f);
  return raw.map((d) => ({
    ...(isTarget ? {} : { file: relFile }),
    line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0,
    code: 'TS' + d.code,
    message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
  }));
}

function findReverseImporters(targetFile) {
  const targetBase = targetFile.replace(/\\.[cm]?[jt]sx?$/, '');
  const importers = [];
  const allFiles = host.getScriptFileNames();
  for (const f of allFiles) {
    if (f === targetFile) continue;
    const snap = host.getScriptSnapshot(f);
    if (!snap) continue;
    const text = snap.getText(0, snap.getLength());
    const pre = ts.preProcessFile(text);
    const dir = path.dirname(f);
    for (const imp of pre.importedFiles) {
      const resolved = path.resolve(dir, imp.fileName).replace(/\\.[cm]?[jt]sx?$/, '');
      if (resolved === targetBase) {
        importers.push(f);
        break;
      }
    }
    if (importers.length >= 5) break;
  }
  return importers;
}

function diags(file, text) {
  overrides.set(file, text);
  versions.set(file, (versions.get(file) || 0) + 1);

  const targetDiags = getDiagnosticsForFile(file, file);
  const importers = findReverseImporters(file);
  const importerDiags = importers.flatMap((imp) => getDiagnosticsForFile(imp, file));

  return [...targetDiags, ...importerDiags];
}
parentPort.on('message', ({ id, file, before, after }) => {
  reply(id, () => {
    try {
      return { before: diags(file, before), after: diags(file, after) };
    } finally {
      overrides.delete(file);
      versions.set(file, (versions.get(file) || 0) + 1);
    }
  });
});
`;

export const TS_EXTENSIONS = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

/** One file's before/after pair for a batch check. */
export interface BatchFile {
  file: string;
  before: string;
  after: string;
}

/**
 * Batch worker: diagnostics for a whole edit set at once. Every override is applied before
 * collecting, so a rename in one file plus its call-site updates in others type-checks as the
 * consistent set it is — per-file checks would flag the not-yet-updated importers as breakage.
 * Every diagnostic is tagged with its file (relative to root) so callers can attribute it.
 * Importer discovery is one scan for all targets, not one scan per target.
 */
const BATCH_WORKER_SOURCE = `${LS_PRELUDE}
const path = require('node:path');

function getDiagnosticsForFile(f, targets) {
  if (!host.getScriptSnapshot(f)) return [];
  const isTarget = targets.has(f);
  const raw = isTarget
    ? [...ls.getSyntacticDiagnostics(f), ...ls.getSemanticDiagnostics(f)]
    : ls.getSemanticDiagnostics(f);
  const relFile = path.relative(root, f);
  return raw.map((d) => ({
    file: relFile,
    line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0,
    code: 'TS' + d.code,
    message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
  }));
}

function collect(targetFiles) {
  const targets = new Set(targetFiles);
  const bases = new Map(targetFiles.map((f) => [f.replace(/\\.[cm]?[jt]sx?$/, ''), f]));
  const stems = new Set(targetFiles.map((f) => path.basename(f).replace(/\\.[cm]?[jt]sx?$/, '')));
  const importers = new Set();
  for (const f of host.getScriptFileNames()) {
    if (targets.has(f) || importers.size >= 25) continue;
    const snap = host.getScriptSnapshot(f);
    if (!snap) continue;
    const pre = ts.preProcessFile(snap.getText(0, snap.getLength()));
    const dir = path.dirname(f);
    for (const imp of pre.importedFiles) {
      const resolved = path.resolve(dir, imp.fileName).replace(/\\.[cm]?[jt]sx?$/, '');
      const stem = path.basename(imp.fileName).replace(/\\.[cm]?[jt]sx?$/, '');
      if (bases.has(resolved) || stems.has(stem)) {
        importers.add(f);
        break;
      }
    }
  }
  const out = [];
  for (const f of [...targetFiles, ...importers]) out.push(...getDiagnosticsForFile(f, targets));
  out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.code < b.code ? -1 : 1)));
  return out;
}

function applyOverrides(files, key) {
  for (const f of files) {
    overrides.set(f.file, f[key]);
    versions.set(f.file, (versions.get(f.file) || 0) + 1);
  }
}

parentPort.on('message', ({ id, files }) => {
  reply(id, () => {
    try {
      const targets = files.map((f) => f.file);
      applyOverrides(files, 'before');
      const before = collect(targets);
      applyOverrides(files, 'after');
      const after = collect(targets);
      return { before, after };
    } finally {
      for (const f of files) {
        overrides.delete(f.file);
        versions.set(f.file, (versions.get(f.file) || 0) + 1);
      }
    }
  });
});
`;

/**
 * Diagnostics for a set of files before and after a multi-file edit, with every file's
 * candidate text applied at once, or null when the repo has no TypeScript, the checker
 * failed, or it took longer than `timeoutMs`.
 */
export async function checkTsBatch(
  root: string,
  files: readonly BatchFile[],
  timeoutMs: number,
): Promise<DiagPair | null> {
  return askTsWorker<DiagPair>(
    'check-batch',
    BATCH_WORKER_SOURCE,
    root,
    { files: files.map((f) => ({ file: f.file, before: f.before, after: f.after })) },
    timeoutMs,
  );
}

/** True when the repo has its own TypeScript and a tsconfig at the root. */
export const canCheck = hasRepoTypescript;

/**
 * Diagnostics for `file` before and after an edit, or null when the repo has no TypeScript, the
 * checker failed, or it took longer than `timeoutMs` (the checker keeps warming in the background,
 * so the next edit is usually fast).
 */
export async function checkTs(
  root: string,
  file: string,
  before: string,
  after: string,
  timeoutMs: number,
): Promise<DiagPair | null> {
  const r = await askTsWorker<DiagPair>(
    'check',
    WORKER_SOURCE,
    root,
    { file, before, after },
    timeoutMs,
  );
  return r;
}

/** Stop every warm checker (tests, shutdown). */
export const disposeCheckers = disposeTsWorkers;

/**
 * The batch worker answers "diagnostics for this whole set of files, plus their reverse
 * importers, before and after the set is applied" — the set-level check a multi-file edit
 * needs, where checking one file at a time would flag the intermediates.
 */

export interface FilePair {
  file: string;
  before: string;
  after: string;
}

/**
 * Diagnostics for a set of files (and their reverse importers) before and after the set is
 * applied, or null when the repo has no TypeScript, the checker failed, or it timed out.
 * `before` is ignored by the worker (it reads the disk state); it is part of the pair for
 * symmetry with checkTs.
 */
export async function checkTsFiles(
  root: string,
  files: readonly FilePair[],
  timeoutMs: number,
): Promise<DiagPair | null> {
  return askTsWorker<DiagPair>('check-batch', BATCH_WORKER_SOURCE, root, { files }, timeoutMs);
}
