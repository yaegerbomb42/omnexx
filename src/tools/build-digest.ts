import { testSummary } from './output-summary.js';

/**
 * Build-log digest for a bash bundler run (vite, webpack, next, esbuild, rollup). Bundler
 * output is mostly asset tables and module lists; the generic trim keeps the head and tail
 * and cuts whole files out of the middle, totals included. This digest keeps the signal:
 * verdict + duration, errors verbatim (deduped), warnings with counts, the asset table
 * collapsed to totals + largest assets, and next route rows compacted. Deterministic and
 * token-free; the full output stays readable through read_log. Pure `tsc` output has no
 * bundler markers and is declined here (diagnostic territory, not build tables).
 */

const MAX_DIGEST_CHARS = 1500;
const MAX_ERROR_CHARS = 700;
const MAX_ERROR_BLOCKS = 3;
const MAX_WARNINGS = 5;
const MAX_ASSETS_SHOWN = 5;
const MAX_ROUTES_SHOWN = 20;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

type Tool = 'vite' | 'webpack' | 'next' | 'esbuild' | 'rollup';

interface Asset {
  name: string;
  sizeKB: number;
  gzipKB?: number | undefined;
}

interface Route {
  marker: string;
  path: string;
  size: string;
  firstLoad: string;
}

interface BuildInfo {
  tool: Tool;
  ok: boolean;
  duration?: string | undefined;
  modules?: number | undefined;
  assets: Asset[];
  warnings: string[];
  errors: string[];
  errorTotal?: number | undefined;
  routes: Route[];
  sharedFirstLoad?: string | undefined;
  outputs: string[];
}

/** Keep what a carriage-return-redrawn line finally showed (webpack progress). */
function lastFrame(line: string): string {
  const frames = line.split('\r').filter((f) => f.length > 0);
  return frames.at(-1) ?? '';
}

function cleanLines(output: string): string[] {
  return output.replace(ANSI, '').replace(/\s+$/, '').split('\n').map(lastFrame);
}

function toKB(value: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'mb' || u === 'mib') return value * 1000;
  if (u === 'b' || u === 'bytes') return value / 1000;
  return value;
}

function fmtKB(kb: number): string {
  return `${kb >= 100 ? kb.toFixed(1) : kb.toFixed(2)} kB`;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** Dedupe keeping first occurrence; returns [text, count] pairs in first-seen order. */
function dedupe(items: readonly string[]): [string, number][] {
  const map = new Map<string, number>();
  for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
  return [...map.entries()];
}

/** Error dedupe key: file paths vary per instance of the same failure (15 missing svg loaders). */
function errorKey(block: string): string {
  const first = block.split('\n')[0] ?? '';
  return first.replace(/\b[\w@./-]+\.[a-z]{2,5}\b/g, '<file>').replace(/\s+/g, ' ');
}

function dedupeErrors(blocks: readonly string[]): [string, number][] {
  const map = new Map<string, [string, number]>();
  for (const block of blocks) {
    const key = errorKey(block);
    const existing = map.get(key);
    if (existing) existing[1] += 1;
    else map.set(key, [block, 1]);
  }
  return [...map.values()];
}

const VITE_ASSET =
  /^(\S+)\s+([\d.]+)\s*(kB|MB|B)\s*│\s*gzip:\s*([\d.]+)\s*(kB|MB|B)(?:\s*│\s*map:\s*[\d.]+\s*(?:kB|MB|B))?/;
const ESBUILD_ASSET = /^\s{2}(\S+)\s+([\d.]+)(kb|mb|b)\s*$/;
const WEBPACK_ASSET = /^asset\s+(\S+)\s+([\d.]+)\s*(KiB|MiB|bytes|B)\b/;
const PROGRESS_LINE =
  /^\s*(?:transforming(?:\s*\(\d+(?:\/\d+)?\))?|rendering chunks|computing gzip size)/i;

function parseAssets(lines: readonly string[]): Asset[] {
  const assets: Asset[] = [];
  for (const line of lines) {
    const vite = VITE_ASSET.exec(line);
    if (vite?.[1] && vite[2] && vite[3] && vite[4] && vite[5]) {
      assets.push({
        name: vite[1],
        sizeKB: toKB(Number(vite[2]), vite[3]),
        gzipKB: toKB(Number(vite[4]), vite[5]),
      });
      continue;
    }
    const wp = WEBPACK_ASSET.exec(line);
    if (wp?.[1] && wp[2] && wp[3]) {
      assets.push({ name: wp[1], sizeKB: toKB(Number(wp[2]), wp[3]) });
      continue;
    }
    const es = ESBUILD_ASSET.exec(line);
    if (es?.[1] && es[2] && es[3] && /[./]/.test(es[1])) {
      assets.push({ name: es[1], sizeKB: toKB(Number(es[2]), es[3]) });
    }
  }
  return assets;
}

function parseWarnings(lines: readonly string[]): string[] {
  const warnings: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    // vite/rollup `(!) …` warnings; the `- …` advice lines after a chunk-size warning are boilerplate.
    const bang = /^\(!\)\s*(.+?)\s*$/.exec(line)?.[1];
    if (bang) {
      warnings.push(
        /larger than [\d.]+ kB/i.test(bang)
          ? `chunk-size: ${bang.replace(/\s*Consider:\s*$/, '').replace(/\.$/, '')}`
          : clip(bang, 160),
      );
      continue;
    }
    const esbuild = /^▲ \[WARNING\]\s*(.+?)\s*$/.exec(line)?.[1];
    if (esbuild) {
      const loc = /^\s+(\S+:\d+:\d+):/.exec(lines[i + 2] ?? '')?.[1];
      warnings.push(loc ? `${clip(esbuild, 140)} (${loc})` : clip(esbuild, 160));
      continue;
    }
    const webpack = /^WARNING in\s+(.+?)\s*$/.exec(line)?.[1];
    if (webpack) {
      const detail = (lines[i + 1] ?? '').trim();
      warnings.push(detail ? `${webpack}: ${clip(detail, 120)}` : webpack);
      continue;
    }
    const next = /^\s*⚠\s*(.+?)\s*$/.exec(line)?.[1];
    if (next) warnings.push(clip(next, 160));
  }
  return warnings;
}

/** Lines from `start` until a stack frame, a blank-blank break, or `max` lines. */
function blockUntil(lines: readonly string[], start: number, max: number): string[] {
  const out: string[] = [];
  for (let i = start; i < lines.length && out.length < max; i++) {
    const line = lines[i] ?? '';
    if (/^\s+at\s/.test(line)) break;
    if (line.trim() === '' && (lines[i + 1] ?? '').trim() === '') break;
    out.push(line.replace(/\s+$/, ''));
  }
  while (out.length > 0 && (out.at(-1) ?? '').trim() === '') out.pop();
  return out;
}

function parseErrors(lines: readonly string[], tool: Tool): { blocks: string[]; total?: number } {
  const blocks: string[] = [];
  let total: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (tool === 'vite' || tool === 'rollup') {
      if (line.startsWith('error during build:')) {
        const block = blockUntil(lines, i + 1, 7);
        // Rollup repeats the location as an absolute `file:` line; the first line already
        // names the file (relative), so the absolute echo is pure cost.
        const first = block[0] ?? '';
        blocks.push(
          block
            .filter((l) => {
              const file = /^file:\s*(\S+?)(?::\d+:\d+)?$/.exec(l.trim())?.[1];
              if (!file) return true;
              const base = file.split('/').at(-1) ?? file;
              return !first.includes(base);
            })
            .join('\n'),
        );
      }
      continue;
    }
    if (tool === 'esbuild') {
      if (line.startsWith('✘ [ERROR]')) {
        blocks.push(blockUntil(lines, i, 5).join('\n'));
      }
      const shown = /^(\d+) of (\d+) errors shown/.exec(line);
      if (shown?.[2]) total = Number(shown[2]);
      const count = /^(\d+) errors?$/.exec(line.trim());
      if (count?.[1]) total = Number(count[1]);
      continue;
    }
    if (tool === 'webpack') {
      if (line.startsWith('ERROR in ')) blocks.push(blockUntil(lines, i, 6).join('\n'));
      continue;
    }
    // tool === 'next' (the only kind left)
    if (line.includes('Failed to compile')) {
      const body = blockUntil(lines, i + 1, 8).filter((l) => l.trim() !== '');
      if (body.length > 0) blocks.push(body.join('\n'));
    }
  }
  return { blocks, ...(total !== undefined ? { total } : {}) };
}

const NEXT_ROUTE =
  /^[┌├└]?\s*([○●λƒ◐])\s+(\/\S*)\s+([\d.]+\s*(?:kB|MB|B))\s+([\d.]+\s*(?:kB|MB|B))/;

function parseRoutes(lines: readonly string[]): { routes: Route[]; shared?: string } {
  const routes: Route[] = [];
  let shared: string | undefined;
  for (const line of lines) {
    const m = NEXT_ROUTE.exec(line.trim());
    if (m?.[1] && m[2] && m[3] && m[4]) {
      routes.push({ marker: m[1], path: m[2], size: m[3], firstLoad: m[4] });
      continue;
    }
    const s = /First Load JS shared by all\s+([\d.]+\s*(?:kB|MB|B))/.exec(line)?.[1];
    if (s) shared = s;
  }
  return { routes, ...(shared ? { shared } : {}) };
}

function detectTool(lines: readonly string[], text: string): Tool | undefined {
  const has = (re: RegExp): boolean => re.test(text);
  const viteBanner = has(/\bvite v[\d.]+/);
  const viteBuilt = has(/✓ built in|Build failed in/);
  const viteModules = has(/✓ \d+ modules transformed/);
  if (viteBanner && (viteBuilt || viteModules)) return 'vite';

  const nextBanner = has(/▲ Next\.js|Creating an optimized production build/);
  const nextRoutes = has(/Route \(app\)|First Load JS/);
  const nextCompiled = has(/✓ Compiled successfully|Failed to compile/);
  if ((nextBanner && (nextRoutes || nextCompiled)) || nextRoutes) return 'next';

  const wpCompiled = has(/compiled (?:successfully|with \d+ warnings?)/);
  const wpBanner = has(/\bwebpack [\d.]+/);
  const wpAssets = lines.some((l) => WEBPACK_ASSET.test(l));
  const wpErrors = has(/^ERROR in\s/m);
  if ((wpBanner || wpCompiled) && (wpAssets || wpErrors || wpCompiled)) return 'webpack';

  const esDone = has(/⚡ Done in/);
  const esErrors = (text.match(/^✘ \[ERROR\]/gm) ?? []).length;
  const esAssets = lines.some(
    (l) => ESBUILD_ASSET.test(l) && /[./]/.test(l.trim().split(/\s+/)[0] ?? ''),
  );
  if ((esDone && esAssets) || esErrors >= 2 || (esErrors >= 1 && text.length >= 600))
    return 'esbuild';

  const rollupCreated = has(/^created .+? in [\d.]+m?s/m);
  const rollupArrow = has(/^\S+ → \S+/m);
  if (rollupCreated && rollupArrow) return 'rollup';

  return undefined;
}

function parseBuild(tool: Tool, lines: readonly string[], text: string): BuildInfo {
  const { blocks, total } = parseErrors(lines, tool);
  const { routes, shared } = tool === 'next' ? parseRoutes(lines) : { routes: [] as Route[] };
  const outputs =
    tool === 'rollup'
      ? lines
          .map((l) => /^created (.+?) in ([\d.]+m?s)/.exec(l))
          .filter((m): m is RegExpExecArray => m !== null)
          .map((m) => `${m[1]} in ${m[2]}`)
      : [];

  let duration: string | undefined;
  let ok: boolean;
  if (tool === 'vite') {
    duration =
      /✓ built in ([\d.]+m?s)/.exec(text)?.[1] ?? /Build failed in ([\d.]+m?s)/.exec(text)?.[1];
    ok = text.includes('✓ built in') && blocks.length === 0;
  } else if (tool === 'webpack') {
    duration = /compiled [^\n]*? in ([\d.]+ ?m?s)/.exec(text)?.[1];
    ok = /compiled (?:successfully|with \d+ warnings?)/.test(text) && blocks.length === 0;
  } else if (tool === 'next') {
    duration = /✓ Compiled successfully in ([\d.]+m?s)/.exec(text)?.[1];
    ok = !text.includes('Failed to compile') && blocks.length === 0;
  } else if (tool === 'esbuild') {
    duration = /⚡ Done in ([\d.]+m?s)/.exec(text)?.[1];
    ok = blocks.length === 0 && text.includes('⚡ Done in');
  } else {
    ok = blocks.length === 0 && outputs.length > 0;
  }

  const modules = /✓ (\d+) modules transformed/.exec(text)?.[1];
  return {
    tool,
    ok,
    ...(duration ? { duration } : {}),
    ...(modules ? { modules: Number(modules) } : {}),
    assets: parseAssets(lines),
    warnings: parseWarnings(lines),
    errors: blocks,
    ...(total !== undefined ? { errorTotal: total } : {}),
    routes,
    ...(shared ? { sharedFirstLoad: shared } : {}),
    outputs,
  };
}

function header(info: BuildInfo): string {
  const name = info.tool === 'next' ? 'next' : info.tool;
  const parts: string[] = [];
  if (info.ok) {
    parts.push(`${name} build: OK${info.duration ? ` in ${info.duration}` : ''}`);
    if (info.modules !== undefined) parts.push(`${String(info.modules)} modules`);
    if (info.assets.length > 0) {
      const totalKB = info.assets.reduce((sum, a) => sum + a.sizeKB, 0);
      const gzipKB = info.assets.reduce((sum, a) => sum + (a.gzipKB ?? 0), 0);
      const hasGzip = info.assets.some((a) => a.gzipKB !== undefined);
      parts.push(
        `${String(info.assets.length)} assets, total ${fmtKB(totalKB)}${hasGzip ? ` (gzip ${fmtKB(gzipKB)})` : ''}`,
      );
    }
    if (info.routes.length > 0) {
      parts.push(
        `${String(info.routes.length)} routes${info.sharedFirstLoad ? `, shared First Load JS ${info.sharedFirstLoad}` : ''}`,
      );
    }
    if (info.outputs.length > 0) parts.push(`created ${info.outputs.join(', ')}`);
  } else {
    const deduped = dedupeErrors(info.errors);
    const count = info.errorTotal ?? deduped.reduce((sum, [, n]) => sum + n, 0);
    parts.push(
      `${name} build: FAILED${info.duration ? ` in ${info.duration}` : ''}${count > 0 ? ` — ${String(count)} error${count === 1 ? '' : 's'}` : ''}`,
    );
    // With several error kinds the header leads with the first; a single error is shown
    // verbatim right below, so repeating it here would only cost chars.
    const first = deduped.length > 1 ? deduped[0]?.[0].split('\n')[0] : undefined;
    if (first) parts.push(clip(first.replace(/^✘ \[ERROR\]\s*/, ''), 160));
  }
  return parts.join(' — ');
}

function render(info: BuildInfo, logId: string): string {
  const sections: string[] = [header(info)];

  if (info.errors.length > 0) {
    const deduped = dedupeErrors(info.errors);
    const shown: string[] = [];
    let used = 0;
    for (const [block, count] of deduped.slice(0, MAX_ERROR_BLOCKS)) {
      const text = count > 1 ? `${block}\n(×${String(count)} like this)` : block;
      if (used + text.length > MAX_ERROR_CHARS && shown.length > 0) break;
      shown.push(clip(text, MAX_ERROR_CHARS));
      used += text.length;
    }
    const omitted = deduped.length - shown.length;
    sections.push(
      ['errors:', ...shown, ...(omitted > 0 ? [`… ${String(omitted)} more error kinds`] : [])].join(
        '\n',
      ),
    );
  }

  if (info.warnings.length > 0) {
    const deduped = dedupe(info.warnings);
    const shown = deduped
      .slice(0, MAX_WARNINGS)
      .map(([text, count]) => `- ${text}${count > 1 ? ` ×${String(count)}` : ''}`);
    const omitted = deduped.length - shown.length;
    sections.push(
      ['warnings:', ...shown, ...(omitted > 0 ? [`… ${String(omitted)} more warnings`] : [])].join(
        '\n',
      ),
    );
  }

  if (info.routes.length > 0) {
    const shown = info.routes
      .slice(0, MAX_ROUTES_SHOWN)
      .map((r) => `${r.marker} ${r.path} ${r.size} / ${r.firstLoad}`);
    const omitted = info.routes.length - shown.length;
    sections.push(
      [
        'routes (size / First Load JS):',
        ...shown,
        ...(omitted > 0 ? [`… +${String(omitted)} more routes`] : []),
      ].join('\n'),
    );
  }

  // On failure the asset table is noise unless the build emitted a lot before dying.
  if (info.assets.length > 0 && (info.ok || info.assets.length >= 6)) {
    const sorted = [...info.assets].sort((a, b) => b.sizeKB - a.sizeKB);
    const shown = sorted
      .slice(0, MAX_ASSETS_SHOWN)
      .map(
        (a) =>
          `- ${a.name} ${fmtKB(a.sizeKB)}${a.gzipKB !== undefined ? ` (gzip ${fmtKB(a.gzipKB)})` : ''}`,
      );
    const omitted = sorted.length - shown.length;
    sections.push(
      [
        'largest assets:',
        ...shown,
        ...(omitted > 0 ? [`… +${String(omitted)} more assets`] : []),
      ].join('\n'),
    );
  }

  sections.push(`read_log id="${logId}"`);
  let text = sections.join('\n');
  if (text.length <= MAX_DIGEST_CHARS) return text;
  // Shed asset/route detail before touching the header or errors.
  const keep = sections.filter((s) => !s.startsWith('largest assets:'));
  text = keep.join('\n');
  if (text.length <= MAX_DIGEST_CHARS) return text;
  const cut = text.slice(0, MAX_DIGEST_CHARS - 1);
  return cut.includes(`read_log id="${logId}"`)
    ? `${cut}…`
    : `${header(info)}\nread_log id="${logId}"\n…`;
}

/**
 * Bundler build digest (≤ 1500 chars) plus the read_log id, or undefined when the output is
 * not a recognizable bundler build (test runs, diffs, pure tsc, installs). Callers then use
 * the generic trim. Presentation only — exit codes are untouched.
 */
export function buildDigest(command: string, output: string, logId: string): string | undefined {
  // Test runs belong to the test digest even when they embed build output; testSummary
  // covers the common runners, the command check covers the rest.
  if (/(^|\s)(vitest|jest|pytest)(\s|$)|cargo test|go test|\bnpm (run )?test\b/.test(command))
    return undefined;
  if (output.startsWith('diff --git')) return undefined;
  if (testSummary(output) !== undefined) return undefined;
  const lines = cleanLines(output).filter((l) => !PROGRESS_LINE.test(l));
  const text = lines.join('\n');
  const tool = detectTool(lines, text);
  if (!tool) return undefined;
  const info = parseBuild(tool, lines, text);
  if (
    info.assets.length === 0 &&
    info.errors.length === 0 &&
    info.routes.length === 0 &&
    info.outputs.length === 0
  )
    return undefined;
  const digest = render(info, logId);
  // A digest that does not shrink the output is pure overhead; the generic trim wins there.
  return digest.length < output.length ? digest : undefined;
}
