import { readFile, stat } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { keyFile } from '../../../src/auth/keys.js';
import { PassThrough, Readable } from 'node:stream';
import type { CliIO } from '../../../src/cli/io.js';
import {
  createProgram,
  INTERNAL_COMMANDS,
  PUBLIC_COMMANDS,
  VERSION,
} from '../../../src/cli/program.js';
import { resolvePaths } from '../../../src/core/paths.js';
import { cli } from '../../support/cli.js';
import { secretCorpus } from '../../support/secrets.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

const ioFor = (env: NodeJS.ProcessEnv, cwd: string): CliIO => ({
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  stdin: Readable.from([]),
  env,
  cwd,
  isTTY: false,
});

describe('omnexx program', () => {
  it('--version and --help', async () => {
    const env = await isolatedEnv();
    const cwd = await tempDir();
    const v = await cli(['--version'], { cwd, env });
    expect(v.code).toBe(0);
    expect(v.stdout.trim()).toBe(VERSION);
    const h = await cli(['--help'], { cwd, env });
    expect(h.code).toBe(0);
    for (const cmd of ['run', 'daemon', 'providers']) expect(h.stdout).toContain(cmd);
  });

  it('unknown commands exit 1', async () => {
    const r = await cli(['frobnicate'], { cwd: await tempDir(), env: await isolatedEnv() });
    expect(r.code).toBe(1);
  });

  it('the surface is exactly omnexx, run, daemon and providers', async () => {
    const env = await isolatedEnv();
    const cwd = await tempDir();
    const h = await cli(['--help'], { cwd, env });
    expect(h.code).toBe(0);
    const commands = h.stdout.split('Commands:')[1]?.split('\n\n')[0] ?? '';
    const listed = commands
      .split('\n')
      .filter((l) => /^ {2}[a-z]/.test(l))
      .map((l) => l.trim().split(/[\s|[]/)[0]);
    expect(listed.filter((c) => c !== 'help').sort()).toEqual(['daemon', 'providers', 'run']);
    const program = createProgram({ ...ioFor(env, cwd) }, () => undefined);
    const visible = program.commands.filter(
      (c) => !(c as unknown as { _hidden?: boolean })._hidden,
    );
    expect(visible.map((c) => c.name()).sort()).toEqual([...PUBLIC_COMMANDS].sort());
    // Hidden plumbing is pinned: adding to it must be a deliberate change to INTERNAL_COMMANDS.
    const hidden = program.commands.filter((c) => (c as unknown as { _hidden?: boolean })._hidden);
    expect(hidden.map((c) => c.name()).sort()).toEqual([...INTERNAL_COMMANDS].sort());
    for (const gone of [
      'agent-cards',
      'skills-market',
      'connect',
      'migrate',
      'system1',
      'facts',
      'ps',
      'runs',
      'checkpoints',
      'report',
      'service',
      'kernel',
      'usage',
      'queue',
      'review',
      'chats',
    ]) {
      expect((await cli([gone], { cwd, env })).code, gone).toBe(1);
    }
    // --experimental and --no-system-one are gone.
    expect((await cli(['--experimental'], { cwd, env })).code).toBe(1);
    expect((await cli(['--no-system-one'], { cwd, env })).code).toBe(1);
  });

  it('daemon lists its six controls plus queue and review', async () => {
    const env = await isolatedEnv();
    const h = await cli(['daemon', '--help'], { cwd: await tempDir(), env });
    for (const sub of ['start', 'status', 'pause', 'resume', 'stop', 'logs', 'queue', 'review'])
      expect(h.stdout).toMatch(new RegExp(`^  ${sub}\\b`, 'm'));
  });

  it('run --help shows the trajectory toggles and hides presets', async () => {
    const env = await isolatedEnv();
    const cwd = await tempDir();
    const h = await cli(['run', '--help'], { cwd, env });
    expect(h.code).toBe(0);
    for (const opt of ['--mode <mode>', '--priority', '--context', '--verify', '--micro-model'])
      expect(h.stdout).toContain(opt);
    expect(h.stdout).toContain('--trajectory-autonomy');
    for (const opt of ['--domain', '--plan ', '--kind', '--sandbox', '--for ', '--trajectory-mode'])
      expect(h.stdout).not.toContain(opt);
    for (const opt of ['--goal-file', '--budget', '--detach']) expect(h.stdout).toContain(opt);
    const bad = await cli(['run', 'x', '--mode', 'turbo'], { cwd, env });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/auto, planner, micro/);
  });

  it('auth set stores a 0600 file without echoing; clear removes it', async () => {
    const env = await isolatedEnv();
    const cwd = await tempDir();
    const key = secretCorpus().anthropic;
    const set = await cli(['auth', 'set', 'anthropic'], { cwd, env, stdin: `${key}\n` });
    expect(set.code).toBe(0);
    expect(set.stdout + set.stderr).not.toContain(key);
    const file = keyFile(resolvePaths(env), 'anthropic');
    expect((await readFile(file, 'utf8')).trim()).toBe(key);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await cli(['auth', 'clear', 'anthropic'], { cwd, env })).stdout).toContain('removed');
    expect((await cli(['auth', 'clear', 'anthropic'], { cwd, env })).stdout).toContain(
      'No stored key',
    );
    // W4: any lowercase provider name is accepted (keys stored per-provider at 0600).
    expect((await cli(['auth', 'set', 'openai'], { cwd, env, stdin: 'k\n' })).code).toBe(0);
    expect((await cli(['auth', 'set', 'BAD NAME!'], { cwd, env, stdin: 'k\n' })).stderr).toMatch(
      /unknown provider/,
    );
    expect((await cli(['auth', 'set', 'anthropic'], { cwd, env, stdin: '' })).stderr).toMatch(
      /no key entered/,
    );
  });
});
