import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { resolvePaths } from '../core/paths.js';
import { KEYS_ENV_FILE, parseKeysEnv } from '../providers/key-pool.js';
import { println, type CliIO } from './io.js';

/** `~/.config/omnexx/keys.env` (or under $OMNEXX_CONFIG_HOME / $XDG_CONFIG_HOME). */
export function keysEnvPath(env: NodeJS.ProcessEnv): string {
  return join(resolvePaths(env).configHome, KEYS_ENV_FILE);
}

/**
 * Fill unset env vars from the keys file, so endpoints' `api_key_env`/`api_key_envs` and key
 * pools find keys kept there. The shell always wins; values are never printed. Returns the
 * names it set. Warns once when the file is readable by others.
 */
export async function loadKeysEnv(io: CliIO): Promise<string[]> {
  const file = keysEnvPath(io.env);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  const mode = (await stat(file).catch(() => undefined))?.mode ?? 0;
  if (process.platform !== 'win32' && mode & 0o077)
    println(io.stderr, `warning: ${file} is readable by others; run chmod 600 on it`);
  const set: string[] = [];
  for (const [name, value] of Object.entries(parseKeysEnv(text))) {
    if (io.env[name] === undefined && value) {
      io.env[name] = value;
      set.push(name);
    }
  }
  return set;
}
