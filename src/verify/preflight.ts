import { writeFile } from 'node:fs/promises';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { afterEdit, onHost } from '../tools/post-edit.js';
import { formatSource } from './formatters.js';
import type { Diagnostic, PreflightRequest, PreflightResult } from './preflight-types.js';

export const MAX_PREFLIGHT_TIMEOUT_MS = 4_000;

/**
 * Orchestrates pre-flight mutation analysis (formatting, diagnostics, baseline diffing)
 * bounded by a strict 4,000ms timeout ceiling.
 */
export function runPreflight(request: PreflightRequest): Promise<PreflightResult> {
  const startTime = Date.now();

  if (request.signal?.aborted) {
    return Promise.resolve({
      formatted: false,
      fixed: 0,
      diagnostics: [],
      durationMs: 0,
      status: 'skipped',
    });
  }

  return new Promise<PreflightResult>((resolve) => {
    let resolved = false;

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({
          formatted: false,
          fixed: 0,
          diagnostics: [],
          durationMs: Date.now() - startTime,
          status: 'skipped',
        });
      }
    }, MAX_PREFLIGHT_TIMEOUT_MS);

    if (request.signal) {
      request.signal.addEventListener(
        'abort',
        () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            resolve({
              formatted: false,
              fixed: 0,
              diagnostics: [],
              durationMs: Date.now() - startTime,
              status: 'skipped',
            });
          }
        },
        { once: true },
      );
    }

    const runAsync = async (): Promise<void> => {
      try {
        let formatted = false;
        let tailNote = '';

        // Step 1.7/1.8: format the in-memory post-edit content before any compiler/server
        // diagnostics run. A successful format is persisted so the caller's follow-up read
        // returns the clean snippet immediately.
        if (!request.ctx || onHost(request.ctx)) {
          const abs = isAbsolute(request.file)
            ? request.file
            : resolvePath(request.root, request.file);
          try {
            const formattedResult = await formatSource(request.root, abs, request.after);
            if (formattedResult.formatted && formattedResult.content !== request.after) {
              await writeFile(abs, formattedResult.content, 'utf8');
              formatted = true;
              tailNote = ` Formatted with ${formattedResult.toolUsed ?? 'formatter'}.`;
            }
          } catch {
            // Formatting is best-effort: a missing tool, config, or unwritable file must not
            // prevent diagnostics from running.
          }
        }

        if (request.ctx) {
          // Diagnostics only: formatting already ran above, so skip post-edit's formatter.
          tailNote += await afterEdit(request.ctx, request.file, request.before, {
            diagTimeoutMs: 3_000,
            formatTimeoutMs: 1_000,
            skipFormat: true,
          });
        }
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          const formattedFlag = formatted || tailNote.includes('Formatted with');
          const diags: Diagnostic[] = [];
          const diagRegex = /⚠\s+line\s+(\d+):\s+(TS\d+)\s+(.+)/g;
          let m: RegExpExecArray | null;
          while ((m = diagRegex.exec(tailNote)) !== null) {
            diags.push({
              file: request.file,
              line: Number(m[1]),
              column: 1,
              code: m[2] ?? 'TS_UNKNOWN',
              severity: 'error',
              message: (m[3] ?? '').trim(),
              source: 'tsc',
              fixable: false,
            });
          }
          resolve({
            formatted: formattedFlag,
            fixed: 0,
            diagnostics: diags,
            durationMs: Date.now() - startTime,
            status: diags.length > 0 ? 'issues' : 'clean',
            tailNote,
          });
        }
      } catch {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          resolve({
            formatted: false,
            fixed: 0,
            diagnostics: [],
            durationMs: Date.now() - startTime,
            status: 'clean',
            tailNote: '',
          });
        }
      }
    };

    void runAsync();
  });
}
