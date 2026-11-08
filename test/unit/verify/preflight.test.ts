import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPreflight } from '../../../src/verify/preflight.js';
import type { PreflightRequest } from '../../../src/verify/preflight-types.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

describe('runPreflight hub', () => {
  it('returns clean status for valid request', async () => {
    const req: PreflightRequest = {
      root: '/fake/root',
      file: 'src/app.ts',
      before: 'const x = 1;',
      after: 'const x = 2;',
      operation: 'str_replace',
    };

    const res = await runPreflight(req);
    expect(res.status).toBe('clean');
    expect(res.diagnostics).toEqual([]);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('aborts and returns skipped when AbortSignal is triggered', async () => {
    const controller = new AbortController();
    const req: PreflightRequest = {
      root: '/fake/root',
      file: 'src/app.ts',
      before: 'const x = 1;',
      after: 'const x = 2;',
      operation: 'str_replace',
      signal: controller.signal,
    };

    controller.abort();
    const res = await runPreflight(req);
    expect(res.status).toBe('skipped');
  });

  it('correctly sets operation and passes through preflight result', async () => {
    const req: PreflightRequest = {
      root: '/fake/root',
      file: 'src/app.ts',
      before: 'export function a() {}',
      after: 'export function a() { return 1; }',
      operation: 'multi_edit',
    };

    const res = await runPreflight(req);
    expect(res.status).toBe('clean');
    expect(res.formatted).toBe(false);
    expect(res.fixed).toBe(0);
  });

  it('formats before diagnostics and persists the formatted snippet', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true });
    await writeFile(join(root, '.prettierrc'), '{}');
    const bin = join(root, 'node_modules/.bin/prettier');
    await writeFile(bin, '#!/bin/sh\ncat >/dev/null\nprintf "const x = 1;\\n"\n');
    await chmod(bin, 0o755);
    const abs = join(root, 'a.ts');
    await writeFile(abs, 'const x=1;\n');
    const ctx = await toolContext(root);

    const res = await runPreflight({
      root,
      file: abs,
      before: '',
      after: 'const x=1;\n',
      operation: 'write_file',
      ctx,
    });

    expect(res.formatted).toBe(true);
    expect(res.tailNote).toContain('Formatted with prettier');
    expect(await readFile(abs, 'utf8')).toBe('const x = 1;\n');
  });

  it('leaves the file untouched when no formatter is configured', async () => {
    const root = await tempDir();
    const abs = join(root, 'a.ts');
    await writeFile(abs, 'const x=1;\n');
    const ctx = await toolContext(root);

    const res = await runPreflight({
      root,
      file: abs,
      before: '',
      after: 'const x=1;\n',
      operation: 'write_file',
      ctx,
    });

    expect(res.formatted).toBe(false);
    expect(await readFile(abs, 'utf8')).toBe('const x=1;\n');
  });
});
