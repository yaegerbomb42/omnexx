import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bashTool } from '../../../src/tools/bash.js';
import {
  isLeaseableCommand,
  isStrictFileRead,
  leasePointer,
  mutatesSessionEnv,
  treeHash,
} from '../../../src/tools/bash-lease.js';
import { git } from '../../../src/git/git.js';
import type { Executor } from '../../../src/core/exec.js';
import { tempDir, tempRepo } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

describe('bash lease: allowlist', () => {
  it.each([
    'git status',
    'git status --porcelain',
    'git diff --stat',
    'git diff --exit-code',
    'git log --oneline -5',
    'git show HEAD',
    'git branch -a',
    'git rev-parse HEAD',
    'git ls-files',
    'ls -la src',
    'cat src/a.ts',
    'head -20 src/a.ts',
    'tail -5 log.txt',
    'wc -l src/*.ts',
    'git log --oneline | head -5',
    'git status && git diff --stat',
    'cat f.txt | wc -l',
    "grep -n 'a|b' src/a.ts",
    'find src -name "*.ts"',
    'rg -n needle src',
    'node --version',
    'pwd',
    'diff a.txt b.txt',
    'jq .name package.json',
  ])('leases: %s', (cmd) => {
    expect(isLeaseableCommand(cmd)).toBe(true);
  });

  it.each([
    'git commit -m x',
    'git add .',
    'git branch -D old',
    'git branch -m new',
    'git -c core.pager=less log',
    'git log --paginate',
    'git diff --output=patch.txt',
    'git config user.name',
    'git stash list',
    'touch x',
    'rm -rf build',
    'echo hi > f.txt',
    'cat f.txt >> g.txt',
    'npm test',
    'npx vitest run',
    'npm run build',
    'cd src && git status',
    'export FOO=1',
    'FOO=1 git status',
    'echo $(date)',
    'echo `whoami`',
    'echo $HOME',
    'date',
    'ps aux',
    'env',
    'tail -f app.log',
    'find . -name "*.tmp" -delete',
    'find . -exec cat {} \\;',
    'sort -o out.txt in.txt',
    'sed -i s/a/b/ f.txt',
    'awk "{print}" f.txt',
    'xargs cat',
    'git status | tee out.txt',
    'ls &',
    'sleep 1',
    'python3 script.py',
    '/bin/ls',
    'git status; rm x',
    'ls $(pwd)',
    'time git status',
    'sudo ls',
  ])('never leases: %s', (cmd) => {
    expect(isLeaseableCommand(cmd)).toBe(false);
  });

  it('strict file reads are the non-git subset', () => {
    expect(isStrictFileRead('cat f.txt')).toBe(true);
    expect(isStrictFileRead('ls src')).toBe(true);
    expect(isStrictFileRead('git status')).toBe(false);
    expect(isStrictFileRead('cat f.txt | wc -l')).toBe(false);
    expect(isStrictFileRead('tail -f f.txt')).toBe(false);
  });

  it('session mutations bump the epoch', () => {
    expect(mutatesSessionEnv('export FOO=1')).toBe(true);
    expect(mutatesSessionEnv('cd src')).toBe(true);
    expect(mutatesSessionEnv('FOO=1 npm test')).toBe(true);
    expect(mutatesSessionEnv('git status')).toBe(false);
    expect(mutatesSessionEnv('ls src')).toBe(false);
  });

  it('pointer stays within 120 chars', () => {
    const p = leasePointer(
      {
        mode: 'tree',
        outputHash: 'x',
        outputChars: 512,
        exitCode: 0,
        turn: 3,
        cycle: 1,
        logId: 'cmd-1-1',
        mutSeq: 0,
        editedFp: 'y',
      },
      'git status',
    );
    expect(p.length).toBeLessThanOrEqual(120);
    expect(p).toContain('unchanged since turn 3');
    expect(p).toContain('512 chars');
  });
});

/** A fake executor that counts calls and echoes a file's bytes as `git status`-style output. */
function countingExec(root: string, file: string) {
  let calls = 0;
  let sessionCwd = root; // models runShell's persistent-session cwd
  const exec: Executor = async (command) => {
    calls++;
    const { readFile } = await import('node:fs/promises');
    let output = '';
    let exitCode = 0;
    if (command.startsWith('git diff --exit-code')) {
      output = await readFile(join(root, file), 'utf8').catch(() => '');
      exitCode = output.includes('CHANGED') ? 1 : 0;
    } else if (command.startsWith('cd ')) {
      sessionCwd = join(root, command.slice(3).trim());
      output = '';
    } else {
      const body = await readFile(join(root, file), 'utf8').catch(() => '');
      output = `status for ${command}:\n${body}`;
    }
    return { output, exitCode, timedOut: false, durationMs: 1, cwd: sessionCwd };
  };
  return { exec, calls: () => calls };
}

async function committedRepo(): Promise<string> {
  const root = await tempRepo();
  await writeFile(join(root, 'a.txt'), 'x'.repeat(500));
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'init']);
  return root;
}

describe('bash lease: git tree mode', () => {
  it('second identical call returns a pointer without executing', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 3 });
    const first = await bashTool.run({ command: 'git status' }, ctx);
    expect(first.content.length).toBeGreaterThanOrEqual(300);
    const second = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(1); // executor invoked once
    expect(second.content).toContain('unchanged since turn 3');
    expect(second.content).toContain('leased');
    // Round 14's stagnation hint rides on the 2nd repeat (one-time, ≤201 chars with
    // its separator); the pointer itself keeps the ≤160 bound.
    expect(second.content).toContain('[stagnation]');
    const pointer = second.content.split('\n[stagnation]')[0] ?? '';
    expect(pointer.length).toBeLessThanOrEqual(160);
    expect(pointer.length / first.content.length).toBeLessThan(0.25);
  });

  it('3 repeats of a ~500-char output save ≥75% of repeat chars', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    const outs: string[] = [];
    for (let i = 0; i < 3; i++)
      outs.push((await bashTool.run({ command: 'git status' }, ctx)).content);
    expect(calls()).toBe(1);
    // The one-time stagnation hint (Round 14) rides on repeat 2 only; strip it to
    // measure the lease's own repeat savings, and bound the raw total separately.
    const pointers = outs.map((s) => s.split('\n[stagnation]')[0] ?? '');
    expect(outs[1]).toContain('[stagnation]');
    expect(outs[2]).not.toContain('[stagnation]');
    const total = pointers.reduce((n, s) => n + s.length, 0);
    const unleased = 3 * (outs[0]?.length ?? 0);
    expect(total).toBeLessThanOrEqual((outs[0]?.length ?? 0) + 2 * 160);
    expect(1 - total / unleased).toBeGreaterThanOrEqual(0.5);
    const repeatSaved = 1 - (total - (outs[0]?.length ?? 0)) / (2 * (outs[0]?.length ?? 1));
    expect(repeatSaved).toBeGreaterThanOrEqual(0.75);
    const rawTotal = outs.reduce((n, s) => n + s.length, 0);
    expect(rawTotal).toBeLessThanOrEqual(total + 201);
  });

  it('a tree change re-executes and returns fresh bytes', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    await writeFile(join(root, 'a.txt'), 'CHANGED content, different bytes');
    const after = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(2);
    expect(after.content).toContain('CHANGED content');
    expect(after.content).not.toContain('leased');
  });

  it('fresh:true bypasses the lease', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    const fresh = await bashTool.run({ command: 'git status', fresh: true }, ctx);
    expect(calls()).toBe(2);
    expect(fresh.content).not.toContain('leased');
    expect(fresh.content.length).toBeGreaterThanOrEqual(300);
  });

  it('non-allowlisted commands execute every time', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'touch x' }, ctx);
    await bashTool.run({ command: 'touch x' }, ctx);
    await bashTool.run({ command: 'npm test' }, ctx);
    await bashTool.run({ command: 'npm test' }, ctx);
    expect(calls()).toBe(4);
  });

  it('non-zero exit leases preserve the failure signal', async () => {
    const root = await committedRepo();
    await writeFile(join(root, 'a.txt'), `CHANGED ${'z'.repeat(400)}`);
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 2 });
    const first = await bashTool.run({ command: 'git diff --exit-code' }, ctx);
    expect(first.isError).toBe(true);
    const second = await bashTool.run({ command: 'git diff --exit-code' }, ctx);
    expect(calls()).toBe(1);
    expect(second.isError).toBe(true);
    expect(second.content).toContain('exit 1');
    expect(second.content).toContain('leased');
  });

  it('an env mutation in the session invalidates earlier leases', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    await bashTool.run({ command: 'export FOO=1' }, ctx);
    const after = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(3);
    expect(after.content).not.toContain('leased');
  });

  it('leases key on session cwd: cd moves the key, repeats lease there', async () => {
    const root = await committedRepo();
    await mkdir(join(root, 'sub'));
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'cd sub' }, ctx);
    const first = await bashTool.run({ command: 'git status' }, ctx);
    expect(first.content).not.toContain('leased');
    const second = await bashTool.run({ command: 'git status' }, ctx);
    expect(second.content).toContain('leased');
    expect(calls()).toBe(2); // cd + first status; second status leased
  });

  it('a non-leaseable execution between repeats voids the lease (ignored-file writes)', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    await bashTool.run({ command: 'npm install' }, ctx); // may rewrite ignored files
    const after = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(3);
    expect(after.content).not.toContain('leased');
    // …and the lease re-arms after that execution.
    const again = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(3);
    expect(again.content).toContain('leased');
  });

  it('an edit-tool write (ctx.edited) voids the lease even if bytes revert', async () => {
    const root = await committedRepo();
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    ctx.edited.add('a.txt'); // an edit happened; tree bytes happen to match again
    const after = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(2);
    expect(after.content).not.toContain('leased');
  });

  it('small outputs never lease (pointer would cost more than the bytes)', async () => {
    const root = await tempRepo();
    await writeFile(join(root, 'a.txt'), 'tiny');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-qm', 'init']);
    const { exec, calls } = countingExec(root, 'a.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    const second = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(2);
    expect(second.content).not.toContain('leased');
  });

  it('treeHash changes with content, not with a clean re-read', async () => {
    const root = await committedRepo();
    const h1 = await treeHash(root);
    expect(h1).toBeDefined();
    expect(await treeHash(root)).toBe(h1);
    await writeFile(join(root, 'a.txt'), 'different');
    expect(await treeHash(root)).not.toBe(h1);
    expect(await treeHash(await tempDir())).toBeUndefined();
  });
});

describe('bash lease: non-git output mode', () => {
  it('executes but returns a pointer when output is identical', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'f.txt'), 'y'.repeat(400));
    const { exec, calls } = countingExec(root, 'f.txt');
    const ctx = await toolContext(root, { exec, turn: 4 });
    const first = await bashTool.run({ command: 'cat f.txt' }, ctx);
    expect(first.content.length).toBeGreaterThanOrEqual(300);
    const second = await bashTool.run({ command: 'cat f.txt' }, ctx);
    expect(calls()).toBe(2); // executed again — bytes compared, execution not skipped
    expect(second.content).toContain('leased');
    expect(second.content).toContain('[stagnation]');
    expect((second.content.split('\n[stagnation]')[0] ?? '').length).toBeLessThanOrEqual(160);
    await writeFile(join(root, 'f.txt'), 'new bytes here');
    const third = await bashTool.run({ command: 'cat f.txt' }, ctx);
    expect(third.content).toContain('new bytes here');
    expect(third.content).not.toContain('leased');
  });

  it('non-strict commands never pointer-return outside git', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'f.txt'), 'y'.repeat(400));
    const { exec, calls } = countingExec(root, 'f.txt');
    const ctx = await toolContext(root, { exec, turn: 1 });
    await bashTool.run({ command: 'git status' }, ctx);
    const second = await bashTool.run({ command: 'git status' }, ctx);
    expect(calls()).toBe(2);
    expect(second.content).not.toContain('leased');
  });
});
