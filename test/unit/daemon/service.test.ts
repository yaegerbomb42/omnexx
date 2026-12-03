import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/load.js';
import { launchdPlist, systemdUnit } from '../../../src/daemon/units.js';

const unit = {
  node: '/usr/bin/node',
  cli: '/opt/omnexx/dist/cli.js',
  path: '/usr/bin:/bin',
  home: '/home/me',
  env: { OMNEXX_HOME: '/srv/omnexx state' },
  service: defaultConfig({ service: { cpu_quota: '150%', memory_max: '4G' } }).service,
  logDir: '/home/me/.omnexx',
};

describe('unit generation', () => {
  it('systemd: resume --all, restart with backoff, nice, quotas, quoted env', () => {
    const u = systemdUnit(unit);
    expect(u).toContain('ExecStart=/usr/bin/node /opt/omnexx/dist/cli.js resume --all');
    expect(u).toContain('Restart=on-failure');
    expect(u).toContain('RestartSec=30');
    expect(u).toContain('Nice=10');
    expect(u).toContain('CPUQuota=150%');
    expect(u).toContain('MemoryMax=4G');
    expect(u).toContain('Environment="OMNEXX_HOME=/srv/omnexx state"');
    expect(u).toContain('WantedBy=default.target');
    expect(systemdUnit({ ...unit, service: defaultConfig().service })).not.toContain('CPUQuota');
  });
  it('launchd: RunAtLoad, KeepAlive on failure only, escaped XML', () => {
    const p = launchdPlist({ ...unit, env: { X: 'a&b<c>' } });
    expect(p).toContain('<string>resume</string>');
    expect(p).toContain('<key>SuccessfulExit</key><false/>');
    expect(p).toContain('<string>a&amp;b&lt;c&gt;</string>');
  });
});
