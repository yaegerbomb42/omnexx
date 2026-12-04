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

  it('widens a package __init__ change to the whole package', async () => {
    const cwd = await fixture({
      'pkg/__init__.py': 'VERSION = 1\n',
      'pkg/sub.py': 'def sub():\n    return 1\n',
      'pkg/other.py': 'def other():\n    return 2\n',
      'tests/test_sub.py': 'from pkg.sub import sub\n\ndef test_sub():\n    assert sub() == 1\n',
      'tests/test_other.py':
        'from pkg.other import other\n\ndef test_other():\n    assert other() == 2\n',
      'tests/test_f1.py': 'def test_f1():\n    assert True\n',
      'tests/test_f2.py': 'def test_f2():\n    assert True\n',
      'tests/test_f3.py': 'def test_f3():\n    assert True\n',
    });
    // Without widening, only test_other is reachable and test_sub is silently skipped:
    // importing pkg.sub executes pkg/__init__.py.
    const sel = selectAffectedTests(['pkg/__init__.py', 'pkg/other.py'], { cwd });
    expect(sel.fallback).toBe(false);
    expect(sel.tests).toEqual(['tests/test_other.py', 'tests/test_sub.py']);
  });

  it('a conftest importing the change re-fixtures its directory subtree', async () => {
    const cwd = await fixture({
      'pkg/core.py': 'def core():\n    return 1\n',
      'tests/sub/conftest.py': 'from pkg.core import core\n\ndef make():\n    return core()\n',
      'tests/sub/test_a.py': 'def test_a(make):\n    assert make == 1\n',
      'tests/test_b.py': 'from pkg.core import core\n\ndef test_b():\n    assert core() == 1\n',
      'tests/test_f1.py': 'def test_f1():\n    assert True\n',
      'tests/test_f2.py': 'def test_f2():\n    assert True\n',
      'tests/test_f3.py': 'def test_f3():\n    assert True\n',
    });
    const sel = selectAffectedTests(['pkg/core.py'], { cwd });
    expect(sel.fallback).toBe(false);
    // test_a has no import edge to core; it observes the change through the conftest fixture.
    expect(sel.tests).toEqual(['tests/sub/test_a.py', 'tests/test_b.py']);
    expect(sel.reason).toContain('conftest');
  });

  it('always runs specs whose closure loads a module by computed name', async () => {
    const cwd = await fixture({
      ...GRAPH,
      'src/loader.ts': 'export const load = (name: string): Promise<unknown> => import(name);\n',
      'test/loader.test.ts': "import { load } from '../src/loader.js';\nvoid load;\n",
    });
    const sel = selectAffectedTests(['src/other.ts'], { cwd });
    expect(sel.fallback).toBe(false);
    expect(sel.tests).toContain('test/loader.test.ts');
    expect(sel.tests).toContain('test/other.test.ts');
    expect(sel.reason).toContain('dynamic-import');
  });

  it('falls back on fixture/data changes and deletions the graph cannot price', async () => {
    const cwd = await fixture(GRAPH);
    const data = selectAffectedTests(['src/util.ts', 'src/data/seed.csv'], { cwd });
    expect(data.fallback).toBe(true);
    expect(data.reason).toContain('fixture/data');
    const deleted = selectAffectedTests(['src/util.ts', 'src/gone.ts'], { cwd });
    expect(deleted.fallback).toBe(true);
    expect(deleted.reason).toContain('deleted');
  });

  it('is unavailable (not merely empty) when no specs are discovered', async () => {
    const cwd = await fixture({ 'src/a.ts': 'export const a = 1;\n' });
    const sel = selectAffectedTests(['src/a.ts'], { cwd });
    expect(sel.fallback).toBe(true);
    expect(sel.unavailable).toBe(true);
  });
});

describe('selectAffectedTests: go packages', () => {
  const GO_GRAPH: Record<string, string> = {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'a/a.go': 'package a\n\nfunc A() int { return 1 }\n',
    'a/a_test.go': 'package a\n\nimport "testing"\n\nfunc TestA(t *testing.T) {}\n',
    'b/b.go': 'package b\n\nimport "example.com/m/a"\n\nfunc B() int { return a.A() }\n',
    'b/b_test.go': 'package b\n\nimport "testing"\n\nfunc TestB(t *testing.T) {}\n',
    'c/c.go': 'package c\n\nfunc C() int { return 3 }\n',
    'c/c_test.go': 'package c\n\nimport "testing"\n\nfunc TestC(t *testing.T) {}\n',
    'd/d.go': 'package d\n\nimport "example.com/m/b"\n\nfunc D() int { return b.B() }\n',
    'd/d_test.go': 'package d\n\nimport "testing"\n\nfunc TestD(t *testing.T) {}\n',
    'e/e.go': 'package e\n\nfunc E() int { return 5 }\n',
    'e/e_test.go': 'package e\n\nimport "testing"\n\nfunc TestE(t *testing.T) {}\n',
  };

  it('includes reverse dependents of a changed package, transitively', async () => {
    const cwd = await fixture(GO_GRAPH);
    const sel = selectAffectedTests(['a/a.go'], { cwd });
    expect(sel.fallback).toBe(false);
    expect(sel.goPackages).toEqual(['./a', './b', './d']);
    expect(sel.total).toBe(5);
    expect(affectedCommand('go test ./...', sel)).toBe('go test ./a ./b ./d');
    expect(affectedCommand('go test -run TestX -count=1 ./...', sel)).toBe(
      'go test -run TestX -count=1 ./a ./b ./d',
    );
  });

  it('declines on module changes and build-tagged files', async () => {
    const cwd = await fixture(GO_GRAPH);
    const mod = selectAffectedTests(['go.mod', 'a/a.go'], { cwd });
    expect(mod.fallback).toBe(true);
    const tagged = await fixture({
      ...GO_GRAPH,
      'a/a.go': '//go:build linux\n\npackage a\n\nfunc A() int { return 1 }\n',
    });
    const sel = selectAffectedTests(['a/a.go'], { cwd: tagged });
    expect(sel.fallback).toBe(true);
    expect(sel.reason).toContain('build-tagged');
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
    // Substantial narrowing, not a scan-budget fallback. The bound sits above half
    // because specs reaching a non-literal dynamic import (tree-sitter's `import(name)`)
    // always run: their coverage of a change cannot be proven from the graph.
    expect(sel.tests.length).toBeLessThan(sel.total * 0.55);
    expect(ms).toBeLessThan(5_000);
  });
});
