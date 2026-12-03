/**
 * The CLI's command names, in a module with no imports so the TUI (which the program itself
 * loads) can check a slash command against them without an import cycle.
 */

/**
 * The whole public surface: bare `omnexx` (the interactive session) plus these three.
 * `run` does one goal, `daemon` works a queue around the clock, `providers` sets up models.
 */
export const PUBLIC_COMMANDS = ['run', 'daemon', 'providers'] as const;

/**
 * Registered but hidden: never in help, not part of the surface. Each stays only because code
 * outside src/cli invokes it — the TUI's slash commands (src/tui/session.ts calls runCli with
 * these argv), the detached supervisor and VS Code panel (`supervise`, `chat-server`), and hint
 * strings in core/providers/mcp ("run `omnexx doctor`", "`omnexx resume <id>`", "`omnexx mcp
 * add`"). The program test pins this list so it can only shrink.
 */
export const INTERNAL_COMMANDS = [
  'auth',
  'chat-server',
  'diff',
  'doctor',
  'init',
  'logs',
  'mcp',
  'models',
  'pause',
  'plan',
  'resume',
  'skills',
  'status',
  'stop',
  'supervise',
  'watch',
] as const;

/** Every top-level command `runCli` accepts: what a TUI slash command may hand to the CLI. */
export const LIVE_COMMANDS: ReadonlySet<string> = new Set<string>([
  ...PUBLIC_COMMANDS,
  ...INTERNAL_COMMANDS,
  'help',
]);
