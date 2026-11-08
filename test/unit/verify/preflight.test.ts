import { describe, expect, it } from 'vitest';
import { runPreflight } from '../../../src/verify/preflight.js';
import type { PreflightRequest } from '../../../src/verify/preflight-types.js';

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
});
