import { describe, expect, it } from 'vitest';
import { ProviderKeyPool, loadKeysFromEnvMap } from '../../../src/providers/key-pool.js';

describe('ProviderKeyPool', () => {
  it('rotates round-robin and skips rate-limited keys', () => {
    const pool = new ProviderKeyPool(['k1', 'k2', 'k3']);
    expect(pool.size).toBe(3);
    expect(pool.next(1000)).toBe('k1');
    expect(pool.next(1000)).toBe('k2');

    pool.markRateLimited('k3', 5000, 1000);
    expect(pool.next(2000)).toBe('k1');
    expect(pool.next(2000)).toBe('k2');
    // k3 recovers after cooldown
    expect(pool.next(7000)).toBe('k3');
  });

  it('returns undefined when all keys are cooling down', () => {
    const pool = new ProviderKeyPool(['k1']);
    pool.markRateLimited('k1', 5000, 1000);
    expect(pool.next(2000)).toBeUndefined();
  });

  it('loads indexed and comma-separated keys from env map', () => {
    const keys = loadKeysFromEnvMap(
      {
        GROQ_API_KEY: 'gsk_0',
        GROQ_API_KEY_1: 'gsk_1',
        GROQ_API_KEYS: 'gsk_2, gsk_3',
      },
      'GROQ',
    );
    expect(keys).toEqual(['gsk_0', 'gsk_2', 'gsk_3', 'gsk_1']);
  });
});
