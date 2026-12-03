import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bashReplayState,
  classifyReadOnly,
  filesFingerprint,
  treeFingerprint,
} from '../../../src/guard/bash-replay.js';
import { git } from '../../../src/git/git.js';
import { bashTool } from '../../../src/tools/bash.js';
import { tempRepo } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';
import type { ToolContext } from '../../../src/tools/types.js';

/** A committed repo with one tracked file and an npm-installable shape. */
async function fixture(): Promise<{ root: string; ctx: ToolContext }> {
  const root = await tempRepo();
  await writeFile(join(root, 'a.txt'), 'alpha\n');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { foo: '1.0.0' } }),
  );
  await mkdir(join(root, 'node_modules', 'foo'), { recursive: true });
  await writeFile(
    join(root, 'node_modules', 'foo', 'package.json'),
    JSON.stringify({ name: 'foo', version: '1.0.0' }),
  );
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'init']);
  await git(root, ['status']); // settle the index stat cache before measuring
  return { root, ctx: await toolContext(root) };
}

const bodyOf = (content: string): string => content.split('\n').slice(1).join('\n');
const executions = (ctx: ToolContext): number => bashReplayState(ctx).executions;

describe('classifyReadOnly', () => {
  it('accepts read-only shapes with the right fingerprint mode', () => {
    const tree = (cmd: string) => expect(classifyReadOnly(cmd)?.tree, cmd).toBe(true);
    const files = (cmd: string, paths: string[]) =>
      expect(classifyReadOnly(cmd)?.paths, cmd).toEqual(paths);
    const none = (cmd: string) => {
      const cls = classifyReadOnly(cmd);
      expect(cls, cmd).toBeDefined();
      expect(cls?.tree, cmd).toBe(false);
      expect(cls?.paths, cmd).toEqual([]);
    };
    tree('git status');
    tree('git status --porcelain');
    tree('git diff --stat');
    tree('git log --oneline -20');
    tree('git show HEAD');
    tree('git branch -a');
    tree('git branch --show-current');
    tree('git tag -l');
    tree("git tag -l 'v*'");
    tree('git rev-parse HEAD');
    tree('git ls-files');
    tree('git stash list');
    tree('git remote -v');
    tree('git config --get user.name');
    tree('git config --list');
    tree('git worktree list');
    tree('git --no-pager log -5');
    tree('git status --porcelain | wc -l');
    tree('git diff | grep -n foo');
    tree('find . -name "*.ts"');
    tree('ls *.txt'); // glob widens to the tree
    tree('cat src/*.ts');
    files('cat package.json', ['package.json']);
    files('cat a.txt b.txt', ['a.txt', 'b.txt']);
    files('head -20 a.txt', ['a.txt']);
    files('tail -n 5 a.txt', ['a.txt']);
    files('wc -l a.txt', ['a.txt']);
    files('ls -la', ['.']);
    files('ls src', ['src']);
    files('grep -n foo a.txt', ['a.txt']);
    tree('grep -rn foo a.txt'); // -r widens to the tree (dirs may be among the paths)
    files('grep foo a.txt | head -3', ['a.txt']);
    files('sha256sum a.txt', ['a.txt']);
    files('cat a.txt | grep alpha', ['a.txt']);
    expect(classifyReadOnly('npm ls --depth=0')?.npm).toBe(true);
    expect(classifyReadOnly('npm ls | grep foo')?.npm).toBe(true);
    none('pwd');
    none('node --version');
    none('git --version');
    none('which node');
    none('echo hello');
    none('echo hi; pwd');
    expect(classifyReadOnly('GIT_PAGER=cat git log -3')?.tree).toBe(true);
    expect(classifyReadOnly('git log --format="%h %s"')?.tree).toBe(true);
  });

  it('rejects mutating, session-changing, and unrecognized shapes', () => {
    const no = (cmd: string) => expect(classifyReadOnly(cmd), cmd).toBeUndefined();
    no('rm a.txt');
    no('git commit -m x');
    no('git add .');
    no('git push');
    no('git checkout main');
    no('git branch -D feature');
    no('git branch feature');
    no('git tag v1.0');
    no('git tag -d v1.0');
    no('git config user.name x');
    no('git config --edit');
    no('git stash push');
    no('git remote add origin https://example.com/x.git');
    no('git remote show origin');
    no('git worktree add ../wt');
    no('git symbolic-ref HEAD refs/heads/x');
    no('git log --output=log.txt');
    no('git diff --ext-diff');
    no('git diff --no-index a.txt b.txt');
    no('git -C sub status');
    no('git -c core.pager=cat log');
    no('git status --ignored');
    no('git ls-files -oi --exclude-standard');
    no('npm install');
    no('npm version patch');
    no('npm ls -g');
    no('echo x > a.txt');
    no('cat a.txt >> b.txt');
    no('cat < a.txt');
    no('cat a.txt | tee b.txt');
    no('git status; rm a.txt');
    no('git status && git add .');
    no('$(git status)');
    no('`git status`');
    no('echo $(pwd)');
    no('echo $HOME');
    no('echo "$HOME"');
    no('cd src && git status');
    no('export FOO=bar');
    no('FOO=bar');
    no('source env.sh');
    no('sort -o out.txt a.txt');
    no('sort --compress-program=gzip a.txt');
    no('uniq a.txt b.txt');
    no('find . -delete');
    no('find . -exec rm {} ;');
    no('sed -i s/a/b/ a.txt');
    no('awk "{print}" a.txt');
    no('python3 script.py');
    no('node -e "console.log(1)"');
    no('curl https://example.com');
    no('date');
    no('ps aux');
    no('env');
    no('git status &');
    no('git status\nls');
    no('cat');
    no('tail -f a.txt');
    no('stat -f a.txt');
    no('du -sh node_modules');
    no('xargs rm < list.txt');
    no('./script.sh');
    no('time git status');
    no('sudo git status');
  });
});

describe('fingerprints', () => {
  it('tree fingerprint changes on edit, create, and delete', async () => {
    const { root } = await fixture();
    const before = await treeFingerprint(root);
    expect(before).toBeDefined();
    await writeFile(join(root, 'a.txt'), 'alpha changed\n');
    const edited = await treeFingerprint(root);
    expect(edited).not.toBe(before);
    await writeFile(join(root, 'new.txt'), 'new\n');
    const created = await treeFingerprint(root);
    expect(created).not.toBe(edited);
    await rm(join(root, 'new.txt'));
    const deleted = await treeFingerprint(root);
    expect(deleted).not.toBe(created);
    expect(await treeFingerprint(root)).toBe(deleted); // stable when unchanged
  }, 30_000);

  it('files fingerprint tracks dir listings (ls -l observes entry sizes)', async () => {
    const { root } = await fixture();
    const before = await filesFingerprint([root]);
    await writeFile(join(root, 'a.txt'), 'alpha with more bytes\n');
    expect(await filesFingerprint([root])).not.toBe(before);
    const missing = await filesFingerprint([join(root, 'nope.txt')]);
    await writeFile(join(root, 'nope.txt'), 'here\n');
    expect(await filesFingerprint([join(root, 'nope.txt')])).not.toBe(missing);
  }, 30_000);
});

describe('bash replay', () => {
  it('replays git status: 3 calls, 1 execution, marker on replays only', async () => {
    const { ctx } = await fixture();
    const first = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    const second = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    const third = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(1);
    expect(first.content).not.toContain('[cached:');
    expect(second.content).toContain('[cached: working tree unchanged]');
    expect(third.content).toContain('[cached: working tree unchanged]');
    expect(bodyOf(second.content).replace('[cached: working tree unchanged]\n', '')).toBe(
      bodyOf(first.content),
    );
    expect(second.content).toContain('log cmd-1-1'); // points at the live run's log
    expect(bashReplayState(ctx).cache.stats().hits).toBe(2);
  }, 30_000);

  it('misses after an external edit, create, and delete', async () => {
    const { root, ctx } = await fixture();
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(1);

    await writeFile(join(root, 'a.txt'), 'alpha edited\n'); // external edit
    const afterEdit = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(afterEdit.content).not.toContain('[cached:');
    expect(afterEdit.content).toContain('a.txt');
    expect(executions(ctx)).toBe(2);
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(2); // cached again

    await writeFile(join(root, 'b.txt'), 'bravo\n'); // create
    const afterCreate = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(afterCreate.content).toContain('b.txt');
    expect(executions(ctx)).toBe(3);

    await rm(join(root, 'b.txt')); // delete: tree returns to the post-edit state
    const afterDelete = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(afterDelete.content).not.toContain('b.txt');
    expect(afterDelete.content).toContain('a.txt');
    // Content-addressed: the tree is identical to the state stored at execution 2, so the
    // replay is exact — no new execution, and the body is the correct post-edit status.
    expect(afterDelete.content).toContain('[cached:');
    expect(executions(ctx)).toBe(3);
  }, 30_000);

  it('misses after git add and after an external commit', async () => {
    const { root, ctx } = await fixture();
    await writeFile(join(root, 'a.txt'), 'alpha v2\n');
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(1);

    await git(root, ['add', 'a.txt']); // external stage: index content changes
    const staged = await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(staged.content).not.toContain('[cached:');
    expect(staged.content).toMatch(/^M {2}a\.txt/m);
    expect(executions(ctx)).toBe(2);

    await bashTool.run({ command: 'git log --oneline -1' }, ctx);
    await bashTool.run({ command: 'git log --oneline -1' }, ctx);
    const before = executions(ctx);
    await git(root, ['commit', '-q', '-m', 'second']); // external commit moves refs
    const log = await bashTool.run({ command: 'git log --oneline -1' }, ctx);
    expect(log.content).not.toContain('[cached:');
    expect(log.content).toContain('second');
    expect(executions(ctx)).toBe(before + 1);
  }, 30_000);

  it('replays cat and ls in files mode; edits and creates miss', async () => {
    const { root, ctx } = await fixture();
    const c1 = await bashTool.run({ command: 'cat a.txt' }, ctx);
    const c2 = await bashTool.run({ command: 'cat a.txt' }, ctx);
    expect(c1.content).toContain('alpha');
    expect(c2.content).toContain('[cached: working tree unchanged]');
    expect(executions(ctx)).toBe(1);

    await writeFile(join(root, 'a.txt'), 'alpha v2\n');
    const c3 = await bashTool.run({ command: 'cat a.txt' }, ctx);
    expect(c3.content).toContain('alpha v2');
    expect(c3.content).not.toContain('[cached:');
    expect(executions(ctx)).toBe(2);

    await bashTool.run({ command: 'ls' }, ctx);
    await bashTool.run({ command: 'ls' }, ctx);
    expect(executions(ctx)).toBe(3);
    await writeFile(join(root, 'z.txt'), 'z\n');
    const ls = await bashTool.run({ command: 'ls' }, ctx);
    expect(ls.content).toContain('z.txt');
    expect(executions(ctx)).toBe(4);
  }, 30_000);

  it('tracks cwd: cd runs live, probes replay in the new cwd', async () => {
    const { root, ctx } = await fixture();
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'sub', 'f.txt'), 'subfile\n');
    await bashTool.run({ command: 'cat a.txt' }, ctx);
    await bashTool.run({ command: 'cd sub' }, ctx);
    const inSub = await bashTool.run({ command: 'cat f.txt' }, ctx);
    expect(inSub.content).toContain('subfile');
    const inSub2 = await bashTool.run({ command: 'cat f.txt' }, ctx);
    expect(inSub2.content).toContain('[cached:');
    expect(executions(ctx)).toBe(3); // cat, cd, cat — second cat replayed
    await bashTool.run({ command: 'cd ..' }, ctx);
    const back = await bashTool.run({ command: 'cat a.txt' }, ctx);
    expect(back.content).not.toContain('[cached:'); // epoch moved with the cds
    expect(executions(ctx)).toBe(5);
  }, 30_000);

  it('export bumps the epoch; version probes replay in session mode', async () => {
    const { ctx } = await fixture();
    const v1 = await bashTool.run({ command: 'node --version' }, ctx);
    const v2 = await bashTool.run({ command: 'node --version' }, ctx);
    expect(v2.content).toContain('[cached: session unchanged]');
    expect(bodyOf(v2.content)).toContain(bodyOf(v1.content).trim());
    expect(executions(ctx)).toBe(1);
    await bashTool.run({ command: 'export FOO=bar' }, ctx);
    const v3 = await bashTool.run({ command: 'node --version' }, ctx);
    expect(v3.content).not.toContain('[cached:');
    expect(executions(ctx)).toBe(3);
  }, 30_000);

  it('env change misses (env is part of the key)', async () => {
    const { ctx } = await fixture();
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(1);
    ctx.env.FOO = 'changed';
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(2);
  }, 30_000);

  it('never replays failures', async () => {
    const { ctx } = await fixture();
    const f1 = await bashTool.run({ command: 'cat nope.txt' }, ctx);
    const f2 = await bashTool.run({ command: 'cat nope.txt' }, ctx);
    expect(f1.isError).toBe(true);
    expect(f2.isError).toBe(true);
    expect(f2.content).not.toContain('[cached:');
    expect(executions(ctx)).toBe(2);
  }, 30_000);

  it('mutating chains run live every time', async () => {
    const { root, ctx } = await fixture();
    await bashTool.run({ command: 'git status --porcelain; echo x >> log.txt' }, ctx);
    await bashTool.run({ command: 'git status --porcelain; echo x >> log.txt' }, ctx);
    expect(executions(ctx)).toBe(2);
    expect(await readFile(join(root, 'log.txt'), 'utf8')).toBe('x\nx\n');
  }, 30_000);

  it('replays pipes and misses when the tree changes', async () => {
    const { root, ctx } = await fixture();
    const p1 = await bashTool.run({ command: 'git status --porcelain | wc -l' }, ctx);
    const p2 = await bashTool.run({ command: 'git status --porcelain | wc -l' }, ctx);
    expect(p2.content).toContain('[cached:');
    expect(bodyOf(p2.content)).toContain(bodyOf(p1.content).trim());
    expect(executions(ctx)).toBe(1);
    await writeFile(join(root, 'c.txt'), 'c\n');
    const p3 = await bashTool.run({ command: 'git status --porcelain | wc -l' }, ctx);
    expect(p3.content).not.toContain('[cached:');
    expect(executions(ctx)).toBe(2);
  }, 30_000);

  it('reset_session forces a live run', async () => {
    const { ctx } = await fixture();
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(1);
    await bashTool.run({ command: 'git status --porcelain', reset_session: true }, ctx);
    expect(executions(ctx)).toBe(2);
    await bashTool.run({ command: 'git status --porcelain' }, ctx);
    expect(executions(ctx)).toBe(2);
  }, 30_000);

  it('npm ls replays: settled calls hit, replay far cheaper than live', async () => {
    const { ctx } = await fixture();
    // Warm-up: npm may write node_modules/.package-lock.json on its first run, which
    // legitimately invalidates the first stored fingerprint (one extra live run).
    const t0 = performance.now();
    const live = await bashTool.run({ command: 'npm ls --depth=0' }, ctx);
    const liveMs = performance.now() - t0;
    expect(live.isError).toBeUndefined();
    expect(live.content).toContain('foo@1.0.0');
    await bashTool.run({ command: 'npm ls --depth=0' }, ctx);
    const t1 = performance.now();
    const replay = await bashTool.run({ command: 'npm ls --depth=0' }, ctx);
    const replayMs = performance.now() - t1;
    await bashTool.run({ command: 'npm ls --depth=0' }, ctx);
    expect(executions(ctx)).toBeLessThanOrEqual(2); // warm-up + at most one settle run
    expect(replay.content).toContain('[cached: working tree unchanged]');
    // The execution count is the hard invariant; latency is corroboration with slack.
    expect(replayMs).toBeLessThan(liveMs * 0.5);
  }, 60_000);

  it('cache is bounded: 70 distinct probes keep ≤64 entries, LRU evicts oldest', async () => {
    const { root, ctx } = await fixture();
    for (let i = 0; i < 70; i++) await writeFile(join(root, `f${i}.txt`), `file ${i}\n`);
    for (let i = 0; i < 70; i++) await bashTool.run({ command: `cat f${i}.txt` }, ctx);
    const stats = bashReplayState(ctx).cache.stats();
    expect(stats.entries).toBeLessThanOrEqual(64);
    expect(stats.evictions).toBeGreaterThan(0);
    expect(executions(ctx)).toBe(70);
    await bashTool.run({ command: 'cat f69.txt' }, ctx); // recent: still cached
    expect(executions(ctx)).toBe(70);
    await bashTool.run({ command: 'cat f0.txt' }, ctx); // evicted: live again
    expect(executions(ctx)).toBe(71);
  }, 60_000);

  it('does not engage when the executor never reports cwd', async () => {
    const { root } = await fixture();
    let calls = 0;
    const ctx = await toolContext(root, {
      exec: async () => {
        calls++;
        return { output: 'ok\n', exitCode: 0, timedOut: false, durationMs: 1 };
      },
    });
    await bashTool.run({ command: 'git status' }, ctx);
    await bashTool.run({ command: 'git status' }, ctx);
    expect(calls).toBe(2); // cwd unknown → always live
  }, 30_000);
});
