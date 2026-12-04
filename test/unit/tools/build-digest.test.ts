import { describe, expect, it } from 'vitest';
import { buildDigest } from '../../../src/tools/build-digest.js';

/**
 * Fixtures: vite/esbuild outputs are real captures from a scaffolded multi-entry project
 * (vite 5.4.21, esbuild from the same install); webpack/next/rollup use recorded formats
 * (those bundlers are not installed here). Ratios assert digest vs raw chars.
 */

const VITE_SUCCESS = `vite v5.4.21 building for production...
transforming...
✓ 92 modules transformed.
rendering chunks...
computing gzip size...
dist/page01.html                  0.26 kB │ gzip: 0.18 kB
dist/page02.html                  0.26 kB │ gzip: 0.18 kB
dist/page03.html                  0.26 kB │ gzip: 0.18 kB
dist/page04.html                  0.26 kB │ gzip: 0.18 kB
dist/page05.html                  0.26 kB │ gzip: 0.18 kB
dist/page07.html                  0.26 kB │ gzip: 0.18 kB
dist/page06.html                  0.26 kB │ gzip: 0.18 kB
dist/page08.html                  0.26 kB │ gzip: 0.18 kB
dist/page09.html                  0.26 kB │ gzip: 0.18 kB
dist/page10.html                  0.26 kB │ gzip: 0.18 kB
dist/page11.html                  0.26 kB │ gzip: 0.18 kB
dist/page12.html                  0.26 kB │ gzip: 0.18 kB
dist/page13.html                  0.26 kB │ gzip: 0.18 kB
dist/page14.html                  0.26 kB │ gzip: 0.18 kB
dist/page15.html                  0.26 kB │ gzip: 0.18 kB
dist/page16.html                  0.26 kB │ gzip: 0.18 kB
dist/page17.html                  0.26 kB │ gzip: 0.18 kB
dist/page18.html                  0.26 kB │ gzip: 0.18 kB
dist/page19.html                  0.26 kB │ gzip: 0.18 kB
dist/page20.html                  0.26 kB │ gzip: 0.18 kB
dist/page21.html                  0.26 kB │ gzip: 0.18 kB
dist/page22.html                  0.26 kB │ gzip: 0.18 kB
dist/page23.html                  0.26 kB │ gzip: 0.18 kB
dist/page24.html                  0.26 kB │ gzip: 0.18 kB
dist/page25.html                  0.26 kB │ gzip: 0.18 kB
dist/page26.html                  0.26 kB │ gzip: 0.18 kB
dist/page27.html                  0.26 kB │ gzip: 0.18 kB
dist/page28.html                  0.26 kB │ gzip: 0.18 kB
dist/page29.html                  0.26 kB │ gzip: 0.18 kB
dist/page30.html                  0.26 kB │ gzip: 0.18 kB
dist/index.html                   0.32 kB │ gzip: 0.21 kB
dist/assets/style-TZrNw7dA.css    0.02 kB │ gzip: 0.04 kB
dist/assets/style-DQkveUnu.js     0.75 kB │ gzip: 0.43 kB │ map:   0.10 kB
dist/assets/page01-z4xdJtnV.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page02-BOVI25jK.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page03-C5rHMLEm.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page04-jmgmv2uG.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page05-DMzDu7yM.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page06-CvW2CBkz.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page07-B1Mcvrxb.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page08-CcHH9vNu.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page09-eUQOocnV.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page10-B0WI_u9k.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page11-BWPRNXxN.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page12-R19pn7tG.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page13-DC5VkuL6.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page14-BTmUrBRm.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page15-CgaaloUB.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page16-CUQv0iW1.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page17-DrRFO8kC.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page18-C7g-8RIm.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page19-BgG7_-X8.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page20-BCP3V-DT.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page21-DmaH3UcT.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page22-Jwt-xZ3C.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page23-C6p0NCbm.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page24-DaZKRtuM.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page25-pYbAWxsx.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page26-DzfNpO0K.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page27-BtzMWaEi.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page28-FkGI0S6v.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/page29-WGrotXp4.js    4.12 kB │ gzip: 3.03 kB │ map:   4.28 kB
dist/assets/page30-ZXR7N8kb.js    4.12 kB │ gzip: 3.04 kB │ map:   4.28 kB
dist/assets/main-T4u75Yrj.js    634.44 kB │ gzip: 4.22 kB │ map: 639.44 kB

(!) Some chunks are larger than 500 kB after minification. Consider:
- Using dynamic import() to code-split the application
- Use build.rollupOptions.output.manualChunks to improve chunking: https://rollupjs.org/configuration-options/#output-manualchunks
- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.
✓ built in 1.41s
`;
const VITE_FAILURE = `vite v5.4.21 building for production...
transforming...
✓ 63 modules transformed.
x Build failed in 404ms
error during build:
src/pages/page03.js (2:15): Expression expected
file: /tmp/vite-fixture/src/pages/page03.js:2:15

1: import { missing } from "./does-not-exist.js";
2: const broken = ;
                  ^
3: console.log(missing);

    at getRollupError (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/parseAst.js:355:41)
    at ParseError.initialise (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:16538:28)
    at convertNode (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:18011:10)
    at convertProgram (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:17247:12)
    at Module.setSource (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:19075:24)
    at async ModuleLoader.addModuleSource (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:23569:9)
`;
const VITE_RESOLVE = `vite v5.4.21 building for production...
transforming...
✓ 63 modules transformed.
x Build failed in 372ms
error during build:
Could not resolve "./does-not-exist.js" from "src/pages/page03.js"
file: /tmp/vite-fixture/src/pages/page03.js
    at getRollupError (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/parseAst.js:355:41)
    at error (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/parseAst.js:351:42)
    at ModuleLoader.handleInvalidResolvedId (file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:23789:24)
    at file:///tmp/vite-fixture/node_modules/rollup/dist/es/shared/node-entry.js:23749:26
`;
const ESBUILD_SUCCESS = `
  dist-esbuild/out.js              590.5kb
  dist-esbuild/img01-ERFADZO6.svg    1.5kb
  dist-esbuild/img02-ERFADZO6.svg    1.5kb
  dist-esbuild/img03-ERFADZO6.svg    1.5kb
  dist-esbuild/img04-ERFADZO6.svg    1.5kb
  dist-esbuild/img05-ERFADZO6.svg    1.5kb
  dist-esbuild/img06-ERFADZO6.svg    1.5kb
  dist-esbuild/img07-ERFADZO6.svg    1.5kb
  dist-esbuild/img08-ERFADZO6.svg    1.5kb
  dist-esbuild/img09-ERFADZO6.svg    1.5kb
  dist-esbuild/img10-ERFADZO6.svg    1.5kb
  dist-esbuild/img11-ERFADZO6.svg    1.5kb
  dist-esbuild/img12-ERFADZO6.svg    1.5kb
  dist-esbuild/img13-ERFADZO6.svg    1.5kb
  dist-esbuild/img14-ERFADZO6.svg    1.5kb
  dist-esbuild/img15-ERFADZO6.svg    1.5kb
  dist-esbuild/out.css                15b 

⚡ Done in 73ms
`;
const ESBUILD_SVG_ERRORS = `✘ [ERROR] No loader is configured for ".svg" files: src/assets/img15.svg

    src/main.js:41:18:
      41 │ import img15 from "./assets/img15.svg"; console.log(img15);
         ╵                   ~~~~~~~~~~~~~~~~~~~~

✘ [ERROR] No loader is configured for ".svg" files: src/assets/img01.svg

    src/main.js:27:17:
      27 │ import img1 from "./assets/img01.svg"; console.log(img1);
         ╵                  ~~~~~~~~~~~~~~~~~~~~

✘ [ERROR] No loader is configured for ".svg" files: src/assets/img02.svg

    src/main.js:28:17:
      28 │ import img2 from "./assets/img02.svg"; console.log(img2);
         ╵                  ~~~~~~~~~~~~~~~~~~~~

✘ [ERROR] No loader is configured for ".svg" files: src/assets/img03.svg

    src/main.js:29:17:
      29 │ import img3 from "./assets/img03.svg"; console.log(img3);
         ╵                  ~~~~~~~~~~~~~~~~~~~~

✘ [ERROR] No loader is configured for ".svg" files: src/assets/img04.svg

    src/main.js:30:17:
      30 │ import img4 from "./assets/img04.svg"; console.log(img4);
         ╵                  ~~~~~~~~~~~~~~~~~~~~

✘ [ERROR] No loader is configured for ".svg" files: src/assets/img05.svg

    src/main.js:31:17:
      31 │ import img5 from "./assets/img05.svg"; console.log(img5);
         ╵                  ~~~~~~~~~~~~~~~~~~~~

6 of 15 errors shown (disable the message limit with --log-limit=0)
`;

const WEBPACK_SUCCESS = `asset main.js 1.24 MiB [emitted] [minimized] (name: main)
asset vendors.js 856 KiB [emitted] [minimized] (name: vendors)
asset styles.css 12.4 KiB [emitted] (name: main)
asset chunk-01.js 48.2 KiB [emitted] (name: chunk-01)
asset chunk-02.js 44.9 KiB [emitted] (name: chunk-02)
asset chunk-03.js 41.7 KiB [emitted] (name: chunk-03)
asset chunk-04.js 39.3 KiB [emitted] (name: chunk-04)
asset chunk-05.js 36.8 KiB [emitted] (name: chunk-05)
asset chunk-06.js 33.1 KiB [emitted] (name: chunk-06)
asset chunk-07.js 29.6 KiB [emitted] (name: chunk-07)
asset chunk-08.js 25.4 KiB [emitted] (name: chunk-08)
asset chunk-09.js 21.9 KiB [emitted] (name: chunk-09)
asset chunk-10.js 18.2 KiB [emitted] (name: chunk-10)
asset chunk-11.js 14.5 KiB [emitted] (name: chunk-11)
asset chunk-12.js 9.8 KiB [emitted] (name: chunk-12)
Entrypoint main 1.25 MiB = styles.css 12.4 KiB vendors.js 856 KiB main.js 1.24 MiB
runtime modules 2.4 KiB 4 modules
cacheable modules 1.9 MiB
  modules by path ./node_modules/ 1.6 MiB 120 modules
  modules by path ./src/ 300 KiB 45 modules
webpack 5.91.0 compiled successfully in 3421 ms
`;

const WEBPACK_FAILURE = `asset main.js 1.24 MiB [emitted] (name: main)
ERROR in ./src/index.js
Module not found: Error: Can't resolve './missing-module' in '/home/user/project/src'
 @ ./src/index.js 3:0-24
 @ ./src/app.js 1:0-18

WARNING in ./src/legacy.js
The 'mode' option has not been set, webpack will fallback to 'production' for this value.

webpack 5.91.0 compiled with 1 error and 1 warning in 1234 ms
`;

const NEXT_SUCCESS = `▲ Next.js 14.2.5

Creating an optimized production build ...
✓ Compiled successfully in 2.1s
✓ Linting and checking validity of types
✓ Collecting page data
✓ Generating static pages (12/12)
✓ Finalizing page optimization

Route (app)                              Size     First Load JS
┌ ○ /                                    5.3 kB        92.1 kB
├ ○ /about                               1.2 kB        88.4 kB
├ ● /blog/[slug]                         2.4 kB        89.6 kB
├ ƒ /api/users                           0 B            0 B
└ ○ /contact                             1.1 kB        88.3 kB
+ First Load JS shared by all            87.3 kB
  ├ chunks/webpack-8a2f.js               1.9 kB
  └ other shared chunks (total)          85.4 kB

○  (Static)   prerendered as static content
●  (SSG)      prerendered as static HTML
ƒ  (Dynamic)  server-rendered on demand
`;

const NEXT_FAILURE = `▲ Next.js 14.2.5

Creating an optimized production build ...
Failed to compile.

./src/app/page.tsx
Module not found: Can't resolve './missing-component' in '/home/user/project/src/app'

https://nextjs.org/docs/messages/module-not-found

> Build failed because of webpack errors
`;

const ROLLUP_SUCCESS = `src/index.js → dist/bundle.js, dist/bundle.cjs...
(!) Circular dependency
src/a.js -> src/b.js -> src/a.js
(!) Circular dependency
src/a.js -> src/b.js -> src/a.js
created dist/bundle.js, dist/bundle.cjs in 1.2s
`;

const TSC_OUTPUT = `src/index.ts(3,5): error TS2304: Cannot find name 'foo'.
src/util.ts(10,1): error TS2552: Cannot find name 'bar'. Did you mean 'baz'?
src/util.ts(14,9): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.
src/api.ts(22,3): error TS2339: Property 'results' does not exist on type 'Response'.
src/api.ts(31,7): error TS7006: Parameter 'event' implicitly has an 'any' type.
Found 5 errors in 3 files.
`;

const VITEST_OUTPUT = `RUN  v2.1.0 /home/user/project

 ✓ test/a.test.ts (3 tests) 12ms
 ✓ test/b.test.ts (5 tests) 9ms

 Test Files  2 passed (2)
      Tests  8 passed (8)
   Duration  1.02s
`;

describe('buildDigest', () => {
  it('vite success: ≤20% chars, duration/modules/largest asset kept, no progress lines', () => {
    expect(VITE_SUCCESS.length).toBeGreaterThanOrEqual(2500);
    const digest = buildDigest('npm run build', VITE_SUCCESS, 'cmd-1');
    expect(digest).toBeDefined();
    expect(digest!.length).toBeLessThanOrEqual(VITE_SUCCESS.length * 0.2);
    expect(digest).toContain('vite build: OK in 1.41s');
    expect(digest).toContain('92 modules');
    expect(digest).toContain('dist/assets/main-T4u75Yrj.js 634.4 kB');
    expect(digest).not.toMatch(/transforming|rendering chunks|computing gzip/);
    expect(digest).toContain('read_log id="cmd-1"');
  });

  it('vite success: asset totals equal the sum parsed from the fixture', () => {
    const digest = buildDigest('npm run build', VITE_SUCCESS, 'cmd-1')!;
    let totalKB = 0;
    let gzipKB = 0;
    let count = 0;
    for (const line of VITE_SUCCESS.split('\n')) {
      const m = /^(\S+)\s+([\d.]+)\s*(kB|MB|B)\s*│\s*gzip:\s*([\d.]+)\s*(kB|MB|B)/.exec(line);
      if (!m) continue;
      const toKB = (v: number, u: string): number =>
        u === 'MB' ? v * 1000 : u === 'B' ? v / 1000 : v;
      totalKB += toKB(Number(m[2]), m[3]!);
      gzipKB += toKB(Number(m[4]), m[5]!);
      count += 1;
    }
    expect(count).toBeGreaterThan(50);
    expect(digest).toContain(`${String(count)} assets, total ${totalKB.toFixed(1)} kB`);
    expect(digest).toContain(`gzip ${gzipKB.toFixed(1)} kB`);
    expect(digest).toContain(`… +${String(count - 5)} more assets`);
  });

  it('vite chunk-size warning retained with count, advice boilerplate dropped', () => {
    const digest = buildDigest('npm run build', VITE_SUCCESS, 'cmd-1')!;
    expect(digest).toContain('chunk-size: Some chunks are larger than 500 kB');
    expect(digest).not.toContain('manualChunks');
  });

  it('vite failure: ≤30% chars, error file:line and code frame kept', () => {
    const digest = buildDigest('npm run build', VITE_FAILURE, 'cmd-2');
    expect(digest).toBeDefined();
    expect(digest!.length).toBeLessThanOrEqual(VITE_FAILURE.length * 0.3);
    expect(digest).toContain('vite build: FAILED in 404ms');
    expect(digest).toContain('src/pages/page03.js (2:15): Expression expected');
    expect(digest).toContain('const broken = ;');
    expect(digest).not.toContain('at getRollupError');
  });

  it('vite unresolved import: error message and importing file kept', () => {
    const digest = buildDigest('npm run build', VITE_RESOLVE, 'cmd-3')!;
    expect(digest).toContain('vite build: FAILED');
    expect(digest).toContain('Could not resolve "./does-not-exist.js" from "src/pages/page03.js"');
    expect(digest.length).toBeLessThanOrEqual(VITE_RESOLVE.length * 0.3);
  });

  it('esbuild success: outputs collapse to totals + largest', () => {
    const digest = buildDigest('npm run build', ESBUILD_SUCCESS, 'cmd-4')!;
    expect(digest).toContain('esbuild build: OK in 73ms');
    expect(digest).toContain('17 assets, total 613.0 kB');
    expect(digest).toContain('dist-esbuild/out.js 590.5 kB');
    expect(digest).toContain('… +12 more assets');
    expect(digest.length).toBeLessThan(ESBUILD_SUCCESS.length * 0.5);
  });

  it('esbuild repeated errors dedupe with the true total', () => {
    const digest = buildDigest('npm run build', ESBUILD_SVG_ERRORS, 'cmd-5')!;
    expect(digest).toContain('esbuild build: FAILED — 15 errors');
    expect(digest).toContain('No loader is configured for ".svg" files');
    expect(digest).toContain('src/main.js:41:18');
    expect(digest).toContain('×6 like this');
    expect(digest.length).toBeLessThanOrEqual(ESBUILD_SVG_ERRORS.length * 0.3);
  });

  it('webpack success: assets collapse, compiled line becomes the header', () => {
    const digest = buildDigest('npm run build', WEBPACK_SUCCESS, 'cmd-6')!;
    expect(digest).toContain('webpack build: OK in 3421 ms');
    expect(digest).toContain('15 assets');
    expect(digest).toContain('main.js 1240.0 kB');
    expect(digest).toContain('… +10 more assets');
    expect(digest).not.toContain('modules by path');
    expect(digest.length).toBeLessThan(WEBPACK_SUCCESS.length * 0.5);
  });

  it('webpack failure: ERROR block kept verbatim, warning counted', () => {
    const digest = buildDigest('npm run build', WEBPACK_FAILURE, 'cmd-7')!;
    expect(digest).toContain('webpack build: FAILED in 1234 ms');
    expect(digest).toContain("Module not found: Error: Can't resolve './missing-module'");
    expect(digest).toContain('warnings:');
    expect(digest).toContain('./src/legacy.js');
  });

  it('next success: every route kept with First Load JS, whitespace compacted', () => {
    const digest = buildDigest('npm run build', NEXT_SUCCESS, 'cmd-8')!;
    expect(digest).toContain('next build: OK in 2.1s');
    expect(digest).toContain('5 routes, shared First Load JS 87.3 kB');
    for (const route of [
      '/ 5.3 kB / 92.1 kB',
      '/about 1.2 kB / 88.4 kB',
      '/blog/[slug] 2.4 kB / 89.6 kB',
      '/api/users 0 B / 0 B',
      '/contact 1.1 kB / 88.3 kB',
    ])
      expect(digest).toContain(route);
    expect(digest).not.toContain('prerendered as static content');
    expect(digest.length).toBeLessThan(NEXT_SUCCESS.length);
  });

  it('next failure: Failed to compile error kept', () => {
    const digest = buildDigest('npm run build', NEXT_FAILURE, 'cmd-9')!;
    expect(digest).toContain('next build: FAILED');
    expect(digest).toContain("Module not found: Can't resolve './missing-component'");
  });

  it('rollup: created outputs in header, repeated warnings counted', () => {
    const digest = buildDigest('npm run build', ROLLUP_SUCCESS, 'cmd-10')!;
    expect(digest).toContain('rollup build: OK');
    expect(digest).toContain('created dist/bundle.js, dist/bundle.cjs in 1.2s');
    expect(digest).toContain('Circular dependency ×2');
  });

  it('declines pure tsc output (diagnostic territory)', () => {
    expect(buildDigest('npm run build', TSC_OUTPUT, 'cmd-11')).toBeUndefined();
  });

  it('declines test-run output', () => {
    expect(buildDigest('npm test', VITEST_OUTPUT, 'cmd-12')).toBeUndefined();
  });

  it('declines diff output and small outputs', () => {
    expect(
      buildDigest('git diff', `diff --git a/x b/x\n${VITE_SUCCESS}`, 'cmd-13'),
    ).toBeUndefined();
    expect(
      buildDigest(
        'npm run build',
        'vite v5.4.21 building for production...\n✓ built in 10ms\n',
        'cmd-14',
      ),
    ).toBeUndefined();
  });

  it('digest never exceeds 1500 chars on the largest fixture', () => {
    const digest = buildDigest('npm run build', VITE_SUCCESS, 'cmd-15')!;
    expect(digest.length).toBeLessThanOrEqual(1500);
  });
});
