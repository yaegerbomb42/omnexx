import { describe, expect, it } from 'vitest';
import { bashTool } from '../../../src/tools/bash.js';
import { installDigest } from '../../../src/tools/install-digest.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

/**
 * Fixtures are real captures (npm 10.9.4 / pnpm 9.15.9 / yarn 1.22.22 in a sandbox; the audit
 * block and yarn success transcript use the tools' stable recorded formats, as the sandbox
 * registry proxy blocks the audit endpoint and yarnpkg.com).
 */

const NPM_OK = `npm warn deprecated har-validator@5.1.5: this library is no longer supported
npm warn deprecated uuid@3.4.0: uuid@10 and below is no longer supported.  For ESM codebases, update to uuid@latest.  For CommonJS codebases, use uuid@11 (but be aware this version will likely be deprecated in 2028).
npm warn deprecated request@2.88.2: request has been deprecated, see https://github.com/request/request/issues/3142
npm warn deprecated gauge@2.7.4: This package is no longer supported.
npm warn deprecated are-we-there-yet@1.1.7: This package is no longer supported.
npm warn deprecated rimraf@2.7.1: Rimraf versions prior to v4 are no longer supported
npm warn deprecated osenv@0.1.5: This package is no longer supported.
npm warn deprecated fstream@1.0.12: This package is no longer supported.
npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory. Do not use it. Check out lru-cache if you want a good and tested way to coalesce async requests by a key value, which is much more comprehensive and powerful.
npm warn deprecated npmlog@4.1.2: This package is no longer supported.
npm warn deprecated glob@7.2.3: Old versions of glob are not supported, and contain widely publicized security vulnerabilities, which have been fixed in the current version. Please update. Support for old versions may be purchased (at exorbitant rates) by contacting i@izs.me
npm warn deprecated glob@7.1.7: Old versions of glob are not supported, and contain widely publicized security vulnerabilities, which have been fixed in the current version. Please update. Support for old versions may be purchased (at exorbitant rates) by contacting i@izs.me
npm warn deprecated tar@2.2.2: Old versions of tar are not supported, and contain widely publicized security vulnerabilities, which have been fixed in the current version. Please update. Support for old versions may be purchased (at exorbitant rates) by contacting i@izs.me
npm warn deprecated node-sass@4.14.1: Node Sass is no longer supported. Please use \`sass\` or \`sass-embedded\` instead.
npm warn deprecated left-pad@1.3.0: use String.prototype.padStart()
npm warn deprecated querystring@0.2.0: The querystring API is considered Legacy. new code should use the URLSearchParams API instead.
npm warn deprecated sane@4.1.0: some dependency vulnerabilities fixed, support for node < 10 dropped, and newer ECMAScript syntax/features added
npm warn EBADENGINE Unsupported engine {
npm warn EBADENGINE   package: 'fixture@1.0.0',
npm warn EBADENGINE   required: { node: '>=18' },
npm warn EBADENGINE   current: { node: 'v16.0.0', npm: '8.0.0' }
npm warn EBADENGINE }
⠙ idealTree:fixture: sill idealTree buildDeps
⠸ idealTree:fixture: sill idealTree buildDeps

added 199 packages in 17s

11 packages are looking for funding
  run \`npm fund\` for details

14 vulnerabilities (4 moderate, 10 high)

To address issues that do not require attention, run:
  npm audit fix

To address all issues (including breaking changes), run:
  npm audit fix --force

Run \`npm audit\` for details.
npm notice
npm notice New major version of npm available! 10.9.4 -> 11.0.0
npm notice Changelog: https://github.com/npm/cli/releases/tag/v10.9.4
npm notice To update run: npm install -g npm@11.0.0
npm notice
`;

const NPM_E404 = `npm warn deprecated har-validator@5.1.5: this library is no longer supported
npm warn deprecated uuid@3.4.0: uuid@10 and below is no longer supported.  For ESM codebases, update to uuid@latest.  For CommonJS codebases, use uuid@11 (but be aware this version will likely be deprecated in 2028).
npm warn deprecated request@2.88.2: request has been deprecated, see https://github.com/request/request/issues/3142
npm warn deprecated gauge@2.7.4: This package is no longer supported.
npm warn deprecated are-we-there-yet@1.1.7: This package is no longer supported.
npm warn deprecated rimraf@2.7.1: Rimraf versions prior to v4 are no longer supported
npm warn deprecated osenv@0.1.5: This package is no longer supported.
npm warn deprecated fstream@1.0.12: This package is no longer supported.
npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory. Do not use it. Check out lru-cache if you want a good and tested way to coalesce async requests by a key value, which is much more comprehensive and powerful.
npm warn deprecated npmlog@4.1.2: This package is no longer supported.
npm error code E404
npm error 404 Not Found - GET https://registry.npmjs.org/this-package-definitely-does-not-exist-xyz123 - Not found
npm error 404
npm error 404  'this-package-definitely-does-not-exist-xyz123@*' is not in this registry.
npm error 404
npm error 404 Note that you can also install from a
npm error 404 tarball, folder, http url, or git url.
npm error A complete log of this run can be found in: /home/user/.npm/_logs/2026-12-03T20_37_25_401Z-debug-0.log
`;

const NPM_ERESOLVE = `npm error code ERESOLVE
npm error ERESOLVE unable to resolve dependency tree
npm error
npm error While resolving: fixture-er@1.0.0
npm error Found: react@17.0.2
npm error node_modules/react
npm error   react@"17.0.2" from the root project
npm error
npm error Could not resolve dependency:
npm error peer react@"^18.2.0" from react-dom@18.2.0
npm error node_modules/react-dom
npm error   react-dom@"18.2.0" from the root project
npm error
npm error Fix the upstream dependency conflict, or retry
npm error this command with --force or --legacy-peer-deps
npm error to accept an incorrect (and potentially broken) dependency resolution.
npm error
npm error
npm error For a full report see:
npm error /home/user/.npm/_logs/2026-12-03T20_38_00_712Z-eresolve-report.txt
npm error A complete log of this run can be found in: /home/user/.npm/_logs/2026-12-03T20_38_00_712Z-debug-0.log
`;

const NPM_CI = `npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory. Do not use it. Check out lru-cache if you want a good and tested way to coalesce async requests by a key value, which is much more comprehensive and powerful.
npm warn deprecated glob@7.2.3: Old versions of glob are not supported, and contain widely publicized security vulnerabilities, which have been fixed in the current version. Please update. Support for old versions may be purchased (at exorbitant rates) by contacting i@izs.me
npm warn deprecated rimraf@2.7.1: Rimraf versions prior to v4 are no longer supported

added 212 packages, and audited 213 packages in 4s

found 0 vulnerabilities
`;

const PNPM_OK = `Progress: resolved 1, reused 0, downloaded 0, added 0
\u2009WARN\u2009 deprecated request@2.88.2: request has been deprecated, see https://github.com/request/request/issues/3142
\u2009WARN\u2009 deprecated left-pad@1.3.0: use String.prototype.padStart()

   ╭───────────────────────────────────────────────────────────────────╮
   │                                                                   │
   │                Update available! 9.15.9 → 12.26.0.                │
   │   Changelog: https://github.com/pnpm/pnpm/releases/tag/v12.26.0   │
   │                 Run "pnpm add -g pnpm" to update.                 │
   │                                                                   │
   ╰───────────────────────────────────────────────────────────────────╯

Progress: resolved 4, reused 0, downloaded 0, added 0
Progress: resolved 18, reused 0, downloaded 13, added 0
Progress: resolved 26, reused 0, downloaded 23, added 0
Progress: resolved 42, reused 0, downloaded 32, added 0
\u2009WARN\u2009 2 deprecated subdependencies found: har-validator@5.1.5, uuid@3.4.0
Packages: +50
++++++++++++++++++++++++++++++++++++++++++++++++++
Progress: resolved 50, reused 0, downloaded 48, added 47
Progress: resolved 50, reused 0, downloaded 50, added 50, done

dependencies:
+ is-odd 3.0.1
+ left-pad 1.3.0 deprecated
+ request 2.88.2 deprecated

Done in 6.9s using pnpm v9.15.9
`;

const PNPM_E404 = `Progress: resolved 0, reused 1, downloaded 0, added 0
\u2009WARN\u2009 deprecated left-pad@1.3.0: use String.prototype.padStart()
\u2009WARN\u2009 deprecated request@2.88.2: request has been deprecated, see https://github.com/request/request/issues/3142
\u2009ERR_PNPM_FETCH_404\u2009 GET https://registry.npmjs.org/this-package-definitely-does-not-exist-xyz123: Not Found - 404

This error happened while installing a direct dependency of /home/user/project

this-package-definitely-does-not-exist-xyz123 is not in the npm registry, or you have no permission to fetch it.

No authorization header was set for the request.
`;

const YARN_OK = `yarn install v1.22.22
[1/4] Resolving packages...
[2/4] Fetching packages...
[3/4] Linking dependencies...
warning " > request@2.88.2" has unmet peer dependency "tough-cookie@^2.5.0".
warning " > eslint-plugin-x@1.0.0" has incorrect peer dependency "eslint@^7.0.0".
[4/4] Building fresh packages...
success Saved lockfile.
success Saved 3 new dependencies.
info Direct dependencies
└─ is-odd@3.0.1
└─ left-pad@1.3.0
└─ request@2.88.2
info All dependencies
├─ ajv@6.12.6
├─ asn1@0.2.6
├─ assert-plus@1.0.0
├─ asynckit@0.4.0
├─ aws-sign2@0.7.0
├─ aws4@1.13.2
├─ bcrypt-pbkdf@1.0.2
├─ caseless@0.12.0
├─ combined-stream@1.0.8
├─ core-util-is@1.0.2
├─ dashdash@1.14.1
├─ delayed-stream@1.0.0
├─ ecc-jsbn@0.1.2
├─ extend@3.0.2
├─ extsprintf@1.4.0
└─ forever-agent@0.6.1
Done in 4.31s.
`;

const YARN_NETFAIL = `yarn install v1.22.22
warning package.json: No license field
info No lockfile found.
warning fixture-yarn@1.0.0: No license field
[1/4] Resolving packages...
info There appears to be trouble with your network connection. Retrying...
info There appears to be trouble with your network connection. Retrying...
info There appears to be trouble with your network connection. Retrying...
info There appears to be trouble with your network connection. Retrying...
error Error: https://registry.yarnpkg.com/left-pad: ESOCKETTIMEDOUT
    at ClientRequest.<anonymous> (/repo/node_modules/yarn/lib/cli.js:142037:19)
    at ClientRequest.emit (node:events:639:12)
    at TLSSocket.emitRequestTimeout (node:_http_client:1130:9)
    at process.processTimers (node:internal/timers:618:7)
info Visit https://yarnpkg.com/en/docs/cli/install for documentation about this command.
`;

const YARN_BERRY = `➤ YN0000: ┌ Resolution step
➤ YN0000: └ Completed in 0s 412ms
➤ YN0000: ┌ Fetch step
➤ YN0013: │ 42 packages were already cached
➤ YN0060: │ left-pad@npm:1.3.0 is deprecated: use String.prototype.padStart()
➤ YN0000: └ Completed in 0s 98ms
➤ YN0000: ┌ Link step
➤ YN0000: └ Completed in 0s 201ms
➤ YN0000: Done in 0s 711ms
`;

describe('installDigest', () => {
  it('collapses a noisy npm install to totals, named deprecations, and the audit line', () => {
    expect(NPM_OK.length).toBeGreaterThanOrEqual(3000);
    const digest = installDigest(NPM_OK, 'cmd-1-1');
    expect(digest).toBeDefined();
    const text = digest ?? '';
    expect(text.length).toBeLessThanOrEqual(NPM_OK.length * 0.15);
    expect(text).toContain('npm install: OK — added 199 packages in 17s');
    expect(text).toContain('deprecated: 17 packages (har-validator, uuid, request');
    expect(text).toContain('warn: EBADENGINE Unsupported engine');
    expect(text).toContain("required: { node: '>=18' }");
    expect(text).toContain('audit: 14 vulnerabilities (4 moderate, 10 high)');
    expect(text).toContain('read_log id="cmd-1-1"');
    expect(text).not.toContain('looking for funding');
    expect(text).not.toContain('idealTree');
    expect(text).not.toContain('New major version of npm');
    expect(text).not.toContain('npm audit fix --force');
  });

  it('keeps the E404 code and package name, drops the advice boilerplate', () => {
    const digest = installDigest(NPM_E404, 'cmd-1-2');
    expect(digest).toBeDefined();
    const text = digest ?? '';
    expect(text.length).toBeLessThanOrEqual(NPM_E404.length * 0.25);
    expect(text).toContain('npm install: FAILED (E404)');
    expect(text).toContain('this-package-definitely-does-not-exist-xyz123');
    expect(text).toContain('is not in this registry');
    expect(text).not.toContain('tarball, folder, http url');
    expect(text).not.toContain('A complete log of this run');
  });

  it('keeps the ERESOLVE conflict summary and elides the tree with a count', () => {
    const digest = installDigest(NPM_ERESOLVE, 'cmd-1-3');
    expect(digest).toBeDefined();
    const text = digest ?? '';
    expect(text).toContain('npm install: FAILED (ERESOLVE)');
    expect(text).toContain('Could not resolve dependency:');
    expect(text).toContain('peer react@"^18.2.0" from react-dom@18.2.0');
    expect(text).toContain('Found: react@17.0.2');
    expect(text).toMatch(/… \d+ tree lines in log/);
    expect(text).not.toContain('node_modules/react-dom');
    expect(text).not.toContain('eresolve-report.txt');
  });

  it('collapses deprecation spam to one summary line with count and names', () => {
    const spam = [
      ...Array.from(
        { length: 20 },
        (_, i) => `npm warn deprecated pkg-${i + 1}@1.0.${i}: this package is no longer supported`,
      ),
      '',
      'added 20 packages in 2s',
      '',
    ].join('\n');
    const text = installDigest(spam, 'cmd-1-4') ?? '';
    const deprecatedLines = text.split('\n').filter((l) => l.startsWith('deprecated:'));
    expect(deprecatedLines).toHaveLength(1);
    expect(deprecatedLines[0]).toContain('deprecated: 20 packages (pkg-1, pkg-2, pkg-3');
    expect(text).not.toContain('pkg-20@1.0.19: this package');
  });

  it('parses ci-style added+audited totals exactly', () => {
    const text = installDigest(NPM_CI, 'cmd-1-5') ?? '';
    expect(text).toContain('added 212 packages, audited 213 packages in 4s');
    expect(text).toContain('audit: 0 vulnerabilities');
    expect(text).not.toContain('npm audit fix');
  });

  it('digests pnpm progress spam to totals, deprecations, and direct deps', () => {
    const text = installDigest(PNPM_OK, 'cmd-1-6') ?? '';
    expect(text.length).toBeLessThanOrEqual(PNPM_OK.length * 0.3);
    expect(text).toContain('pnpm install: OK — added 50 packages in 6.9s');
    expect(text).toContain('deprecated: 4 packages');
    expect(text).toContain('direct: is-odd@3.0.1, left-pad@1.3.0, request@2.88.2');
    expect(text).not.toContain('Progress:');
    expect(text).not.toContain('Update available');
  });

  it('keeps the pnpm fetch error and its explanation', () => {
    const text = installDigest(PNPM_E404, 'cmd-1-7') ?? '';
    expect(text).toContain('pnpm install: FAILED (ERR_PNPM_FETCH_404)');
    expect(text).toContain('is not in the npm registry');
    expect(text).not.toContain('Progress:');
  });

  it('digests yarn classic steps, peer warnings, and direct deps', () => {
    const text = installDigest(YARN_OK, 'cmd-1-8') ?? '';
    expect(text).toContain('yarn install: OK — saved 3 packages in 4.31s');
    expect(text).toContain('has unmet peer dependency "tough-cookie@^2.5.0"');
    expect(text).toContain('direct: is-odd@3.0.1, left-pad@1.3.0, request@2.88.2');
    expect(text).not.toContain('[1/4]');
    expect(text).not.toContain('aws-sign2');
  });

  it('keeps the yarn network error, counts retries, drops stack frames', () => {
    const text = installDigest(YARN_NETFAIL, 'cmd-1-9') ?? '';
    expect(text).toContain('yarn install: FAILED');
    expect(text).toContain('ESOCKETTIMEDOUT');
    expect(text).toContain('network trouble: retried 4x');
    expect(text).not.toContain('at ClientRequest');
    expect(text).not.toContain('Visit https://yarnpkg.com');
  });

  it('digests yarn berry step noise to status and problem lines', () => {
    const text = installDigest(YARN_BERRY, 'cmd-1-10') ?? '';
    expect(text).toContain('yarn install: OK');
    expect(text).toContain('42 packages were already cached');
    expect(text).not.toContain('┌');
  });

  it('declines non-PM output, single-marker output, and tiny output', () => {
    const filler = 'the quick brown fox jumps over the lazy dog\n'.repeat(20);
    expect(installDigest(filler, 'x')).toBeUndefined();
    expect(installDigest(`added 5 packages\n${filler}`, 'x')).toBeUndefined();
    expect(
      installDigest('npm warn deprecated x@1.0.0: gone\nadded 1 package in 1s\n', 'x'),
    ).toBeUndefined();
    expect(
      installDigest(`npm is a package manager for JavaScript\n${filler}`, 'x'),
    ).toBeUndefined();
  });

  it('declines compound install+test output so test results survive generic shaping', () => {
    const compound = `${NPM_OK}\n Test Files  1 failed (1)\n      Tests  2 passed | 1 failed (3)\n`;
    expect(installDigest(compound, 'x')).toBeUndefined();
  });

  it('is wired into bash: install output digests, failures stay failures', async () => {
    const root = await tempDir();
    const base = await toolContext(root);
    const okCtx = {
      ...base,
      exec: () =>
        Promise.resolve({
          exitCode: 0,
          timedOut: false,
          aborted: false,
          output: NPM_OK,
          durationMs: 17_000,
        }),
    } as typeof base;
    const okRun = await bashTool.run({ command: 'npm install' }, okCtx);
    expect(okRun.isError).toBeUndefined();
    expect(okRun.content).toContain('npm install: OK — added 199 packages in 17s');
    expect(okRun.content).toContain('audit: 14 vulnerabilities (4 moderate, 10 high)');
    expect(okRun.content).not.toContain('looking for funding');

    const failCtx = {
      ...base,
      exec: () =>
        Promise.resolve({
          exitCode: 1,
          timedOut: false,
          aborted: false,
          output: NPM_E404,
          durationMs: 900,
        }),
    } as typeof base;
    const failRun = await bashTool.run({ command: 'npm install nope-xyz123' }, failCtx);
    expect(failRun.isError).toBe(true);
    expect(failRun.content).toContain('npm install: FAILED (E404)');
    expect(failRun.content).toContain('this-package-definitely-does-not-exist-xyz123');
  });
});
