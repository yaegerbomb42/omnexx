/**
 * AST Slice + 1-Hop Signature Auto-Packer (`src/agent/ast-context.ts`):
 * the seed symbol ships whole, its 1-hop neighbors ship as signatures only, and the
 * per-cycle lease turns repeats into pointers. These tests pin the token contract:
 * neighbor bodies must never appear, budgets must hold, and every failure degrades to
 * ranged file text instead of throwing.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createPackerHost,
  createSymbolLease,
  packSymbolContext,
} from '../../../src/agent/ast-context.js';
import { readTool } from '../../../src/tools/read.js';
import { tempDir } from '../../support/tmp.js';
import { toolContext } from '../../support/tool-context.js';

const TYPES = [
  'export interface Order {',
  '  id: string;',
  '  items: Item[];',
  '}',
  '',
  'export interface Item {',
  '  sku: string;',
  '  qty: number;',
  '}',
  '',
  'export type Total = { cents: number };',
  '',
].join('\n');

const PRICE = [
  "import type { Item, Order, Total } from './types.js';",
  '',
  'export function lineCents(item: Item): number {',
  '  const marker = "NEIGHBOR_BODY_MARKER";',
  '  return item.qty * 100 + marker.length * 0;',
  '}',
  '',
  'export function orderTotal(order: Order): Total {',
  '  let cents = 0;',
  '  for (const item of order.items) cents += lineCents(item);',
  '  return { cents };',
  '}',
  '',
  'export function unrelatedHelper(): string {',
  '  return "UNRELATED_BODY";',
  '}',
  '',
].join('\n');

async function repo(): Promise<string> {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src/types.ts'), TYPES);
  await writeFile(join(root, 'src/price.ts'), PRICE);
  return root;
}

describe('packSymbolContext', () => {
  it('ships the seed body verbatim and neighbors as signatures only', async () => {
    const root = await repo();
    const host = createPackerHost(root);
    const pack = await packSymbolContext({ host, path: 'src/price.ts', symbol: 'orderTotal' });
    expect(pack.fallback).toBeUndefined();
    // Seed header keeps the path:start-end shape downstream parsers expect.
    expect(pack.text).toContain('src/price.ts:8-12 (orderTotal)');
    expect(pack.text).toContain('for (const item of order.items) cents += lineCents(item);');
    // 1-hop signatures: the callee and the signature types, one line each.
    expect(pack.text).toContain('1-hop signatures');
    expect(pack.text).toContain('export function lineCents(item: Item): number');
    expect(pack.text).toContain('export interface Order');
    expect(pack.text).toContain('export type Total');
    // Neighbor bodies and unrelated symbols never ship.
    expect(pack.text).not.toContain('NEIGHBOR_BODY_MARKER');
    expect(pack.text).not.toContain('UNRELATED_BODY');
    expect(pack.text).not.toContain('unrelatedHelper');
    expect(pack.spans[0]).toMatchObject({
      path: 'src/price.ts',
      symbol: 'orderTotal',
      role: 'seed',
    });
    expect(pack.spans.some((s) => s.symbol === 'lineCents' && s.role === 'signature')).toBe(true);
  });

  it('resolves the seed from a line (enclosing definition)', async () => {
    const root = await repo();
    const host = createPackerHost(root);
    const pack = await packSymbolContext({ host, path: 'src/price.ts', line: 10 });
    expect(pack.fallback).toBeUndefined();
    expect(pack.text).toContain('(orderTotal)');
    expect(pack.text).toContain('return { cents };');
  });

  it('lease: second pack of an unchanged symbol is a pointer; a changed symbol re-emits', async () => {
    const root = await repo();
    const host = createPackerHost(root);
    const lease = createSymbolLease();
    const first = await packSymbolContext({
      host,
      path: 'src/price.ts',
      symbol: 'orderTotal',
      lease,
    });
    expect(first.leaseHits).toBe(0);
    expect(first.text).toContain('return { cents };');

    const second = await packSymbolContext({
      host,
      path: 'src/price.ts',
      symbol: 'orderTotal',
      lease,
    });
    expect(second.leaseHits).toBeGreaterThan(0);
    expect(second.savedTokens).toBeGreaterThan(0);
    expect(second.text).toContain('// orderTotal unchanged — packed earlier this cycle');
    expect(second.text).not.toContain('return { cents };');
    expect(second.tokens).toBeLessThan(first.tokens);

    // Edit the seed body: the hash changes, so the next pack emits content again.
    await writeFile(
      join(root, 'src/price.ts'),
      PRICE.replace('return { cents };', 'return { cents: cents + 1 };'),
    );
    const third = await packSymbolContext({
      host,
      path: 'src/price.ts',
      symbol: 'orderTotal',
      lease,
    });
    expect(third.text).toContain('return { cents: cents + 1 };');
    expect(third.text).not.toContain('// orderTotal unchanged');
  });

  it('respects the token budget by shedding neighbor signatures first', async () => {
    const root = await repo();
    const host = createPackerHost(root);
    const pack = await packSymbolContext({
      host,
      path: 'src/price.ts',
      symbol: 'orderTotal',
      tokenBudget: 60,
    });
    expect(pack.tokens).toBeLessThanOrEqual(60);
    expect(pack.truncated).toBe(true);
    // The seed survives shedding; signatures go first.
    expect(pack.text).toContain('return { cents };');
  });

  it('falls back to ranged file text for unknown symbols and unsupported languages', async () => {
    const root = await repo();
    await writeFile(join(root, 'notes.txt'), 'plain text\nsecond line\n');
    const host = createPackerHost(root);

    const missing = await packSymbolContext({ host, path: 'src/price.ts', symbol: 'nope' });
    expect(missing.fallback).toContain('not found');
    expect(missing.text).toContain('ast-slice fallback');
    expect(missing.text).toContain('export function orderTotal');

    const unsupported = await packSymbolContext({ host, path: 'notes.txt', symbol: 'x' });
    expect(unsupported.fallback).toBe('unsupported language');
    expect(unsupported.text).toContain('plain text');

    const unreadable = await packSymbolContext({ host, path: 'src/ghost.ts', symbol: 'x' });
    expect(unreadable.fallback).toBe('file not readable');
    expect(unreadable.text).toBe('');
  });

  it('packs a large file at a fraction of its full-dump cost', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'src'), { recursive: true });
    const filler = Array.from({ length: 30 }, (_, i) =>
      [
        `export function filler${String(i)}(x: number): number {`,
        `  const a = x + ${String(i)};`,
        `  const b = a * 2;`,
        `  return b - ${String(i)};`,
        '}',
        '',
      ].join('\n'),
    ).join('\n');
    const big = [
      filler,
      'export function target(x: number): number {',
      '  return filler3(x) + filler7(x);',
      '}',
      '',
    ].join('\n');
    await writeFile(join(root, 'src/big.ts'), big);
    const host = createPackerHost(root);
    const pack = await packSymbolContext({ host, path: 'src/big.ts', symbol: 'target' });
    expect(pack.fallback).toBeUndefined();
    expect(pack.text).toContain('return filler3(x) + filler7(x);');
    expect(pack.text).toContain('export function filler3(x: number): number');
    expect(pack.text).not.toContain('const a = x + 3;');
    const fullTokens = Math.ceil(big.length / 4);
    expect(pack.tokens).toBeLessThan(fullTokens * 0.4);
  });
});

describe('read tool symbol slices', () => {
  it('read with symbol returns the slice; full: true returns the file', async () => {
    const root = await repo();
    const ctx = await toolContext(root);
    const sliced = await readTool.run({ path: 'src/price.ts', symbol: 'orderTotal' }, ctx);
    expect(sliced.isError).toBeFalsy();
    expect(sliced.content).toContain('src/price.ts:8-12 (orderTotal)');
    expect(sliced.content).toContain('export function lineCents(item: Item): number');
    expect(sliced.content).not.toContain('NEIGHBOR_BODY_MARKER');
    expect(sliced.content).not.toContain('UNRELATED_BODY');

    // The lease lives on the tool context: an unchanged repeat is a pointer.
    const again = await readTool.run({ path: 'src/price.ts', symbol: 'orderTotal' }, ctx);
    expect(again.content).toContain('// orderTotal unchanged — packed earlier this cycle');
    expect(again.savedTokens).toBeGreaterThan(0);

    const full = await readTool.run(
      { path: 'src/price.ts', symbol: 'orderTotal', full: true },
      ctx,
    );
    expect(full.content).toContain('NEIGHBOR_BODY_MARKER');
    expect(full.content).toContain('UNRELATED_BODY');
  });

  it('read with an unknown symbol falls back to file text with the reason', async () => {
    const root = await repo();
    const ctx = await toolContext(root);
    const out = await readTool.run({ path: 'src/price.ts', symbol: 'nope' }, ctx);
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain('ast-slice fallback');
    expect(out.content).toContain('export function orderTotal');
  });
});
