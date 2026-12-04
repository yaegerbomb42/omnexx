import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { CliIO } from '../../../src/cli/io.js';
import { createProgram } from '../../../src/cli/program.js';
import { LIVE_COMMANDS } from '../../../src/cli/surface.js';
import { MORE_SLASH, SLASH, Session } from '../../../src/tui/session.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

/**
 * Bare `omnexx` must have zero broken slash commands: every command the TUI offers (the menu,
 * /help's "also" line) is either handled by the TUI itself or handed to a CLI command that is
 * really registered. A command removed from the CLI (PR #1 dropped report, runs, facts,
 * agent-cards, connect, …) can no longer linger in the TUI and fail with "unknown command".
 */

async function registeredCommands(): Promise<Set<string>> {
  const env = await isolatedEnv();
  const io: CliIO = {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: Readable.from([]),
    env,
    cwd: await tempDir(),
    isTTY: false,
  };
  const program = createProgram(io, () => undefined);
  return new Set([...program.commands.map((c) => c.name()), 'help']);
}

const offered = [...SLASH.map((c) => c.name), ...MORE_SLASH.map((c) => c.split(' ')[0] ?? c)];

describe('TUI slash surface', () => {
  it('LIVE_COMMANDS is exactly what the program registers', async () => {
    expect([...LIVE_COMMANDS].sort()).toEqual([...(await registeredCommands())].sort());
  });

  it.each(offered)('/%s is handled by the TUI or a registered CLI command', async (name) => {
    const home = await tempDir();
    const io = {
      env: { OMNEXX_HOME: home, OMNEXX_CONFIG_HOME: join(home, 'cfg'), NO_COLOR: '1' },
      cwd: home,
      isTTY: false,
    } as unknown as CliIO;
    const handed: string[][] = [];
    const s = new Session(
      io,
      (argv) => {
        handed.push([...argv]);
        return Promise.resolve(0);
      },
      () => 10_000,
    );
    // `/run` and `/plan` with a goal hand off to `omnexx run`; bare, the rest open a view or act.
    await Promise.race([
      s.command(name),
      new Promise((r) => setTimeout(r, 2_000)), // a view that waits for input is still handled
    ]);
    const registered = await registeredCommands();
    for (const argv of handed) expect(registered).toContain(argv[0]);
    const errors = s.entries.filter((e) => e.kind === 'err').map((e) => e.text);
    expect(errors.join('\n')).not.toMatch(/unknown command/i);
  });

  it('a removed or mistyped command gets a clear answer and never reaches the CLI', async () => {
    const home = await tempDir();
    const io = { env: { OMNEXX_HOME: home }, cwd: home, isTTY: false } as unknown as CliIO;
    const handed: string[][] = [];
    const s = new Session(io, (argv) => {
      handed.push([...argv]);
      return Promise.resolve(0);
    });
    for (const gone of ['report', 'runs', 'facts', 'cards', 'checkpoints', 'ps', 'usage', 'kernel'])
      await s.command(gone);
    expect(handed).toEqual([]);
    const errors = s.entries.filter((e) => e.kind === 'err').map((e) => e.text);
    expect(errors).toHaveLength(8);
    for (const e of errors) expect(e).toMatch(/unknown command \/\w+; \/help lists them/);
  });

  it('/apps opens the connector gallery and live commands still pass through', async () => {
    const home = await tempDir();
    const io = { env: { OMNEXX_HOME: home }, cwd: home, isTTY: false } as unknown as CliIO;
    const handed: string[][] = [];
    const s = new Session(io, (argv) => {
      handed.push([...argv]);
      return Promise.resolve(0);
    });
    await s.command('apps');
    await s.command('providers list');
    await s.command('skills');
    expect(handed).toEqual([
      ['mcp', 'gallery'],
      ['providers', 'list'],
      ['skills', 'list'],
    ]);
  });

  it('every `omnexx <command>` hint in src/cli, src/tui and src/config names a live command', async () => {
    const registered = await registeredCommands();
    const root = join(import.meta.dirname, '../../../src');
    const stale: string[] = [];
    for (const dir of ['cli', 'tui', 'config']) {
      const files = await readdir(join(root, dir), { recursive: true });
      for (const f of files.filter((x) => /\.tsx?$/.test(x))) {
        const text = await readFile(join(root, dir, f), 'utf8');
        for (const m of text.matchAll(/`omnexx ([a-z][a-z0-9-]*)/g)) {
          const cmd = m[1] ?? '';
          if (!registered.has(cmd)) stale.push(`${dir}/${f}: omnexx ${cmd}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });
});
