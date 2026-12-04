import { describe, expect, it } from 'vitest';
import { diffDigest } from '../../../src/tools/diff-digest.js';

/**
 * Fixtures captured from real `git diff` runs (small / whitespace / binary / rename are
 * verbatim; lockfile and multi-file are generated with the same shapes and exact hunk
 * counts, since the verbatim captures run to tens of KB).
 */

const SMALL = `diff --git a/src.ts b/src.ts
index fd1b918..c7aae2e 100644
--- a/src.ts
+++ b/src.ts
@@ -3,7 +3,7 @@ export function fn1() { return 1; }
 export function fn2() { return 2; }
 export function fn3() { return 3; }
 export function fn4() { return 4; }
-export function fn5() { return 5; }
+export function fn5() { return 500; }
 export function fn6() { return 6; }
 export function fn7() { return 7; }
 export function fn8() { return 8; }
@@ -38,7 +38,7 @@ export function fn36() { return 36; }
 export function fn37() { return 37; }
 export function fn38() { return 38; }
 export function fn39() { return 39; }
-export function fn40() { return 40; }
+export function fn40() { return 4000; }
 export function fn41() { return 41; }
 export function fn42() { return 42; }
 export function fn43() { return 43; }
`;

const WS = `diff --git a/ws.txt b/ws.txt
index 7a28df3..fcf1305 100644
--- a/ws.txt
+++ b/ws.txt
@@ -1,4 +1,4 @@
-alpha
-beta
+alpha  
+beta\t
 gamma
 delta
`;

const BIN = `diff --git a/bin.dat b/bin.dat
index c8b49c8..991c98a 100644
Binary files a/bin.dat and b/bin.dat differ
`;

const RENAME = `diff --git a/added.ts b/added.ts
new file mode 100644
index 0000000..4d69697
--- /dev/null
+++ b/added.ts
@@ -0,0 +1 @@
+export const added = true;
diff --git a/mod7.ts b/mod7.ts
deleted file mode 100644
index d52737c..0000000
--- a/mod7.ts
+++ /dev/null
@@ -1,30 +0,0 @@
${Array.from({ length: 30 }, (_, i) => `-export const m7_${String(i)} = ${String(i)};`).join('\n')}
diff --git a/mod3.ts b/renamed-mod.ts
similarity index 96%
rename from mod3.ts
rename to renamed-mod.ts
index da9df21..305529a 100644
--- a/mod3.ts
+++ b/renamed-mod.ts
@@ -1,7 +1,7 @@
 export const m3_0 = 0;
 export const m3_1 = 1;
 export const m3_2 = 2;
-export const m3_3 = 3;
+export const m3_3 = 99;
 export const m3_4 = 4;
 export const m3_5 = 5;
 export const m3_6 = 6;
`;

/** Lockfile with 120 version bumps (one dense hunk, as git emits) plus a 1-line code change. */
function lockDiff(): string {
  const body: string[] = [];
  for (let i = 0; i < 120; i++) {
    body.push(`     "node_modules/dep${String(i)}": {`);
    body.push(`-      "version": "1.0.${String(i)}",`);
    body.push(`+      "version": "2.0.${String(i)}",`);
    body.push('       "resolved": "https://registry.example.com/x.tgz",');
    body.push('     },');
  }
  const lock = [
    'diff --git a/package-lock.json b/package-lock.json',
    'index 1111111..2222222 100644',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    `@@ -1,${String(120 * 4)} +1,${String(120 * 4)} @@`,
    ...body,
  ].join('\n');
  return `${lock}\n${SMALL}`;
}

/** 30 files × 3 changed lines each: over the 6000-char budget, so whole files must elide. */
function multiDiff(): string {
  const sections: string[] = [];
  for (let f = 0; f < 30; f++) {
    const body: string[] = [];
    for (let j = 0; j < 15; j++) {
      if (j === 2 || j === 7 || j === 12) {
        body.push(`-export const m${String(f)}_${String(j)} = ${String(j)};`);
        body.push(`+export const m${String(f)}_${String(j)} = ${String(j * 7)};`);
      } else {
        body.push(` export const m${String(f)}_${String(j)} = ${String(j)};`);
      }
    }
    sections.push(
      [
        `diff --git a/mod${String(f)}.ts b/mod${String(f)}.ts`,
        'index 1111111..2222222 100644',
        `--- a/mod${String(f)}.ts`,
        `+++ b/mod${String(f)}.ts`,
        '@@ -1,15 +1,15 @@',
        ...body,
      ].join('\n'),
    );
  }
  return sections.join('\n');
}

describe('diffDigest', () => {
  it('passes a small plain diff through byte-identical', () => {
    expect(diffDigest(SMALL, 'cmd-1')).toBe(SMALL);
  });

  it('collapses lockfile churn to counts and keeps the code hunks (≤10% of raw)', () => {
    const raw = lockDiff();
    const digest = diffDigest(raw, 'cmd-2') ?? '';
    expect(digest.length).toBeLessThanOrEqual(raw.length * 0.1);
    expect(digest).toContain('diff: 2 files, +122/−122 lines');
    expect(digest).toContain('package-lock.json (+120/−120) — lockfile churn collapsed');
    expect(digest).not.toContain('"version": "2.0.57"');
    // The real code change survives verbatim, both hunks.
    expect(digest).toContain('+export function fn5() { return 500; }');
    expect(digest).toContain('+export function fn40() { return 4000; }');
    expect(digest).toContain('src.ts (+2/−2)');
    expect(digest).toContain('read_log id="cmd-2"');
  });

  it('elides whole files over budget with counts that sum to the header', () => {
    const raw = multiDiff();
    const digest = diffDigest(raw, 'cmd-3') ?? '';
    expect(raw.length).toBeGreaterThan(6_000);
    expect(digest.length).toBeLessThanOrEqual(6_100);
    expect(digest).toContain('diff: 30 files, +90/−90 lines');
    const elision = /… (\d+) more files \(\+(\d+)\/−(\d+)\)/.exec(digest);
    expect(elision).not.toBeNull();
    const shown = [...digest.matchAll(/^mod\d+\.ts \(\+3\/−3\)$/gm)].length;
    expect(shown + Number(elision?.[1])).toBe(30);
    expect(shown * 3 + Number(elision?.[2])).toBe(90);
    expect(shown * 3 + Number(elision?.[3])).toBe(90);
    // First files keep their hunks intact.
    expect(digest).toContain('+export const m0_2 = 14;');
  });

  it('classifies whitespace-only, binary, new, deleted, and renamed files in one line each', () => {
    expect(diffDigest(WS, 'cmd-4')).toContain('ws.txt (+2/−2, whitespace only)');
    const bin = diffDigest(BIN, 'cmd-5') ?? '';
    expect(bin).toContain('bin.dat (binary, changed)');
    expect(bin).toContain('diff: 1 file (1 binary), +0/−0 lines');
    const ren = diffDigest(RENAME, 'cmd-6') ?? '';
    expect(ren).toContain('added.ts (new) (+1/−0)');
    expect(ren).toContain('mod7.ts (deleted) (+0/−30)');
    expect(ren).toContain('mod3.ts → renamed-mod.ts (+1/−1)');
    expect(ren).toContain('+export const m3_3 = 99;');
    expect(ren).toContain('diff: 3 files, +2/−31 lines');
  });

  it('trims context on oversized hunks and marks them', () => {
    const ctx = Array.from({ length: 200 }, (_, i) => ` const c${String(i)} = ${String(i)};`);
    const raw = [
      'diff --git a/big.ts b/big.ts',
      'index 1111111..2222222 100644',
      '--- a/big.ts',
      '+++ b/big.ts',
      '@@ -1,201 +1,201 @@',
      ...ctx.slice(0, 100),
      '-const target = 1;',
      '+const target = 2;',
      ...ctx.slice(100),
    ].join('\n');
    const digest = diffDigest(raw, 'cmd-7') ?? '';
    expect(digest).toContain('(context trimmed)');
    expect(digest).toContain('+const target = 2;');
    expect(digest).toContain(' const c99 = 99;');
    expect(digest).not.toContain('const c0 = 0;');
    expect(digest).not.toContain('const c199 = 199;');
    expect(digest.length).toBeLessThan(raw.length * 0.25);
  });

  it('trims context on medium multi-file diffs before eliding anything', () => {
    // 8 files × 3 hunks of 7 lines (3 context each side), like a real feature diff.
    const sections: string[] = [];
    for (let f = 0; f < 8; f++) {
      const hunks: string[] = [];
      for (let h = 0; h < 3; h++) {
        hunks.push(
          `@@ -${String(h * 10 + 1)},7 +${String(h * 10 + 1)},7 @@`,
          ` export const a${String(f)}_${String(h)} = computeAlpha(input);`,
          ` export const b${String(f)}_${String(h)} = computeBeta(input);`,
          ` export const c${String(f)}_${String(h)} = computeGamma(input);`,
          `-export const old${String(f)}_${String(h)} = legacyValue(input);`,
          `+export const new${String(f)}_${String(h)} = modernValue(input);`,
          ` export const d${String(f)}_${String(h)} = computeDelta(input);`,
          ` export const e${String(f)}_${String(h)} = computeEpsilon(input);`,
          ` export const f${String(f)}_${String(h)} = computeZeta(input);`,
        );
      }
      sections.push(
        [
          `diff --git a/f${String(f)}.ts b/f${String(f)}.ts`,
          'index 1111111..2222222 100644',
          `--- a/f${String(f)}.ts`,
          `+++ b/f${String(f)}.ts`,
          ...hunks,
        ].join('\n'),
      );
    }
    const raw = sections.join('\n');
    const digest = diffDigest(raw, 'cmd-7b') ?? '';
    expect(digest).toContain('diff: 8 files, +24/−24 lines');
    expect(digest).not.toContain('more files');
    expect(digest).toContain('(context trimmed)');
    expect(digest).toContain('+export const new7_2 = modernValue(input);');
    expect(digest).toContain(' export const c7_2 = computeGamma(input);'); // neighbor kept
    expect(digest).not.toContain('a7_2'); // far context shed
    expect(digest.length).toBeLessThan(raw.length * 0.75);
  });

  it('caps snapshot hunks harder than code hunks', () => {
    const body = Array.from({ length: 100 }, (_, i) => `+  "key${String(i)}": ${String(i)},`);
    const raw = [
      'diff --git a/__snapshots__/app.snap b/__snapshots__/app.snap',
      'index 1111111..2222222 100644',
      '--- a/__snapshots__/app.snap',
      '+++ b/__snapshots__/app.snap',
      '@@ -1,1 +1,101 @@',
      ' exports[`app 1`] = `',
      ...body,
    ].join('\n');
    const digest = diffDigest(raw, 'cmd-8') ?? '';
    expect(digest).toContain('more hunk lines in this file (+100/−0 total)');
    const shown = (digest.match(/"key\d+"/g) ?? []).length;
    expect(shown).toBeLessThanOrEqual(30);
  });

  it('renders mode-only changes and generated files as one line', () => {
    const raw = [
      'diff --git a/run.sh b/run.sh',
      'old mode 100644',
      'new mode 100755',
      'diff --git a/dist/app.min.js b/dist/app.min.js',
      'index 1111111..2222222 100644',
      '--- a/dist/app.min.js',
      '+++ b/dist/app.min.js',
      '@@ -1 +1 @@',
      '-var a=1;',
      '+var a=2;',
    ].join('\n');
    const digest = diffDigest(raw, 'cmd-9') ?? '';
    expect(digest).toContain('run.sh (mode 100644 → 100755)');
    expect(digest).toContain('dist/app.min.js (+1/−1) — generated file collapsed');
  });

  it('keeps the commit preamble of git show output', () => {
    const raw = `commit abc1234\nAuthor: T <t@t.t>\nDate: Thu Dec 3 2026\n\n    fix the thing\n\n${lockDiff()}`;
    const digest = diffDigest(raw, 'cmd-10') ?? '';
    expect(digest).toContain('commit abc1234');
    expect(digest).toContain('fix the thing');
    expect(digest).toContain('package-lock.json (+120/−120) — lockfile churn collapsed');
  });

  it('digests plain diff -u output without git headers', () => {
    const body = Array.from({ length: 200 }, (_, i) =>
      i === 100 ? '-old line\n+new line' : ` context ${String(i)}`,
    );
    const raw = `--- a/x.txt\n+++ b/x.txt\n@@ -1,200 +1,200 @@\n${body.join('\n')}`;
    const digest = diffDigest(raw, 'cmd-11') ?? '';
    expect(digest).toContain('diff: 1 file, +1/−1 lines');
    expect(digest).toContain('+new line');
  });

  it('declines non-diff output', () => {
    expect(diffDigest('hello\nworld\n', 'cmd-12')).toBeUndefined();
    expect(
      diffDigest('On branch main\nChanges not staged for commit:\n\tmodified: src.ts\n', 'cmd-13'),
    ).toBeUndefined();
    expect(
      diffDigest(' src.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)\n', 'cmd-14'),
    ).toBeUndefined();
    expect(diffDigest('- Expected\n+ Received\n\n- 5\n+ 4\n', 'cmd-15')).toBeUndefined();
    expect(
      diffDigest('we talked about diff --git headers in prose\nno hunks here\n', 'cmd-16'),
    ).toBeUndefined();
  });
});
