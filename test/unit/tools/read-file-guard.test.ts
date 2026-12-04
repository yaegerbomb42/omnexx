/**
 * Read-tool file guard (`src/tools/read.ts`): only regular files are read.
 * Opening a FIFO blocks until a writer appears — for the unattended daemon
 * that wedges the turn forever — so `read` stats first and refuses
 * non-regular files, and passes the turn signal into the read itself.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTool } from '../../../src/tools/read.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

describe('read file guard', () => {
  it('refuses a FIFO instead of blocking on it', async () => {
    const root = await tempDir();
    execFileSync('mkfifo', [join(root, 'pipe')]);
    const ctx = await toolContext(root);
    // Without the stat/isFile guard this read would hang until the test
    // timeout; with it, the refusal is immediate.
    const out = await readTool.run({ path: 'pipe' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/not a regular file/);
  });

  it('refuses a directory path', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    const ctx = await toolContext(root);
    const out = await readTool.run({ path: 'src' }, ctx);
    expect(out.isError).toBe(true);
    // Main's read contract keeps the readFile EISDIR error for directories
    // (see read-outline.test.ts); the guard's "not a regular file" refusal
    // covers special files (FIFO above), which are the blocking risk.
    expect(out.content).toMatch(/EISDIR/);
  });

  it('still reads a regular file', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'a.txt'), 'hello\n');
    const ctx = await toolContext(root);
    const out = await readTool.run({ path: 'a.txt' }, ctx);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain('hello');
  });

  it('an aborted signal stops the read', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'a.txt'), 'hello\n');
    const ctl = new AbortController();
    ctl.abort();
    const ctx = await toolContext(root, { signal: ctl.signal });
    const out = await readTool.run({ path: 'a.txt' }, ctx);
    expect(out.isError).toBe(true);
  });
});
