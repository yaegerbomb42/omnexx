import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fileFingerprint,
  FingerprintCache,
  treeSignature,
} from '../../../src/guard/file-replay.js';
import { tempDir } from '../../support/tmp.js';

describe('FingerprintCache', () => {
  it('hits only on an exact signature match and drops stale entries', () => {
    const cache = new FingerprintCache<string>(4, 1_000, (s) => s.length);
    cache.set('k', 'sig-1', 'value');
    expect(cache.get('k', 'sig-1')).toBe('value');
    expect(cache.get('k', 'sig-2')).toBeUndefined();
    expect(cache.stats().entries).toBe(0);
    expect(cache.stats().hits).toBe(1);
    expect(cache.stats().misses).toBe(1);
  });

  it('evicts least-recently-used entries past the entry bound', () => {
    const cache = new FingerprintCache<string>(3, 1_000, (s) => s.length);
    cache.set('a', 's', '1');
    cache.set('b', 's', '2');
    cache.set('c', 's', '3');
    expect(cache.get('a', 's')).toBe('1'); // touch a; b is now oldest
    cache.set('d', 's', '4');
    expect(cache.stats().entries).toBe(3);
    expect(cache.stats().evictions).toBe(1);
    expect(cache.get('b', 's')).toBeUndefined();
    expect(cache.get('a', 's')).toBe('1');
    expect(cache.get('d', 's')).toBe('4');
  });

  it('evicts past the weight bound and never stores an oversized value', () => {
    const cache = new FingerprintCache<string>(10, 10, (s) => s.length);
    cache.set('a', 's', '12345');
    cache.set('b', 's', '12345');
    cache.set('c', 's', '12345');
    expect(cache.stats().weight).toBeLessThanOrEqual(10);
    expect(cache.stats().entries).toBe(2);
    cache.set('huge', 's', 'x'.repeat(11));
    expect(cache.get('huge', 's')).toBeUndefined();
    expect(cache.stats().entries).toBe(2);
  });

  it('replacing a key does not double-count weight', () => {
    const cache = new FingerprintCache<string>(10, 100, (s) => s.length);
    cache.set('k', 's1', '12345');
    cache.set('k', 's2', '123');
    expect(cache.stats().weight).toBe(3);
    expect(cache.stats().entries).toBe(1);
  });
});

describe('file fingerprints and tree signatures', () => {
  it('fingerprints change on edit and vanish on delete', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
    const fp1 = await fileFingerprint(join(root, 'a.ts'));
    expect(fp1).toBeDefined();
    expect(await fileFingerprint(join(root, 'a.ts'))).toBe(fp1);
    await writeFile(join(root, 'a.ts'), 'export const a = 22;\n');
    expect(await fileFingerprint(join(root, 'a.ts'))).not.toBe(fp1);
    expect(await fileFingerprint(join(root, 'nope.ts'))).toBeUndefined();
    await mkdir(join(root, 'dir'));
    expect(await fileFingerprint(join(root, 'dir'))).toBeUndefined();
  });

  it('tree signature is order-independent and changes on edit, add, and delete', async () => {
    const root = await tempDir();
    await writeFile(join(root, 'a.ts'), 'a\n');
    await writeFile(join(root, 'b.ts'), 'b\n');
    const sig = await treeSignature(root, ['a.ts', 'b.ts']);
    expect(await treeSignature(root, ['b.ts', 'a.ts'])).toBe(sig);
    await writeFile(join(root, 'b.ts'), 'bb\n');
    const edited = await treeSignature(root, ['a.ts', 'b.ts']);
    expect(edited).not.toBe(sig);
    expect(await treeSignature(root, ['a.ts', 'b.ts', 'c.ts'])).not.toBe(edited);
    expect(await treeSignature(root, ['a.ts'])).not.toBe(edited);
  });
});
