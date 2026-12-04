import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { _internal as symbolInternal, readSymbolTool } from '../../../src/tools/read-symbol.js';
import { _internal as indexInternal } from '../../../src/tools/symbol-heuristic.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

beforeEach(() => {
  symbolInternal.resetReplay();
  indexInternal.resetIndexCache();
});

const PRICE = [
  'def line_cents(qty):',
  '    return qty * 100',
  '',
  'def order_total(order):',
  '    total = 0',
  '    for qty in order.items:',
  '        total += line_cents(qty)',
  '    return total',
  '',
  'def checkout(order):',
  '    return order_total(order)',
  '',
].join('\n');

const MODELS = [
  'class Order:',
  '    def __init__(self, items):',
  '        self.items = items',
  '',
].join('\n');

async function repo(files: Record<string, string>) {
  const root = await tempDir();
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return { root, ctx: await toolContext(root) };
}

describe('read_symbol replay', () => {
  it('replays an unchanged repo: 3 calls, 1 execution, 2 file extractions', async () => {
    const { ctx } = await repo({ 'app/price.py': PRICE, 'app/models.py': MODELS });
    const first = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    const second = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    const third = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    expect(first.content).toContain('app/price.py:4-8');
    expect(first.content).not.toContain('[cached:');
    expect(second.content).toBe(`${first.content}\n[cached: repo unchanged]`);
    expect(third.content).toBe(second.content);
    expect(symbolInternal.executions()).toBe(1);
    expect(symbolInternal.replayStats().hits).toBe(2);
    expect(indexInternal.extractExecutions()).toBe(2);
  });

  it('re-executes after the definition file changes, re-extracting only that file', async () => {
    const { root, ctx } = await repo({ 'app/price.py': PRICE, 'app/models.py': MODELS });
    await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    await writeFile(
      join(root, 'app/price.py'),
      PRICE.replace('total += line_cents(qty)', 'total += line_cents(qty) * 2'),
    );
    const after = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    expect(after.content).toContain('total += line_cents(qty) * 2');
    expect(after.content).not.toContain('[cached:');
    expect(symbolInternal.executions()).toBe(2);
    // models.py came from the per-file index cache; only price.py re-extracted.
    expect(indexInternal.extractExecutions()).toBe(3);
  });

  it('keeps the replay when a non-code file changes', async () => {
    const { root, ctx } = await repo({
      'app/price.py': PRICE,
      'app/models.py': MODELS,
      'README.md': 'v1\n',
    });
    await readSymbolTool.run({ symbol: 'order_total' }, ctx);
    await writeFile(join(root, 'README.md'), 'v2 with more words\n');
    const after = await readSymbolTool.run({ symbol: 'order_total' }, ctx);
    expect(after.content).toContain('[cached: repo unchanged]');
    expect(symbolInternal.executions()).toBe(1);
  });

  it('misses when an unrelated code file changes (it could add a caller)', async () => {
    const { root, ctx } = await repo({ 'app/price.py': PRICE, 'app/models.py': MODELS });
    const first = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    await writeFile(join(root, 'app/models.py'), `${MODELS}\nclass Item:\n    pass\n`);
    const after = await readSymbolTool.run({ symbol: 'order_total', depth: 1 }, ctx);
    expect(after.content).toBe(first.content);
    expect(symbolInternal.executions()).toBe(2);
    expect(indexInternal.extractExecutions()).toBe(3);
  });

  it('never caches a missing symbol', async () => {
    const { root, ctx } = await repo({ 'app/price.py': PRICE });
    const missing = await readSymbolTool.run({ symbol: 'refund' }, ctx);
    expect(missing.isError).toBe(true);
    const again = await readSymbolTool.run({ symbol: 'refund' }, ctx);
    expect(again.isError).toBe(true);
    expect(symbolInternal.executions()).toBe(2);
    await writeFile(join(root, 'app/refund.py'), 'def refund(order):\n    return 0\n');
    const found = await readSymbolTool.run({ symbol: 'refund' }, ctx);
    expect(found.isError).toBeFalsy();
    expect(found.content).toContain('app/refund.py:1-2');
    expect(symbolInternal.executions()).toBe(3);
  });

  it('caches ambiguous answers under the same signature', async () => {
    const { ctx } = await repo({
      'a.py': 'def helper():\n    return 1\n',
      'b.py': 'def helper():\n    return 2\n',
    });
    const first = await readSymbolTool.run({ symbol: 'helper' }, ctx);
    const second = await readSymbolTool.run({ symbol: 'helper' }, ctx);
    expect(first.content).toMatch(/^2 definitions named helper/);
    expect(second.content).toBe(`${first.content}\n[cached: repo unchanged]`);
    expect(symbolInternal.executions()).toBe(1);
  });
});
