import { describe, expect, it } from 'vitest';
import { denySpecialFileCreation } from '../../../src/guard/special-files.js';
import { bashTool } from '../../../src/tools/bash.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

describe('denySpecialFileCreation', () => {
  it.each([
    'mkfifo pipe',
    'mkfifo -m 600 pipe',
    'mknod pipe p',
    'mknod /dev/x c 1 3',
    '/usr/bin/mkfifo pipe',
    'echo hi && mkfifo pipe',
    'echo hi; mknod pipe p',
    'mkfifo pipe | cat',
    'FOO=1 mkfifo pipe',
    'env FOO=1 mkfifo pipe',
    'env -u FOO mkfifo pipe',
    'nice -n 5 mkfifo pipe',
    'timeout 5 mkfifo pipe',
    'timeout -s KILL 5 mkfifo pipe',
    'nohup mkfifo pipe',
    'command mkfifo pipe',
    '(mkfifo pipe)',
    'echo "$(mkfifo pipe)"',
    "'mkfifo' pipe",
    'cat <(mkfifo pipe)',
  ])('denies: %s', (command) => {
    const verdict = denySpecialFileCreation(command);
    expect(verdict?.rule).toBe('special-file');
    expect(verdict?.reason).toMatch(/special files/);
  });

  it.each([
    'echo mkfifo',
    'echo "mkfifo pipe"',
    "echo 'a; mkfifo pipe'",
    'grep mkfifo src/tools/bash.ts',
    'grep -r "mknod" docs/',
    'ls -l pipe',
    'cat pipe',
    'echo hi && ls',
    'FOO=mkfifo printenv FOO',
    'test -p pipe && echo fifo',
    'mkfifo2 pipe',
  ])('allows: %s', (command) => {
    expect(denySpecialFileCreation(command)).toBeUndefined();
  });

  it('bash tool refuses mkfifo through the policy flow', async () => {
    const root = await tempDir();
    const ctx = await toolContext(root);
    const out = await bashTool.run({ command: 'mkfifo pipe' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/refused by policy \(special-file\)/);
  });

  it('bash tool still runs ordinary commands mentioning mkfifo', async () => {
    const root = await tempDir();
    const ctx = await toolContext(root);
    const out = await bashTool.run({ command: 'echo mkfifo' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('mkfifo');
  });
});
