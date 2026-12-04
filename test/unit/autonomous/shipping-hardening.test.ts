/**
 * Shipping hardening tests: diff-derived change category, real
 * maxInboundImports, PR reuse on re-ship (ship idempotency at the
 * ShippingController level), Tier 1 shippedSha reporting, and
 * WorktreeManager.commit error classification (NoChangesError vs git
 * errors, exact verified file set, stale-lock retry).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../../src/git/git.js';
import {
  computeMaxInboundImports,
  deriveChangeCategory,
  ShippingController,
  type ShipTask,
} from '../../../src/autonomous/shipping.js';
import { NoChangesError, WorktreeManager } from '../../../src/autonomous/worktree-manager.js';
import { GitError } from '../../../src/errors.js';
import { tempDir, tempRepo } from '../../support/tmp.js';

async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', message]);
  return (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
}

describe('deriveChangeCategory', () => {
  const reader =
    (files: Record<string, string>) =>
    (f: string): string | undefined =>
      files[f];

  it('all-test diff is test-only even when the finding says bugfix', () => {
    const category = deriveChangeCategory(
      ['test/a.test.ts'],
      reader({ 'test/a.test.ts': 'it("x", () => {});\n' }),
      reader({ 'test/a.test.ts': 'it("x", () => {});\nit("y", () => {});\n' }),
      'bug-fix',
    );
    expect(category).toBe('test-only');
  });

  it('a src change is never test-only', () => {
    const category = deriveChangeCategory(
      ['src/a.ts', 'test/a.test.ts'],
      reader({ 'src/a.ts': 'export const a = 1;\n' }),
      reader({ 'src/a.ts': 'export const a = 2;\n' }),
      'test-only',
    );
    // The diff contradicts the test-only fallback: scored as a bug fix.
    expect(category).toBe('bug-fix');
    const withExport = deriveChangeCategory(
      ['src/a.ts', 'test/a.test.ts'],
      reader({ 'src/a.ts': 'export const a = 1;\n' }),
      reader({ 'src/a.ts': 'export const a = 1;\nexport const b = 2;\n' }),
      'test-only',
    );
    expect(withExport).toBe('public-api');
  });

  it('exported-symbol removal is public-api', () => {
    const category = deriveChangeCategory(
      ['src/a.ts'],
      reader({ 'src/a.ts': 'export const a = 1;\nexport const b = 2;\n' }),
      reader({ 'src/a.ts': 'export const a = 1;\n' }),
      'bug-fix',
    );
    expect(category).toBe('public-api');
  });

  it('manifests-only is dep-update; body-only src change keeps the fallback', () => {
    expect(
      deriveChangeCategory(
        ['package.json', 'package-lock.json'],
        reader({}),
        reader({}),
        'bug-fix',
      ),
    ).toBe('dep-update');
    expect(
      deriveChangeCategory(
        ['src/a.ts'],
        reader({ 'src/a.ts': 'export const a = 1;\n' }),
        reader({ 'src/a.ts': 'export const a = 2;\n' }),
        'bug-fix',
      ),
    ).toBe('bug-fix');
  });
});

describe('computeMaxInboundImports', () => {
  it('counts real importers including re-exports; leaves score 0', async () => {
    const repo = await tempRepo();
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(repo, 'test'), { recursive: true });
    await writeFile(join(repo, 'src', 'util.ts'), 'export const u = 1;\n', 'utf8');
    await writeFile(join(repo, 'src', 'leaf.ts'), 'export const l = 1;\n', 'utf8');
    await writeFile(
      join(repo, 'src', 'a.ts'),
      `import { u } from './util.js';\nexport const a = u;\n`,
      'utf8',
    );
    await writeFile(
      join(repo, 'src', 'b.ts'),
      `import { u } from './util.js';\nexport const b = u;\n`,
      'utf8',
    );
    await writeFile(join(repo, 'src', 'index.ts'), `export { u } from './util.js';\n`, 'utf8');
    await writeFile(
      join(repo, 'test', 'util.test.ts'),
      `import { u } from '../src/util.js';\nimport { expect, it } from 'vitest';\nit('u', () => expect(u).toBe(1));\n`,
      'utf8',
    );
    expect(computeMaxInboundImports(repo, ['src/util.ts'])).toBe(4);
    expect(computeMaxInboundImports(repo, ['src/leaf.ts'])).toBe(0);
    expect(computeMaxInboundImports(repo, [])).toBe(0);
  });
});

interface ShipRig {
  repo: string;
  bare: string;
  worktrees: WorktreeManager;
  ghCalls: string[][];
  shipper: ShippingController;
  baseSha: string;
}

async function makeShipRig(
  gh: (args: string[]) => Promise<{ ok: boolean; out: string }>,
): Promise<ShipRig> {
  const repo = await tempRepo();
  const bare = join(await tempDir('omnexx-bare-'), 'remote.git');
  await git(bare.replace(/\/remote\.git$/, ''), ['init', '--bare', '-q', bare]);
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  const baseSha = await commitAll(repo, 'baseline');
  await git(repo, ['branch', 'omnexx/auto-main']);
  await git(repo, ['remote', 'add', 'origin', bare]);
  await git(repo, ['push', '-q', 'origin', 'main', 'omnexx/auto-main']);
  const worktrees = new WorktreeManager({ repoRoot: repo });
  const ghCalls: string[][] = [];
  const shipper = new ShippingController({
    repoRoot: repo,
    targetBranch: 'omnexx/auto-main',
    remote: 'origin',
    ghAvailable: async () => true,
    runGh: async (args) => {
      ghCalls.push([...args]);
      return gh(args);
    },
  });
  return { repo, bare, worktrees, ghCalls, shipper, baseSha };
}

function shipTask(
  rig: ShipRig,
  taskId: string,
  worktreePath: string,
  extra: Partial<ShipTask> = {},
): ShipTask {
  return {
    taskId,
    worktreePath,
    baseSha: rig.baseSha,
    title: 'bump a',
    verificationReceipt: 'receipt',
    filesChanged: 1,
    netLoCChanged: 2,
    maxInboundImports: 0,
    category: 'bug-fix',
    revertProof: true,
    ...extra,
  };
}

describe('ShippingController idempotency', () => {
  it('Tier 1 reports shippedSha and fast-forwards the target', async () => {
    const rig = await makeShipRig(async () => ({ ok: true, out: '' }));
    const info = await rig.worktrees.create('ship-1', rig.baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const sha = await rig.worktrees.commit('ship-1', 'fix', ['src/a.ts']);
    const result = await rig.shipper.ship(shipTask(rig, 'ship-1', info.path));
    expect(result.outcome).toBe('merged');
    expect(result.shippedSha).toBe(sha);
    expect((await git(rig.bare, ['rev-parse', 'omnexx/auto-main'])).stdout.trim()).toBe(sha);
  });

  it('re-ship reuses the existing PR instead of creating a duplicate', async () => {
    const rig = await makeShipRig(async (args) => {
      if (args[0] === 'pr' && args[1] === 'list')
        return {
          ok: true,
          out: JSON.stringify([{ url: 'https://example.invalid/pr/7', state: 'OPEN' }]),
        };
      if (args[0] === 'pr' && args[1] === 'create')
        return { ok: true, out: 'https://example.invalid/pr/8\n' };
      return { ok: true, out: '' };
    });
    const info = await rig.worktrees.create('ship-2', rig.baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    await rig.worktrees.commit('ship-2', 'fix', ['src/a.ts']);
    const result = await rig.shipper.ship(shipTask(rig, 'ship-2', info.path, { forceTier: 2 }));
    expect(result.outcome).toBe('pr_created');
    expect(result.prUrl).toBe('https://example.invalid/pr/7');
    expect(rig.ghCalls.filter((c) => c[1] === 'create')).toHaveLength(0);
  });

  it('a second ship after the branch already landed is a no-op merge', async () => {
    const rig = await makeShipRig(async () => ({ ok: true, out: '' }));
    const info = await rig.worktrees.create('ship-3', rig.baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const sha = await rig.worktrees.commit('ship-3', 'fix', ['src/a.ts']);
    const first = await rig.shipper.ship(shipTask(rig, 'ship-3', info.path));
    expect(first.outcome).toBe('merged');
    // Crash-recovery re-ship: pushing the same sha is up-to-date, not an error.
    const second = await rig.shipper.ship(shipTask(rig, 'ship-3', info.path));
    expect(second.outcome).toBe('merged');
    expect(second.shippedSha).toBe(sha);
  });
});

describe('WorktreeManager.commit classification', () => {
  it('throws NoChangesError on a clean worktree (not a generic git error)', async () => {
    const rig = await makeShipRig(async () => ({ ok: true, out: '' }));
    await rig.worktrees.create('commit-1', rig.baseSha);
    await expect(rig.worktrees.commit('commit-1', 'nothing')).rejects.toBeInstanceOf(
      NoChangesError,
    );
  });

  it('commits exactly the verified file set; a mismatch is a GitError', async () => {
    const rig = await makeShipRig(async () => ({ ok: true, out: '' }));
    const info = await rig.worktrees.create('commit-2', rig.baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    await writeFile(join(info.path, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
    const sha = await rig.worktrees.commit('commit-2', 'only a', ['src/a.ts']);
    const committed = (await git(info.path, ['show', '--name-only', '--format=', sha])).stdout;
    expect(committed.trim()).toBe('src/a.ts');
    // b.ts remains uncommitted in the worktree.
    const status = (await git(info.path, ['status', '--porcelain'])).stdout;
    expect(status).toContain('src/b.ts');
    // Asking to commit a file that is not dirty mismatches the staged set.
    await expect(
      rig.worktrees.commit('commit-2', 'ghost', ['src/ghost.ts']),
    ).rejects.toBeInstanceOf(GitError);
  });

  it('clears a stale index.lock and retries instead of failing the commit', async () => {
    const rig = await makeShipRig(async () => ({ ok: true, out: '' }));
    const info = await rig.worktrees.create('commit-3', rig.baseSha);
    await writeFile(join(info.path, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const gitDir = (await git(info.path, ['rev-parse', '--git-dir'])).stdout.trim();
    // --git-dir is absolute for a linked worktree; resolve, don't join.
    const lockPath = resolve(info.path, gitDir, 'index.lock');
    await writeFile(lockPath, '', 'utf8');
    const sha = await rig.worktrees.commit('commit-3', 'fix', ['src/a.ts']);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(lockPath)).toBe(false);
  });
});
