import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FRONTIER_TASKS, findCycle, importGraph } from '../../../bench/eval/tasks-frontier.ts';
import { tempDir } from '../../support/tmp.js';

const task = (id: string) => {
  const t = FRONTIER_TASKS.find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};

async function fresh(id: string): Promise<string> {
  const dir = await tempDir('omnexx-frontier-');
  await task(id).setup(dir);
  return dir;
}

async function edit(dir: string, rel: string, f: (s: string) => string): Promise<void> {
  await writeFile(join(dir, rel), f(await readFile(join(dir, rel), 'utf8')));
}

describe('findCycle', () => {
  it('finds a cycle path and accepts a DAG', () => {
    expect(
      findCycle(
        new Map([
          ['a', ['b']],
          ['b', ['c']],
          ['c', ['a']],
        ]),
      ),
    ).toEqual(['a', 'b', 'c', 'a']);
    expect(
      findCycle(
        new Map([
          ['a', ['b', 'c']],
          ['b', ['c']],
          ['c', []],
        ]),
      ),
    ).toBeUndefined();
  });
});

describe('frontier eval tasks', () => {
  it.each(FRONTIER_TASKS.map((t) => t.id))(
    '%s: fails untouched, passes with the reference fix',
    async (id) => {
      const dir = await fresh(id);
      expect((await task(id).verify(dir)).passed).toBe(false);
      await task(id).simulate?.(dir);
      expect(await task(id).verify(dir)).toEqual({ passed: true });
    },
    60_000,
  );

  it('circular imports: hiding the TDZ crash while keeping the cycles fails', async () => {
    const dir = await fresh('circular-import-resolution');
    await edit(dir, 'src/log.mjs', (s) => s.replace('= LEVELS.info;', '= 20;'));
    await edit(dir, 'src/plugins/upper.mjs', (s) => s.replace('order: registry.size', 'order: 0'));
    expect(findCycle(await importGraph(dir))).toBeDefined();
    expect((await task('circular-import-resolution').verify(dir)).passed).toBe(false);
  }, 60_000);

  it('contract migration: completion-order aggregation or a kept shim fails', async () => {
    const id = 'api-contract-migration';
    const order = await fresh(id);
    await task(id).simulate?.(order);
    await writeFile(
      join(order, 'src/team.mjs'),
      [
        "import { getUser } from './api/users.mjs';",
        'export async function teamNames(ids) {',
        '  const names = [];',
        '  await Promise.all(ids.map(async (id) => { const r = await getUser(id); if (r.ok) names.push(r.user.name); }));',
        '  return names;',
        '}',
      ].join('\n'),
    );
    expect((await task(id).verify(order)).passed).toBe(false);

    const shim = await fresh(id);
    await task(id).simulate?.(shim);
    await edit(
      shim,
      'src/api/users.mjs',
      (s) =>
        `${s}\nexport function fetchUser(id, cb) { getUser(id).then((r) => cb(null, r.user)); }\n`,
    );
    expect((await task(id).verify(shim)).passed).toBe(false);
  }, 60_000);
});
