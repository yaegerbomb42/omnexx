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

// parsed.fileNames is frozen at worker start; files created later (write_file) would be
// invisible to reverse-importer discovery and to the LS program. Refresh the known set from
// the tsconfig globs when the target is unknown or the cache is stale, bumping versions of
// newly seen files so the LS re-reads them from disk.
let knownFiles = new Set(parsed.fileNames);
let lastRefresh = 0;
function refreshFileNames(force) {
  const now = Date.now();
  if (!force && now - lastRefresh < 2000) return;
  lastRefresh = now;
  try {
    const reparsed = ts.getParsedCommandLineOfConfigFile(cfgPath, {}, {
      ...ts.sys, onUnRecoverableConfigFileDiagnostic() {},
    });
    if (!reparsed) return;
    for (const f of reparsed.fileNames) {
      if (!knownFiles.has(f)) {
        knownFiles.add(f);
        versions.set(f, (versions.get(f) || 0) + 1);
      }
    }
  } catch {}
}
host.getScriptFileNames = () => [...new Set([...knownFiles, ...overrides.keys()])];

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
  refreshFileNames(!knownFiles.has(file));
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
      if (before === undefined) return { after: diags(file, after) };
      return { before: diags(file, before), after: diags(file, after) };
    } finally {
      overrides.delete(file);
      versions.set(file, (versions.get(file) || 0) + 1);
    }
  });
});
`;

export const TS_EXTENSIONS = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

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

/**
 * Diagnostics for `file` with `after` applied, without the before pass — for callers holding a
 * cached baseline for the pre-edit content. Null on the same conditions as {@link checkTs}.
 */
export async function checkTsAfter(
  root: string,
  file: string,
  after: string,
  timeoutMs: number,
): Promise<Diag[] | null> {
  const r = await askTsWorker<{ after: Diag[] }>(
    'check',
    WORKER_SOURCE,
    root,
    { file, after },
    timeoutMs,
  );
  return r ? r.after : null;
}

/** Stop every warm checker (tests, shutdown). */
export const disposeCheckers = disposeTsWorkers;
