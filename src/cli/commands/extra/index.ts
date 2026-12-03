/**
 * Command trees registered on the program, one export line each (see ./types.ts), sorted by
 * export name. Only `daemon` and `providers` are public; `mcp`, `models` and `skills` stay
 * registered (hidden) because the TUI's slash commands and hint strings outside src/cli call them.
 */
export { register as daemon } from '../daemon.js';
export { register as mcp } from '../mcp.js';
export { register as models } from '../models.js';
export { register as providers } from '../providers.js';
export { register as skills } from '../skills.js';
