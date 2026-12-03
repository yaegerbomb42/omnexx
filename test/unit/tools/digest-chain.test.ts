import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Executor } from '../../../src/core/exec.js';
import { bashTool } from '../../../src/tools/bash.js';
import { tempRepo } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

/**
 * Integration: the bash shaping chain routes each output class to its digest —
 * test → diagnostic → install → diff → build → middle-rescue trim — and compound
 * outputs follow that precedence. Fixtures run through the real bashTool with a
 * fake executor, so policy, lease, shaping, and stagnation wiring all participate.
 */

const VITEST_FAIL = `
 RUN  v3.2.4 /repo

 ❯ src/add.test.ts (1 test | 1 failed) 8ms
   × adds two numbers 4ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/add.test.ts > adds two numbers
AssertionError: expected 4 to be 5

- Expected
+ Received

- 5
+ 4

 ❯ node_modules/@vitest/expect/dist/index.js:99:5
 ❯ src/add.test.ts:7:28
      5| describe('add', () => {
      6|   it('adds two numbers', () => {
      7|     expect(add(2, 2)).toBe(5)
       |                            ^
      8|   })

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

 Test Files  1 failed (1)
      Tests  2 passed | 1 failed (3)
   Duration  180ms
`;

const TSC_CASCADE = `src/m-types.ts(4,12): error TS2353: Object literal may only specify known properties, and 'id' does not exist in type 'User'.
src/a1.ts(4,39): error TS2339: Property 'id' does not exist on type 'User'.
src/a2.ts(9,15): error TS2339: Property 'id' does not exist on type 'User'.
src/a3.ts(2,8): error TS2339: Property 'id' does not exist on type 'User'.
src/a4.ts(21,4): error TS2339: Property 'id' does not exist on type 'User'.
`;

const NPM_OK = `npm warn deprecated har-validator@5.1.5: this library is no longer supported
npm warn deprecated uuid@3.4.0: uuid@10 and below is no longer supported.
npm warn deprecated request@2.88.2: request has been deprecated
${'npm http fetch GET 200 https://registry.npmjs.org/pkg 12ms\n'.repeat(30)}added 199 packages in 17s

42 packages are looking for funding
  run \`npm fund\` for details

14 vulnerabilities (4 moderate, 10 high)

To address all issues, run:
  npm audit fix
`;

const LOCKFILE_DIFF = `diff --git a/package-lock.json b/package-lock.json
index 1111111..2222222 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -10,6 +10,6 @@
   "packages": {
-    "node_modules/foo": { "version": "1.0.0" },
+    "node_modules/foo": { "version": "1.0.1" },
${'     "node_modules/bar": { "version": "2.0.0" },\n'.repeat(60)}diff --git a/src.ts b/src.ts
index 3333333..4444444 100644
--- a/src.ts
+++ b/src.ts
@@ -1,3 +1,3 @@
-export function fn5() { return 50; }
+export function fn5() { return 500; }
 export const keep = 1;
`;

const VITE_OK = `vite v5.4.21 building for production...
transforming...
✓ 92 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.46 kB │ gzip: 0.30 kB
dist/assets/style-TZrNw7dA.css    0.02 kB │ gzip: 0.04 kB
dist/assets/main-T4u75Yrj.js    634.4 kB │ gzip: 98.2 kB
${'dist/assets/page-XXXX.js    4.12 kB │ gzip: 3.04 kB\n'.repeat(20)}✓ built in 1.41s
`;

function buriedErrorLog(): string {
  const lines = Array.from({ length: 3000 }, (_, i) => `log line ${i + 1} ok`);
  lines[1499] = 'ERROR: constraint violation on table users (unique email)';
  return lines.join('\n');
}

async function runWith(
  outputs: Record<string, { output: string; exitCode: number }>,
  command: string,
): Promise<string> {
  const root = await tempRepo();
  await writeFile(join(root, 'a.txt'), 'x\n');
  const exec: Executor = async (cmd, opts) => {
    const hit = outputs[cmd] ?? { output: 'ok\n', exitCode: 0 };
    if (opts.logPath) await writeFile(opts.logPath, hit.output);
    return { output: hit.output, exitCode: hit.exitCode, timedOut: false, durationMs: 1 };
  };
  const ctx = await toolContext(root, { exec });
  const r = await bashTool.run({ command }, ctx);
  return r.content;
}

describe('bash digest chain routing', () => {
  it('test failures route to the test digest', async () => {
    const out = await runWith(
      { 'npx vitest run': { output: VITEST_FAIL, exitCode: 1 } },
      'npx vitest run',
    );
    expect(out).toContain('src/add.test.ts:7:28');
    expect(out).toContain('expected 4 to be 5');
    expect(out).not.toContain('node_modules');
  });

  it('tsc cascades route to the diagnostic digest, root first', async () => {
    const out = await runWith(
      { 'npx tsc --noEmit': { output: TSC_CASCADE, exitCode: 2 } },
      'npx tsc --noEmit',
    );
    expect(out).toContain('tsc: 5 errors in 5 files');
    expect(out).toContain('TS2353');
    expect(out).toContain('src/m-types.ts:4:12');
  });

  it('npm installs route to the install digest', async () => {
    const out = await runWith({ 'npm install': { output: NPM_OK, exitCode: 0 } }, 'npm install');
    expect(out).toContain('npm install: OK — added 199 packages in 17s');
    expect(out).toContain('audit: 14 vulnerabilities (4 moderate, 10 high)');
    expect(out).not.toContain('looking for funding');
  });

  it('diffs route to the diff digest with lockfile churn collapsed', async () => {
    const out = await runWith({ 'git diff': { output: LOCKFILE_DIFF, exitCode: 0 } }, 'git diff');
    expect(out).toContain('lockfile churn collapsed');
    expect(out).toContain('+export function fn5() { return 500; }');
  });

  it('bundler builds route to the build digest', async () => {
    const out = await runWith(
      { 'npm run build': { output: VITE_OK, exitCode: 0 } },
      'npm run build',
    );
    expect(out).toContain('vite build: OK in 1.41s');
    expect(out).toContain('92 modules');
    expect(out).not.toContain('transforming...');
  });

  it('long logs fall through to middle-rescue trimming', async () => {
    const out = await runWith(
      { 'cat app.log': { output: buriedErrorLog(), exitCode: 0 } },
      'cat app.log',
    );
    expect(out).toContain('L1500: ERROR: constraint violation on table users (unique email)');
    expect(out).toContain('signal lines in omitted region');
  });

  it('compound install+test output: the test digest wins', async () => {
    const out = await runWith(
      { 'npm install && npm test': { output: NPM_OK + VITEST_FAIL, exitCode: 1 } },
      'npm install && npm test',
    );
    expect(out).toContain('src/add.test.ts:7:28');
    expect(out).not.toContain('npm install: OK');
  });

  it('tsc errors under a build command: the diagnostic digest wins over build', async () => {
    const out = await runWith(
      {
        'npm run build': {
          output: `vite v5.4.21 building for production...\n${TSC_CASCADE}`,
          exitCode: 2,
        },
      },
      'npm run build',
    );
    expect(out).toContain('tsc: 5 errors in 5 files');
    expect(out).not.toContain('vite build:');
  });
});
