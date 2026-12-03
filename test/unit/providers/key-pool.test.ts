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

describe('keys.env and pool names', () => {
  it('parses dotenv lines: export, quotes, comments, junk', async () => {
    const { parseKeysEnv } = await import('../../../src/providers/key-pool.js');
    expect(
      parseKeysEnv(
        [
          '# c',
          'A=1',
          'export B="two words"',
          "C='x#y'",
          'D=v # note',
          'not a line',
          '',
          'E=',
        ].join('\n'),
      ),
    ).toEqual({ A: '1', B: 'two words', C: 'x#y', D: 'v', E: '' });
  });

  it('keyEnvNames lists set names in rotation order, never values', async () => {
    const { keyEnvNames, poolFromEnv } = await import('../../../src/providers/key-pool.js');
    const env = {
      X_API_KEY_10: 'j',
      X_API_KEY: 'a',
      X_API_KEY_2: 'c',
      X_API_KEY_1: 'b',
      X_API_KEY_3: '',
    };
    expect(keyEnvNames(env, 'X')).toEqual([
      'X_API_KEY',
      'X_API_KEY_1',
      'X_API_KEY_2',
      'X_API_KEY_10',
    ]);
    expect(keyEnvNames({}, 'X')).toEqual([]);
    expect(poolFromEnv(env, 'X').size).toBe(4);
  });
});
