import { UsageError } from '../../errors.js';
import { catalogEntry, PROVIDER_CATALOG } from '../../providers/catalog.js';
import { EXIT } from '../exit-codes.js';
import { println, readLine, type CliIO } from '../io.js';
import { isFlavor, parseHeaders, setupProvider, type SetupRequest } from '../provider-setup.js';
import type { DetectedModel } from './providers-detect.js';

/**
 * `omnexx providers add` for catalog providers whose URL needs values (Azure, Bedrock, Vertex,
 * Cloudflare) and for custom endpoints given only a URL and key: the API flavor is detected by
 * probing. `omnexx providers catalog` lists every provider known by name.
 */

export interface SmartAddOptions {
  baseUrl?: string | undefined;
  key?: string | undefined;
  /** Env var holding the API key; only the name is saved, never the value. */
  keyEnv?: string | undefined;
  /** `name=value` pairs for a templated base URL. */
  field?: readonly string[] | undefined;
  /** `Name: value` header lines. */
  header?: readonly string[] | undefined;
  flavor?: string | undefined;
}

/** Whether `providers add` should take the catalog/probe path rather than the classic one. */
export function wantsSmartAdd(name: string, o: SmartAddOptions): boolean {
  const entry = catalogEntry(name);
  const templated = entry !== undefined && entry.fields.length > 0;
  const lists = (o.field?.length ?? 0) + (o.header?.length ?? 0) > 0;
  return templated || lists || o.key !== undefined || o.flavor !== undefined;
}

function parseFields(pairs: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    pairs.map((p) => {
      const cut = p.indexOf('=');
      if (cut < 1) throw new UsageError(`"${p}" is not name=value`, 'e.g. --field resource=my-res');
      return [p.slice(0, cut).trim(), p.slice(cut + 1).trim()];
    }),
  );
}

/** Ask for anything the request still lacks, when a person is at the terminal. */
async function fillInteractively(
  io: CliIO,
  name: string,
  req: SetupRequest,
): Promise<SetupRequest> {
  if (!io.isTTY || process.env.VITEST !== undefined) return req;
  const entry = catalogEntry(name);
  const fields = { ...(req.fields ?? {}) };
  for (const f of entry?.fields ?? []) {
    if (fields[f.key]) continue;
    const answer = await readLine(io, `${f.label}${f.default ? ` [${f.default}]` : ''}: `);
    if (answer?.trim()) fields[f.key] = answer.trim();
  }
  const url =
    req.url ??
    (entry ? undefined : (await readLine(io, 'Base URL (e.g. https://host/v1): '))?.trim());
  const key =
    req.key ??
    (entry?.local ? undefined : (await readLine(io, 'API key (blank for none): '))?.trim());
  return {
    ...req,
    ...(Object.keys(fields).length ? { fields } : {}),
    ...(url ? { url } : {}),
    ...(key ? { key } : {}),
  };
}

export async function providersAddSmart(
  io: CliIO,
  name: string,
  o: SmartAddOptions,
): Promise<number> {
  if (o.flavor !== undefined && !isFlavor(o.flavor))
    throw new UsageError(
      `unknown flavor "${o.flavor}"`,
      'openai-chat, openai-responses, anthropic or gemini',
    );
  const headers = o.header?.length ? parseHeaders(o.header) : undefined;
  const base: SetupRequest = {
    provider: name,
    ...(o.baseUrl ? { url: o.baseUrl } : {}),
    ...(o.key ? { key: o.key } : {}),
    ...(o.keyEnv ? { keyEnv: o.keyEnv } : {}),
    ...(o.field?.length ? { fields: parseFields(o.field) } : {}),
    ...(headers ? { headers } : {}),
    ...(o.flavor ? { flavor: o.flavor } : {}),
  };
  const req = await fillInteractively(io, name, base);
  const r = await setupProvider(io, req);
  println(io.stdout, r.message);
  return r.probe.ok ? EXIT.ok : EXIT.error;
}

/** `omnexx providers catalog`: every provider known by name, with how to set it up. */
export function providersCatalog(io: CliIO): number {
  for (const e of PROVIDER_CATALOG) {
    const needs = e.fields.length
      ? `  --field ${e.fields.map((f) => `${f.key}=…`).join(' --field ')}`
      : '';
    const key = e.local ? 'no key' : (e.keyEnvs[0] ?? 'key');
    const free = e.freeTier && !e.local ? ' free tier' : '';
    println(io.stdout, `${e.id.padEnd(14)} ${e.name} — ${key}${free}${needs}`);
  }
  println(
    io.stdout,
    'anything else: omnexx providers add <name> --base-url <url> --key <key> (flavor auto-detected)',
  );
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------------
// `providers add --url`: detect, save, and optionally bind the planner / micro roles.

export type ProviderRole = 'planner' | 'micro' | 'both';
const ROLES: readonly ProviderRole[] = ['planner', 'micro', 'both'];
const POOL_PREFIX = /^[A-Z][A-Z0-9_]*$/;
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i;

export interface UrlAddOptions {
  url: string;
  key?: string | undefined;
  keyEnv?: string | undefined;
  /** Env prefix of a key pool: PREFIX_API_KEY, PREFIX_API_KEY_1..n (shell or keys.env). */
  keyPool?: string | undefined;
  role?: string | undefined;
  flavor?: string | undefined;
  header?: readonly string[] | undefined;
}

const k = (n: number): string =>
  n >= 1_000_000
    ? `${(n / 1_048_576).toFixed(n % 1_048_576 ? 1 : 0)}M`
    : `${Math.round(n / 1000)}k`;

/** The `[models]` table of the user config, as written (not merged with defaults). */
async function userModelsTable(file: string): Promise<Record<string, unknown>> {
  const { readFile } = await import('node:fs/promises');
  const { parse } = await import('smol-toml');
  try {
    const t = parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    return typeof t.models === 'object' && t.models !== null
      ? { ...(t.models as Record<string, unknown>) }
      : {};
  } catch {
    return {};
  }
}

/** Write role models and their context windows into `[models]` (planner / worker + profiles). */
export async function bindRoles(
  file: string,
  provider: string,
  picks: { planner?: DetectedModel | undefined; micro?: DetectedModel | undefined },
): Promise<string[]> {
  const { upsertTomlTable } = await import('../../config/toml-file.js');
  const models = await userModelsTable(file);
  const existing = models.profiles;
  const profiles: Record<string, Record<string, unknown>> = typeof existing === 'object' &&
  existing !== null
    ? { ...(existing as Record<string, Record<string, unknown>>) }
    : {};
  const lines: string[] = [];
  const bind = (role: 'planner' | 'worker', m: DetectedModel | undefined, label: string) => {
    if (!m) return;
    const ref = `${provider}:${m.id}`;
    models[role] = ref;
    profiles[ref] = { ...(profiles[ref] ?? {}), context: m.context };
    lines.push(`bound ${label}: [models] ${role} = "${ref}" (context ${k(m.context)})`);
  };
  bind('planner', picks.planner, 'planner');
  bind('worker', picks.micro, 'micro executor');
  if (Object.keys(profiles).length) models.profiles = profiles;
  await upsertTomlTable(file, 'models', models);
  return lines;
}

export async function providersAddUrl(
  io: CliIO,
  name: string | undefined,
  o: UrlAddOptions,
): Promise<number> {
  const { detectEndpoint, suggestRoles } = await import('./providers-detect.js');
  const { keyEnvNames } = await import('../../providers/key-pool.js');
  const { appendEndpointBlock, removeEndpointBlock } = await import('./providers.js');
  const { nameForUrl } = await import('../connect.js');
  const { storeKey } = await import('../../auth/keys.js');
  const { kindForFlavor } = await import('../../providers/catalog.js');
  const { loadConfig } = await import('../../config/load.js');
  const { resolvePaths, userConfigFile } = await import('../../core/paths.js');

  if (o.flavor !== undefined && !isFlavor(o.flavor))
    throw new UsageError(
      `unknown flavor "${o.flavor}"`,
      'openai-chat, openai-responses, anthropic or gemini',
    );
  const role = o.role;
  if (role !== undefined && !(ROLES as readonly string[]).includes(role))
    throw new UsageError(`--role is one of ${ROLES.join(', ')}, got "${role}"`);
  if (o.keyPool !== undefined && !POOL_PREFIX.test(o.keyPool))
    throw new UsageError(`--key-pool expects an env prefix like GROQ, got "${o.keyPool}"`);
  const url = o.url.trim();
  if (!/^https?:\/\/\S+$/i.test(url))
    throw new UsageError('the URL must start with http:// or https://');
  const id = (name ?? nameForUrl(url)).toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(id))
    throw new UsageError(`bad provider name "${id}"`, 'lowercase letters, digits, _ and -');

  // Keys: a pool's names (values stay in the shell / keys.env), a pasted key, or one env var.
  const pool = o.keyPool ? keyEnvNames(io.env, o.keyPool) : [];
  if (o.keyPool && !pool.length)
    throw new UsageError(
      `no ${o.keyPool}_API_KEY or ${o.keyPool}_API_KEY_<n> is set`,
      'put them in your shell or ~/.config/omnexx/keys.env',
    );
  const keyEnv = pool[0] ?? o.keyEnv;
  const fromEnv = keyEnv ? io.env[keyEnv]?.trim() : undefined;
  const apiKey = [o.key?.trim(), fromEnv].find((v): v is string => Boolean(v));
  const headers = o.header?.length ? parseHeaders(o.header) : undefined;

  const found = await detectEndpoint({
    baseUrl: url,
    apiKey,
    headers,
    ...(o.flavor ? { flavor: o.flavor } : {}),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const local = LOCAL_URL.test(url);
  if (!found.ok && !local) {
    println(io.stderr, `${id}: ${found.detail}`);
    return EXIT.error;
  }
  const paths = resolvePaths(io.env);
  const file = userConfigFile(paths);
  const { config } = await loadConfig({ cwd: io.cwd, env: io.env });
  if (config.providers.endpoints[id]) await removeEndpointBlock(file, id);
  const pasted = o.key?.trim();
  await appendEndpointBlock(file, id, {
    baseUrl: found.ok ? found.baseUrl : url,
    keyEnv: pasted ? undefined : keyEnv,
    ...(pool.length > 1 ? { keyEnvs: pool } : {}),
    free: local && !apiKey,
    kind: kindForFlavor(found.flavor ?? 'openai-chat'),
    ...(headers ? { headers } : {}),
  });
  if (pasted) await storeKey(paths, id, pasted);

  const out = (s: string): void => {
    println(io.stdout, s);
  };
  out(`added ${id}: ${found.ok ? found.detail : `${found.detail} (saved anyway: local server)`}`);
  if (pool.length)
    out(
      `key pool ${o.keyPool}: ${pool.length} key${pool.length === 1 ? '' : 's'} (${pool.join(', ')}), rotated on 429`,
    );
  else if (pasted) out('key saved (0600)');
  else if (keyEnv) out(`key from $${keyEnv}`);
  for (const m of found.models.slice(0, 8))
    out(
      `  ${m.id.padEnd(36)} ${k(m.context).padStart(6)}  ${m.contextSource === 'api' ? '' : `(${m.contextSource})`}`.trimEnd(),
    );
  if (found.models.length > 8) out(`  … ${found.models.length - 8} more`);

  const picks = suggestRoles(found.models);
  if (role) {
    const chosen = {
      planner: role === 'micro' ? undefined : picks.planner,
      micro: role === 'planner' ? undefined : picks.micro,
    };
    if (!chosen.planner && !chosen.micro) {
      out(`no model to bind as ${role}: name one with \`omnexx providers\` later`);
    } else for (const line of await bindRoles(file, id, chosen)) out(line);
    if (role !== 'micro' && !picks.planner)
      out(`no model with more than an 8k window for the planner; kept the current planner`);
  } else if (picks.planner || picks.micro) {
    const p = picks.planner
      ? `planner ${id}:${picks.planner.id} (${k(picks.planner.context)})`
      : '';
    const m = picks.micro ? `micro ${id}:${picks.micro.id}` : '';
    out(
      `suggested roles: ${[p, m].filter(Boolean).join(', ')}; bind with --role planner|micro|both`,
    );
  }
  return found.ok ? EXIT.ok : EXIT.error;
}
