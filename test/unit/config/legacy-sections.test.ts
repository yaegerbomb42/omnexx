import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../../src/config/load.js';
import { ConfigError } from '../../../src/errors.js';
import { isolatedEnv, tempDir } from '../../support/tmp.js';

describe('legacy pruned config section migration', () => {
  it('ignores removed legacy sections (judge, browser, system_one) while still rejecting real typos', async () => {
    const root = await tempDir();
    const env = await isolatedEnv();
    await writeFile(
      join(root, 'omnexx.toml'),
      [
        '[judge]',
        'enabled = true',
        '',
        '[browser]',
        'headless = true',
        '',
        '[system_one]',
        'enabled = true',
      ].join('\n'),
    );

    const loaded = await loadConfig({ cwd: root, env });
    expect(loaded.config).toBeDefined();

    await writeFile(join(root, 'omnexx.toml'), '[typo_section]\nfoo = 1\n');
    await expect(loadConfig({ cwd: root, env })).rejects.toThrow(ConfigError);
  });
});
