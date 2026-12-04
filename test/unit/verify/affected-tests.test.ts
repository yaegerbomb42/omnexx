import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  affectedCommand,
  selectAffectedTests,
  verifyModeFromEnv,
} from '../../../src/verify/affected-tests.js';
import { gateSchema, type GateConfig } from '../../../src/config/schema.js';
import type { ExecResult, Executor } from '../../../src/core/exec.js';
import { TestRerunGuard } from '../../../src/guard/test-rerun.js';
import { runGate, type GateRunContext } from '../../../src/verify/gates.js';
import { relatedGate, selectionOf } from '../../../src/verify/related-tests.js';

import { tempDir } from '../../support/tmp.js';

async function fixture(files: Record<string, string>): Promise<string> {
  const dir = await tempDir('omnexx-affected-');
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, dirname(rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

/**
 * Graph: util ← mid ← hub; other stands alone; mirrored has a mirror spec that never
 * imports it. Ten specs total so selections stay under the 80% fallback line.
 */
const GRAPH: Record<string, string> = {
  'src/util.ts': 'export const util = () => 1;\n',
  'src/mid.ts': "import { util } from './util.js';\nexport const mid = () => util();\n",
  'src/hub.ts': "import { mid } from './mid.js';\nexport const hub = () => mid();\n",
  'src/other.ts': 'export const other = () => 2;\n',
  'src/mirrored.ts': 'export const mirrored = () => 3;\n',
  'src/orphan.ts': 'export const orphan = () => 4;\n',
  'test/util.test.ts': "import { util } from '../src/util.js';\nvoid util;\n",
  'test/mid.test.ts': "import { mid } from '../src/mid.js';\nvoid mid;\n",
  'test/hub.test.ts': "import { hub } from '../src/hub.js';\nvoid hub;\n",
  'test/other.test.ts': "import { other } from '../src/other.js';\nvoid other;\n",
  'test/mirrored.test.ts': "import { describe } from 'vitest';\nvoid describe;\n",
  'test/extra1.test.ts': "import { other } from '../src/other.js';\nvoid other;\n",
  'test/extra2.test.ts': "import { other } from '../src/other.js';\nvoid other;\n",
  'test/extra3.test.ts': "import { other } from '../src/other.js';\nvoid other;\n",
  'test/extra4.test.ts': "import { other } from '../src/other.js';\nvoid other;\n",
  'test/extra5.test.ts': "import { other } from '../src/other.js';\nvoid other;\n",
};

describe('selectAffectedTests', () => {
  it('selects exactly the specs whose import closure reaches a leaf change', async () => {
    const cwd = await fixture(GRAPH);
    const sel = selectAffectedTests(['src/util.ts'], { cwd });
    expect(sel.fallback).toBe(false);
    expect(sel.total).toBe(10);
    expect(sel.tests).toEqual(['test/hub.test.ts', 'test/mid.test.ts', 'test/util.test.ts']);
    expect(sel.reason).toContain('3 of 10');
  });

  it('selects fewer specs for a standalone file than for a hub dependency', async () => {
    const cwd = await fixture(GRAPH);
    const leaf = selectAffectedTests(['src/hub.ts'], { cwd });
    expect(leaf.tests).toEqual(['test/hub.test.ts']);
    const other = selectAffectedTests(['src/other.ts'], { cwd });
    expect(other.tests).toEqual([
      'test/extra1.test.ts',
      'test/extra2.test.ts',
      'test/extra3.test.ts',
      'test/extra4.test.ts',
      'test/extra5.test.ts',
      'test/other.test.ts',
    ]);
  });

  it('includes a mirror spec that never imports its source file', async () => {
    const cwd = await fixture(GRAPH);
    const sel = selectAffectedTests(['src/mirrored.ts'], { cwd });
    expect(sel.fallback).toBe(false);
    expect(sel.tests).toEqual(['test/mirrored.test.ts']);
    expect(sel.reason).toContain('mirror');
  });

  it('runs a changed spec itself', async () => {
    const cwd = await fixture(GRAPH);
    const sel = selectAffectedTests(['test/other.test.ts'], { cwd });
    expect(sel.tests).toEqual(['test/other.test.ts']);
  });

  it('falls back to the full suite on config and test-infrastructure changes', async () => {
    const cwd = await fixture({ ...GRAPH, 'test/helpers.ts': 'export const h = 1;\n' });
    const config = selectAffectedTests(['package.json', 'src/util.ts'], { cwd });
    expect(config.fallback).toBe(true);
    expect(config.reason).toContain('package.json');
    const infra = selectAffectedTests(['test/helpers.ts'], { cwd });
    expect(infra.fallback).toBe(true);
    expect(infra.reason).toContain('test infrastructure');
  });

  it('falls back when no spec reaches a changed source file', async () => {
    const cwd = await fixture(GRAPH);
    const sel = selectAffectedTests(['src/orphan.ts'], { cwd });
    expect(sel.fallback).toBe(true);
    expect(sel.tests).toEqual([]);
    expect(sel.reason).toContain('no spec reaches');
  });

  it('falls back when the selection covers ≥80% of the suite', async () => {
    const cwd = await fixture(GRAPH);
    const sel = selectAffectedTests(['src/util.ts', 'src/other.ts'], { cwd });
    expect(sel.fallback).toBe(true);
    expect(sel.reason).toContain('9 of 10');
  });

  it('selects python specs by import graph and by mirror name', async () => {
    const cwd = await fixture({
      'pkg/core.py': 'def core():\n    return 1\n',
      'pkg/util.py': 'from pkg.core import core\n\ndef util():\n    return core()\n',
      'pkg/lonely.py': 'def lonely():\n    return 2\n',
      'tests/test_core.py':
        'from pkg.core import core\n\ndef test_core():\n    assert core() == 1\n',
      'tests/test_util.py':
        'from pkg.util import util\n\ndef test_util():\n    assert util() == 1\n',
      'tests/test_lonely.py': 'def test_lonely():\n    assert True\n',
      'tests/test_extra.py': 'def test_extra():\n    assert True\n',
      'tests/test_extra2.py': 'def test_extra2():\n    assert True\n',
    });
    const sel = selectAffectedTests(['pkg/core.py'], { cwd });
    expect(sel.fallback).toBe(false);
    expect(sel.tests).toEqual(['tests/test_core.py', 'tests/test_util.py']);
    const mirror = selectAffectedTests(['pkg/lonely.py'], { cwd });
    expect(mirror.tests).toEqual(['tests/test_lonely.py']);
  });

  it('is unavailable (not merely empty) when no specs are discovered', async () => {
    const cwd = await fixture({ 'src/a.ts': 'export const a = 1;\n' });
    const sel = selectAffectedTests(['src/a.ts'], { cwd });
    expect(sel.fallback).toBe(true);
    expect(sel.unavailable).toBe(true);
  });
});

describe('affectedCommand', () => {
  const sel = {
    tests: ['test/a.test.ts', 'test/b.test.ts'],
    total: 10,
    reason: 'x',
    fallback: false,
  };

  it('rewrites vitest/jest/pytest/node runs to the explicit spec list', () => {
    expect(affectedCommand('npx vitest run --reporter=json', sel)).toBe(
      'npx vitest run --passWithNoTests --reporter=json test/a.test.ts test/b.test.ts',
    );
    expect(affectedCommand('pnpm exec jest --ci', sel)).toBe(
      'pnpm exec jest --ci --passWithNoTests test/a.test.ts test/b.test.ts',
    );
    expect(affectedCommand('node --test', sel)).toBe('node --test test/a.test.ts test/b.test.ts');
    const py = { ...sel, tests: ['tests/test_a.py'] };
    expect(affectedCommand('python -m pytest -q tests/', py)).toBe(
      'python -m pytest -q tests/test_a.py',
    );
  });

  it('de-narrows runner-native related commands to the explicit list', () => {
    expect(affectedCommand('npx vitest related --run --passWithNoTests src/a.ts', sel)).toBe(
      'npx vitest run --passWithNoTests test/a.test.ts test/b.test.ts',
    );
    expect(affectedCommand('npx jest --passWithNoTests --findRelatedTests src/a.ts', sel)).toBe(
      'npx jest --passWithNoTests test/a.test.ts test/b.test.ts',
    );
  });

  it('keeps option values that look like paths', () => {
    expect(affectedCommand('npx vitest run --config vitest.unit.config.ts', sel)).toBe(
      'npx vitest run --passWithNoTests --config vitest.unit.config.ts test/a.test.ts test/b.test.ts',
    );
  });

  it('refuses compound commands, watch mode, fallbacks, and unknown runners', () => {
    expect(affectedCommand('npx vitest run && echo done', sel)).toBeUndefined();
    expect(affectedCommand('npx vitest --watch', sel)).toBeUndefined();
    expect(affectedCommand('npx vitest run', { ...sel, fallback: true })).toBeUndefined();
    expect(affectedCommand('make test', sel)).toBeUndefined();
    expect(
      affectedCommand('npx vitest run', { ...sel, tests: ['tests/test_a.py'] }),
    ).toBeUndefined();
  });

  it('names strictly fewer specs than the suite (the token/time win)', async () => {
    const cwd = await fixture(GRAPH);
    const selection = selectAffectedTests(['src/util.ts'], { cwd });
    const cmd = affectedCommand('npx vitest run', selection) ?? '';
    const named = cmd.split(' ').filter((t) => t.endsWith('.test.ts'));
    expect(named).toHaveLength(3);
    expect(selection.total).toBe(10);
    expect(named.length).toBeLessThan(selection.total);
  });
});

describe('verifyModeFromEnv', () => {
  it('is strict only when OMNEXX_TRAJECTORY_VERIFY=strict', () => {
    expect(verifyModeFromEnv({ OMNEXX_TRAJECTORY_VERIFY: 'strict' })).toBe('strict');
    expect(verifyModeFromEnv({ OMNEXX_TRAJECTORY_VERIFY: 'affected' })).toBe('affected');
    expect(verifyModeFromEnv({})).toBe('affected');
  });
});

function capturingExec(): { exec: Executor; commands: string[] } {
  const commands: string[] = [];
  const exec: Executor = (command) => {
    commands.push(command);
    const result: ExecResult = { exitCode: 0, timedOut: false, output: '', durationMs: 1 };
    return Promise.resolve(result);
  };
  return { exec, commands };
}

const vitestGate = (): GateConfig =>
  gateSchema.parse({ name: 'test', run: 'npx vitest run', parser: 'vitest' });

function gateCtx(exec: Executor, cwd: string, over: Partial<GateRunContext> = {}): GateRunContext {
  return {
    exec,
    cwd,
    env: {},
    logsDir: cwd,
    label: 'c1',
    maxCmdTimeoutMs: 60_000,
    redact: (s: string) => s,
    rerunGuard: new TestRerunGuard(),
    ...over,
  };
}

describe('runGate affected wiring', () => {
  it('rewrites the gate command to the affected specs and stamps the selection', async () => {
    const cwd = await fixture(GRAPH);
    const { exec, commands } = capturingExec();
    const r = await runGate(
      vitestGate(),
      gateCtx(exec, cwd, { changedFiles: ['src/util.ts'], treeHash: 't1' }),
    );
    expect(commands).toEqual([
      'npx vitest run --passWithNoTests test/hub.test.ts test/mid.test.ts test/util.test.ts',
    ]);
    expect(r.narrowed).toBe(true);
    expect(r.selection?.tests).toHaveLength(3);
    expect(r.selection?.total).toBe(10);
    expect(r.selection?.fallback).toBe(false);
  });

  it('runs the full command in strict mode', async () => {
    const cwd = await fixture(GRAPH);
    const { exec, commands } = capturingExec();
    const r = await runGate(
      vitestGate(),
      gateCtx(exec, cwd, { changedFiles: ['src/util.ts'], verifyMode: 'strict', treeHash: 't1' }),
    );
    expect(commands).toEqual(['npx vitest run']);
    expect(r.selection).toBeUndefined();
    expect(r.narrowed).toBeUndefined();
  });

  it('records the fallback reason and runs full on a config change', async () => {
    const cwd = await fixture(GRAPH);
    const { exec, commands } = capturingExec();
    const r = await runGate(
      vitestGate(),
      gateCtx(exec, cwd, { changedFiles: ['package.json', 'src/util.ts'], treeHash: 't1' }),
    );
    expect(commands).toEqual(['npx vitest run']);
    expect(r.selection?.fallback).toBe(true);
    expect(r.selection?.reason).toContain('package.json');
    expect(r.narrowed).toBeUndefined();
  });
});

describe('relatedGate with a repo root', () => {
  it('narrows to explicit specs and records the selection on the gate', async () => {
    const cwd = await fixture(GRAPH);
    const narrowed = relatedGate(vitestGate(), ['src/util.ts'], {}, new Map(), { cwd });
    expect(narrowed?.run).toBe(
      'npx vitest run --passWithNoTests test/hub.test.ts test/mid.test.ts test/util.test.ts',
    );
    expect(narrowed && selectionOf(narrowed)?.tests).toHaveLength(3);
  });

  it('does not narrow in strict mode', async () => {
    const cwd = await fixture(GRAPH);
    expect(
      relatedGate(vitestGate(), ['src/util.ts'], {}, new Map(), { cwd, mode: 'strict' }),
    ).toBeUndefined();
  });

  it('records a deliberate full-suite fallback on the original gate', async () => {
    const cwd = await fixture(GRAPH);
    const gate = vitestGate();
    expect(relatedGate(gate, ['package.json'], {}, new Map(), { cwd })).toBeUndefined();
    expect(selectionOf(gate)?.fallback).toBe(true);
  });
});

describe('selectAffectedTests at repo scale', () => {
  it('selects a proper subset for a leaf change in this repo (no scan-budget fallback)', () => {
    const started = Date.now();
    const sel = selectAffectedTests(['src/tools/test-digest.ts'], { cwd: process.cwd() });
    const ms = Date.now() - started;
    expect(sel.unavailable).toBeUndefined();
    expect(sel.fallback).toBe(false);
    expect(sel.tests).toContain('test/unit/tools/test-digest.test.ts');
    // Bound recalibrated at R&D integration: stacked rounds added specs that
    // import the bash/test-digest graph, growing this leaf's blast radius
    // from 200/406 to ~209/417. The claim stays "substantial narrowing":
    // under 60% selected and at least 100 specs excluded.
    expect(sel.tests.length).toBeLessThan(sel.total * 0.6);
    expect(sel.total - sel.tests.length).toBeGreaterThan(100);
    expect(ms).toBeLessThan(5_000);
  });
});
