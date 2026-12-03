import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { execa } from 'execa';
import pc from 'picocolors';
import { findAnthropicKey, maskKey } from '../../auth/keys.js';
import type { OmnexxConfig } from '../../config/schema.js';
import { readEvents } from '../../core/events.js';
import { listRunIds } from '../../core/run-store.js';
import { resolvePaths, runDir, type OmnexxPaths } from '../../core/paths.js';
import { UsageError } from '../../errors.js';
import { diagnoseRun, findingsJson, formatFindings } from '../../telemetry/run-diagnosis.js';
import { println, type CliIO } from '../io.js';
import { knownRunsHint } from './control.js';

/** Is `version` (e.g. "v24.1.0") at or above the dotted minimum `min`? Unparseable → false. */
export function versionAtLeast(version: string, min: readonly number[]): boolean {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!parts) return false;
  const nums = parts.slice(1, 4).map(Number);
  for (let i = 0; i < min.length; i++) {
    const a = nums[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorDeps {
  env: NodeJS.ProcessEnv;
  paths: OmnexxPaths;
  config: OmnexxConfig;
  offline: boolean;
  nodeVersion: string;
  /** `<binary> --version`, first line, or undefined when not on PATH. */
  versionOf: (binary: string) => Promise<string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  /** Is a docker daemon reachable? Only asked when sandbox = "docker". */
  dockerReady?: () => Promise<boolean>;
}

export async function binaryVersion(binary: string): Promise<string | undefined> {
  const r = await execa(binary, ['--version'], { reject: false, timeout: 10_000, stdin: 'ignore' });
  if (r.failed) return undefined;
  return r.stdout.split('\n')[0]?.trim() ?? '';
}

/** Does any role's model chain use Anthropic? */
function usesAnthropic(config: OmnexxConfig): boolean {
  return [config.models.planner, config.models.worker, config.models.cheap]
    .flatMap((c) => (typeof c === 'string' ? [c] : c))
    .some((ref) => ref.startsWith('anthropic:'));
}

export async function runDoctorChecks(deps: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(
    versionAtLeast(deps.nodeVersion, [22, 0, 0])
      ? { name: 'node', status: 'ok', detail: deps.nodeVersion }
      : { name: 'node', status: 'fail', detail: `${deps.nodeVersion}; Omnexx needs Node >= 22` },
  );
  const gitV = await deps.versionOf('git');
  checks.push(
    gitV
      ? { name: 'git', status: 'ok', detail: gitV }
      : { name: 'git', status: 'fail', detail: 'git not found on PATH' },
  );
  const rgV = await deps.versionOf('rg');
  checks.push(
    rgV
      ? { name: 'ripgrep', status: 'ok', detail: rgV }
      : {
          name: 'ripgrep',
          status: 'warn',
          detail: 'rg not found; search falls back to a slower JS scan',
        },
  );
  const key = await findAnthropicKey(deps.paths, deps.env);
  checks.push(
    key
      ? {
          name: 'anthropic key',
          status: 'ok',
          detail: `present (${maskKey(key.key)}) from ${key.source}`,
        }
      : {
          name: 'anthropic key',
          // Only an error when some role's model chain actually uses Anthropic.
          status: usesAnthropic(deps.config) ? 'fail' : 'skip',
          detail: 'missing: set ANTHROPIC_API_KEY or run `omnexx auth set anthropic`',
        },
  );
  if (deps.config.sandbox === 'docker') {
    const d = await deps.versionOf('docker');
    const daemon = d ? await (deps.dockerReady ?? (() => Promise.resolve(false)))() : false;
    checks.push(
      !d
        ? { name: 'docker', status: 'fail', detail: 'sandbox = "docker" but docker is not on PATH' }
        : daemon
          ? {
              name: 'docker',
              status: 'ok',
              detail: `${d}; daemon reachable; image ${deps.config.docker.image}`,
            }
          : {
              name: 'docker',
              status: 'fail',
              detail: `${d}, but the docker daemon is not reachable (start Docker)`,
            },
    );
  }
  if (deps.offline) {
    checks.push({ name: 'provider network', status: 'skip', detail: '--offline' });
  } else {
    const base = deps.config.providers.anthropic.base_url ?? 'https://api.anthropic.com';
    try {
      // No key is sent: any HTTP answer proves DNS, TLS and routing work.
      const res = await deps.fetch(base, { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
      checks.push({
        name: 'provider network',
        status: 'ok',
        detail: `${new URL(base).host} answered HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({
        name: 'provider network',
        status: 'warn',
        detail: `cannot reach ${new URL(base).host}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  const gates = deps.config.gates;
  checks.push(
    gates.length
      ? { name: 'gates', status: 'ok', detail: gates.map((g) => g.name).join(', ') }
      : {
          name: 'gates',
          status: 'warn',
          detail: 'no gates configured; run `omnexx init` in your repo',
        },
  );
  for (const [name, ep] of Object.entries(deps.config.providers.endpoints)) {
    const key = ep.api_key_env ? deps.env[ep.api_key_env]?.trim() : undefined;
    checks.push(
      ep.api_key_env && !key
        ? {
            name: `provider ${name}`,
            status: 'fail',
            detail: `${ep.base_url}; ${ep.api_key_env} is not set`,
          }
        : {
            name: `provider ${name}`,
            status: 'ok',
            detail: `${ep.base_url}${key ? `; key present (${maskKey(key)})` : '; no key needed'}${ep.free ? '; free' : ''}`,
          },
    );
  }
  for (const [id, w] of Object.entries(deps.config.workers.backends)) {
    if (w.enabled) {
      checks.push({
        name: `worker ${id}`,
        status: 'fail',
        detail: 'enabled, but worker adapters are not available until M3',
      });
    }
  }
  return checks;
}

const ICON: Record<CheckStatus, string> = {
  ok: pc.green('ok  '),
  warn: pc.yellow('warn'),
  fail: pc.red('fail'),
  skip: pc.dim('skip'),
};

export function renderChecks(io: CliIO, checks: readonly Check[]): void {
  for (const c of checks) println(io.stdout, `${ICON[c.status]} ${c.name.padEnd(20)} ${c.detail}`);
}

function looksLikePath(spec: string): boolean {
  return (
    isAbsolute(spec) ||
    spec.startsWith('.') ||
    spec.endsWith('events.jsonl') ||
    spec.includes('/') ||
    spec.includes('\\')
  );
}

async function existingEventsFile(p: string): Promise<string | undefined> {
  try {
    const info = await stat(p);
    if (info.isFile()) return p;
    if (!info.isDirectory()) return undefined;
    const nested = join(p, 'events.jsonl');
    const inner = await stat(nested);
    return inner.isFile() ? nested : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** A run id under the omnexx home, or a path to `events.jsonl` (or a directory that contains it). */
export async function loadRunEvents(spec: string, paths: OmnexxPaths) {
  const trimmed = spec.trim();
  if (!trimmed) throw new UsageError('missing run', 'pass a run id or a path to events.jsonl');
  if (looksLikePath(trimmed)) {
    const file = await existingEventsFile(trimmed);
    if (!file)
      throw new UsageError(`no events at ${trimmed}`, 'pass a run id or a path to events.jsonl');
    return readEvents(file);
  }
  const file = await existingEventsFile(join(runDir(paths, trimmed), 'events.jsonl'));
  if (!file)
    throw new UsageError(
      `no events for run ${trimmed}`,
      knownRunsHint(await listRunIds(paths)),
    );
  return readEvents(file);
}

/**
 * Diagnose a finished run. Exit stays 0: findings are a report, not a failed install check.
 */
export async function doctorRun(io: CliIO, spec: string, json: boolean): Promise<void> {
  const findings = diagnoseRun(await loadRunEvents(spec, resolvePaths(io.env)));
  println(io.stdout, json ? findingsJson(spec, findings) : formatFindings(findings));
}
