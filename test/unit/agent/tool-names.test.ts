import { describe, expect, it } from 'vitest';
import { EDIT_TOOLS, READ_TOOLS, SEARCH_TOOLS } from '../../../src/agent/prune-rules.js';
import { multiEditTool, strReplaceTool, writeFileTool } from '../../../src/tools/edit.js';
import { listTool } from '../../../src/tools/list.js';
import { outlineTool } from '../../../src/tools/outline.js';
import { readTool } from '../../../src/tools/read.js';
import { readSymbolTool } from '../../../src/tools/read-symbol.js';
import { replaceLinesTool } from '../../../src/tools/replace-lines.js';
import { searchTool } from '../../../src/tools/search.js';

/**
 * The pruning rules key on tool names. They once matched `grep`/`glob`/`edit` — names no tool
 * has — so superseded search results and edit-invalidated reads were never pruned. Hold the
 * shared constants to the real tool objects so a rename breaks this test, not the pruning.
 */
describe('prune tool-name constants match the registry', () => {
  it('READ_TOOLS names the read-like tools', () => {
    expect([...READ_TOOLS].sort()).toEqual([readTool.name, readSymbolTool.name].sort());
  });

  it('EDIT_TOOLS names every edit tool', () => {
    expect([...EDIT_TOOLS].sort()).toEqual(
      [strReplaceTool.name, multiEditTool.name, writeFileTool.name, replaceLinesTool.name].sort(),
    );
  });

  it('SEARCH_TOOLS names the search-like tools', () => {
    expect([...SEARCH_TOOLS].sort()).toEqual(
      [searchTool.name, outlineTool.name, listTool.name].sort(),
    );
  });
});
