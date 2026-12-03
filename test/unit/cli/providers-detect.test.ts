import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  answersInShape,
  detectEndpoint,
  FALLBACK_CONTEXT,
  suggestRoles,
} from '../../../src/cli/commands/providers-detect.js';
import type { CliIO } from '../../../src/cli/io.js';
import { runCli } from '../../../src/cli/program.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

type Route = (init: RequestInit) => { status: number; body?: unknown };

/** A fake server: `"GET http://h/v1/models"` → answer. Anything else is a FastAPI-style 404. */
function server(routes: Record<string, Route>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${String(url)}`;
    calls.push(key);
    const r = routes[key]?.(init) ?? { status: 404, body: { detail: 'Not Found' } };
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

const modelNotFound = (): { status: number; body: unknown } => ({
  status: 404,
  body: { error: { message: 'The model `omnexx-probe` does not exist', code: 'model_not_found' } },
});

describe('detectEndpoint', () => {
  it('vLLM-style server: adds /v1, reads max_model_len, speaks Chat only', async () => {
    const s = server({
      'GET http://h:8000/v1/models': () => ({
        status: 200,
        body: { object: 'list', data: [{ id: 'Qwen/Qwen2.5-Coder-7B', max_model_len: 32768 }] },
      }),
      'POST http://h:8000/v1/chat/completions': () => ({
        status: 404,
        body: { object: 'error', message: 'The model `omnexx-probe` does not exist.', code: 404 },
      }),
    });
    const d = await detectEndpoint({ baseUrl: 'http://h:8000/', fetch: s.fetch });
    expect(d).toMatchObject({ ok: true, flavor: 'openai-chat', baseUrl: 'http://h:8000/v1' });
    expect(d.speaks).toEqual(['openai-chat']);
    expect(d.models).toEqual([
      { id: 'Qwen/Qwen2.5-Coder-7B', context: 32768, contextSource: 'api' },
    ]);
    expect(d.detail).toContain('added /v1');
  });

  it('OpenAI: both Chat and Responses; prefers Chat unless Responses is asked for', async () => {
    const routes = {
      'GET https://api.x/v1/models': () => ({
        status: 200,
        body: { data: [{ id: 'gpt-4.1-mini' }, { id: 'text-embedding-3-small' }, { id: 'zz-1' }] },
      }),
      'POST https://api.x/v1/chat/completions': modelNotFound,
      'POST https://api.x/v1/responses': modelNotFound,
    };
    const d = await detectEndpoint({ baseUrl: 'https://api.x/v1', fetch: server(routes).fetch });
    expect(d.flavor).toBe('openai-chat');
    expect(d.speaks).toEqual(['openai-chat', 'openai-responses']);
    expect(d.models.find((m) => m.id === 'gpt-4.1-mini')).toMatchObject({
      context: 1_047_576,
      contextSource: 'known',
    });
    expect(d.models.find((m) => m.id === 'zz-1')).toMatchObject({
      context: FALLBACK_CONTEXT,
      contextSource: 'fallback',
    });
    const r = await detectEndpoint({
      baseUrl: 'https://api.x/v1',
      flavor: 'openai-responses',
      fetch: server(routes).fetch,
    });
    expect(r.flavor).toBe('openai-responses');
  });

  it('a Responses-only gateway is detected as OpenAI Responses', async () => {
    const s = server({
      'GET https://r.x/v1/models': () => ({
        status: 200,
        body: { data: [{ id: 'm', context_window: 200000 }] },
      }),
      'POST https://r.x/v1/responses': () => ({
        status: 400,
        body: { error: { message: 'bad model' } },
      }),
    });
    const d = await detectEndpoint({ baseUrl: 'https://r.x/v1', fetch: s.fetch });
    expect(d.flavor).toBe('openai-responses');
    expect(d.models[0]?.context).toBe(200000);
  });

  it('Anthropic: recognised by its list shape; base URL saved without /v1', async () => {
    const s = server({
      'GET https://gw.example/v1/models': (init) => {
        const h = new Headers(init.headers);
        return h.get('x-api-key') === 'sk-test'
          ? {
              status: 200,
              body: { data: [{ id: 'claude-sonnet-4-5' }], has_more: false, first_id: 'a' },
            }
          : { status: 401, body: { type: 'error', error: { type: 'authentication_error' } } };
      },
    });
    const d = await detectEndpoint({
      baseUrl: 'https://gw.example/v1',
      apiKey: 'sk-test',
      fetch: s.fetch,
    });
    expect(d).toMatchObject({ ok: true, flavor: 'anthropic', baseUrl: 'https://gw.example' });
    expect(d.models[0]).toMatchObject({
      id: 'claude-sonnet-4-5',
      context: 200_000,
      contextSource: 'known',
    });
  });

  it('Gemini: lists generateContent models with inputTokenLimit', async () => {
    const s = server({
      'GET https://generativelanguage.googleapis.com/v1beta/models': () => ({
        status: 200,
        body: {
          models: [
            {
              name: 'models/gemini-2.5-flash',
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/text-embedding-004',
              inputTokenLimit: 2048,
              supportedGenerationMethods: ['embedContent'],
            },
          ],
        },
      }),
    });
    const d = await detectEndpoint({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetch: s.fetch,
    });
    expect(d).toMatchObject({
      ok: true,
      flavor: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
    });
    expect(d.models).toEqual([{ id: 'gemini-2.5-flash', context: 1048576, contextSource: 'api' }]);
  });

  it('no model list: the shape probe still finds a Chat endpoint', async () => {
    const s = server({ 'POST http://l/v1/chat/completions': modelNotFound });
    const d = await detectEndpoint({ baseUrl: 'http://l/v1', fetch: s.fetch });
    expect(d).toMatchObject({ ok: true, flavor: 'openai-chat', models: [] });
  });

  it('auth failures and unreachable hosts are explained; never throws', async () => {
    const denied = server({
      'GET https://d/v1/models': () => ({ status: 401, body: { error: { message: 'bad key' } } }),
    });
    const d = await detectEndpoint({ baseUrl: 'https://d/v1', fetch: denied.fetch });
    expect(d.ok).toBe(false);
    expect(d.detail).toMatch(/401/);
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const u = await detectEndpoint({ baseUrl: 'http://nowhere:1', fetch: down });
    expect(u).toMatchObject({ ok: false });
    expect(u.detail).toMatch(/couldn't reach/);
    expect((await detectEndpoint({ baseUrl: 'ftp://x' })).ok).toBe(false);
  });

  it('answersInShape: a model 404 counts, a route 404 does not', () => {
    expect(answersInShape(modelNotFound())).toBe(true);
    expect(answersInShape({ status: 404, body: { detail: 'Not Found' } })).toBe(false);
    expect(answersInShape({ status: 405, body: { error: {} } })).toBe(false);
    expect(answersInShape({ status: 200, body: { choices: [] } })).toBe(true);
    expect(answersInShape({ status: 401, body: { error: { message: 'bad key' } } })).toBe(false);
  });
});

describe('suggestRoles', () => {
  it('planner = biggest window; micro = small fast model; tiny windows are micro-only', () => {
    const m = (id: string, context: number) => ({ id, context, contextSource: 'api' as const });
    expect(
      suggestRoles([m('big-pro', 200_000), m('llama-3.1-8b-instant', 131_072), m('embed-x', 8192)]),
    ).toEqual({ planner: m('big-pro', 200_000), micro: m('llama-3.1-8b-instant', 131_072) });
    expect(suggestRoles([m('tiny', 4096)])).toEqual({ micro: m('tiny', 4096) });
    expect(suggestRoles([m('only', 32_000)])).toEqual({
      planner: m('only', 32_000),
      micro: m('only', 32_000),
    });
    expect(suggestRoles([])).toEqual({});
  });
});

async function cliIo(fetchFn?: typeof fetch) {
  const env = await isolatedEnv();
  const cwd = await tempDir();
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = '';
  let stderr = '';
  out.on('data', (c: Buffer) => (stdout += c.toString()));
  err.on('data', (c: Buffer) => (stderr += c.toString()));
  const io: CliIO = {
    stdout: out,
    stderr: err,
    stdin: Readable.from([]),
    env,
    cwd,
    isTTY: false,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  };
  return { io, env, text: () => ({ stdout, stderr }) };
}

describe('omnexx providers add --url / bare providers', () => {
  const groq = () =>
    server({
      'GET https://api.groq.test/openai/v1/models': (init) =>
        new Headers(init.headers).get('authorization') === 'Bearer k-one'
          ? {
              status: 200,
              body: {
                data: [
                  { id: 'llama-3.3-70b-versatile', context_window: 131072 },
                  { id: 'llama-3.1-8b-instant', context_window: 131072 },
                ],
              },
            }
          : { status: 401, body: { error: { message: 'bad key' } } },
      'POST https://api.groq.test/openai/v1/chat/completions': (init) =>
        new Headers(init.headers).get('authorization') === 'Bearer k-one'
          ? modelNotFound()
          : { status: 401, body: { error: { message: 'bad key' } } },
    });

  it('binds a key pool from keys.env by name only and the planner/micro roles', async () => {
    const s = groq();
    const { io, env, text } = await cliIo(s.fetch);
    const home = String(env.OMNEXX_CONFIG_HOME);
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, 'keys.env'),
      [
        '# pool',
        'GROQ_API_KEY=k-one',
        'export GROQ_API_KEY_2="k-three"',
        'GROQ_API_KEY_1=k-two',
        '',
      ].join('\n'),
    );
    await chmod(join(home, 'keys.env'), 0o600);
    const code = await runCli(
      [
        'providers',
        'add',
        'groq',
        '--url',
        'https://api.groq.test/openai/v1',
        '--key-pool',
        'GROQ',
        '--role',
        'both',
      ],
      io,
    );
    const { stdout, stderr } = text();
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toContain('OpenAI Chat Completions: 2 models');
    expect(stdout).toContain(
      'key pool GROQ: 3 keys (GROQ_API_KEY, GROQ_API_KEY_1, GROQ_API_KEY_2)',
    );
    const cfg = await readFile(join(home, 'config.toml'), 'utf8');
    expect(cfg).toContain('api_key_envs = [ "GROQ_API_KEY", "GROQ_API_KEY_1", "GROQ_API_KEY_2" ]');
    expect(cfg).toMatch(/planner = "groq:llama-3.3-70b-versatile"/);
    expect(cfg).toMatch(/worker = "groq:llama-3.1-8b-instant"/);
    expect(cfg).toMatch(/context = 131072/);
    // No key value ever reaches config or output.
    for (const secret of ['k-one', 'k-two', 'k-three']) {
      expect(cfg).not.toContain(secret);
      expect(stdout).not.toContain(secret);
    }

    const summary = await cliIo();
    summary.io.env = {
      ...env,
      GROQ_API_KEY: undefined,
      GROQ_API_KEY_1: undefined,
      GROQ_API_KEY_2: undefined,
    };
    expect(await runCli(['providers'], summary.io)).toBe(0);
    const shown = summary.text().stdout;
    expect(shown).toMatch(
      /groq\s+openai\s+https:\/\/api\.groq\.test\/openai\/v1\s+key pool: 3\/3 set/,
    );
    expect(shown).toMatch(/planner\s+groq:llama-3\.3-70b-versatile/);
    expect(shown).toContain('keys.env');
    expect(shown).not.toContain('k-one');
  });

  it('a missing pool or a bad role is a usage error; an unreachable remote saves nothing', async () => {
    const { io, text } = await cliIo(groq().fetch);
    expect(
      await runCli(
        ['providers', 'add', '--url', 'https://api.groq.test/openai/v1', '--key-pool', 'NOPE'],
        io,
      ),
    ).toBe(1);
    expect(text().stderr).toMatch(/NOPE_API_KEY/);
    expect(
      await runCli(['providers', 'add', '--url', 'https://x.test/v1', '--role', 'boss'], io),
    ).toBe(1);
    const denied = await cliIo(groq().fetch);
    denied.io.env = { ...denied.env, GROQ_API_KEY: 'wrong' };
    expect(
      await runCli(
        [
          'providers',
          'add',
          'g',
          '--url',
          'https://api.groq.test/openai/v1',
          '--key-env',
          'GROQ_API_KEY',
        ],
        denied.io,
      ),
    ).toBe(1);
    expect(denied.text().stderr).toMatch(/401/);
    await expect(
      readFile(join(String(denied.env.OMNEXX_CONFIG_HOME), 'config.toml'), 'utf8'),
    ).rejects.toThrow();
  });
});
