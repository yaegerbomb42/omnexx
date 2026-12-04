import { testSummary } from './output-summary.js';

/**
 * Package-manager log digest for a bash install command. `foldOutputNoise` already collapses
 * package-manager runs, but it throws the signal away with the noise: the `added N packages`
 * totals, the audit summary, and every deprecated package name are folded into a bare count.
 * This digest keeps exactly what the model acts on — error blocks verbatim (deduped), warnings
 * deduped with deprecated packages named, install totals, the audit line — and drops progress,
 * funding, and notice spam. Full output stays in read_log. Presentation only: exit codes and
 * isError are untouched.
 */

const MAX_DIGEST_CHARS = 1200;
const MAX_ERROR_CHARS = 600;
const MIN_RAW_CHARS = 300;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');
/** pnpm pads WARN/ERR tags with thin spaces; normalize all unicode spaces for matching. */
const UNICODE_SPACE = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

type Pm = 'npm' | 'pnpm' | 'yarn' | 'yarn-berry';

interface Section {
  /** Lower sheds first when the digest runs over budget. */
  priority: number;
  text: string;
}

function cleanLines(output: string): string[] {
  return output
    .replace(ANSI, '')
    .replace(UNICODE_SPACE, ' ')
    .split('\n')
    .map((l) => {
      const frames = l.split('\r').filter((f) => f.length > 0);
      // pnpm pads tags with leading thin spaces; indentation carries no digest signal.
      return (frames.at(-1) ?? '').trim();
    });
}

function clip(text: string, max = 160): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** Exact repeats collapse to one line with a ×N suffix; order of first appearance wins. */
function dedupe(lines: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const l of lines) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts.entries()].map(([l, n]) => (n > 1 ? `${l} ×${String(n)}` : l));
}

function packages(n: string): string {
  return `${n} package${n === '1' ? '' : 's'}`;
}

const NPM_MARKERS: readonly RegExp[] = [
  /^npm (?:warn|error|notice|WARN|ERR!)\b/m,
  /\b(?:added|removed|changed|audited) \d+ packages?\b/,
  /\d+ packages? are looking for funding/,
  /\bfound \d+ vulnerabilities\b|\d+ vulnerabilities \(/,
];
const PNPM_MARKERS: readonly RegExp[] = [
  /^Progress: resolved \d+/m,
  /^Packages: [+-]\d+/m,
  /Done in [\d.]+s using pnpm/,
  /^WARN\s+(?:deprecated|\d+ deprecated|Issues with peer)/m,
];
const YARN_MARKERS: readonly RegExp[] = [
  /^yarn (?:install|add|remove|upgrade) v[\d.]+/m,
  /^\[\d+\/\d+\] (?:Resolving|Fetching|Linking|Building)/m,
  /^success Saved (?:lockfile|\d+ new)/m,
  /^Done in [\d.]+s\.$/m,
];
const BERRY_MARKERS: readonly RegExp[] = [/➤ YN\d{4}:/, /➤ YN0000:.*(?:Done|Completed) in/];

function markerCount(markers: readonly RegExp[], text: string): number {
  return markers.filter((re) => re.test(text)).length;
}

/** Which package manager shaped this output, or undefined when it is not PM output. */
function detectPm(text: string): Pm | undefined {
  if (/^npm error code \S+|^npm ERR! code \S+/m.test(text)) return 'npm';
  if (/\bERR_PNPM_\w+/.test(text)) return 'pnpm';
  if (markerCount(BERRY_MARKERS, text) >= 1 && /➤ YN\d{4}:/.test(text)) return 'yarn-berry';
  const scored: [Pm, number][] = [
    ['npm', markerCount(NPM_MARKERS, text)],
    ['pnpm', markerCount(PNPM_MARKERS, text)],
    ['yarn', markerCount(YARN_MARKERS, text)],
  ];
  scored.sort((a, b) => b[1] - a[1]);
  const [pm, count] = scored[0] ?? ['npm', 0];
  return count >= 2 ? pm : undefined;
}

function deprecatedLine(names: readonly string[], count: number): string {
  const shown = names.slice(0, 6);
  const more = names.length - shown.length;
  const list = `${shown.join(', ')}${more > 0 ? `, … +${String(more)} more` : ''}`;
  return `deprecated: ${String(count)} package${count === 1 ? '' : 's'} (${list})`;
}

const DEPRECATED_NAME = /deprecated ((?:@[\w.-]+\/)?[\w.-]+)@/;

function auditLine(text: string): string | undefined {
  const detailed = /(\d+) vulnerabilities? \(([^)]+)\)/.exec(text);
  const plain = /found (\d+) vulnerabilities/.exec(text);
  const n = detailed?.[1] ?? plain?.[1];
  if (n === undefined) return undefined;
  const detail = detailed ? ` (${detailed[2]})` : '';
  const fix = n !== '0' && text.includes('npm audit fix') ? '; run `npm audit fix`' : '';
  return `audit: ${n} vulnerabilit${n === '1' ? 'y' : 'ies'}${detail}${fix}`;
}

function npmDigest(lines: readonly string[], text: string): Section[] | undefined {
  const errorBodies: string[] = [];
  const warnBodies: string[] = [];
  for (const line of lines) {
    const err = /^npm (?:error|ERR!)\s?(.*)$/.exec(line)?.[1];
    if (err !== undefined) errorBodies.push(err);
    const warn = /^npm (?:warn|WARN)\s?(.*)$/.exec(line)?.[1];
    if (warn !== undefined) warnBodies.push(warn);
  }
  const code = /^npm (?:error|ERR!) code (\S+)/m.exec(text)?.[1];
  const failed = code !== undefined || errorBodies.length > 0;

  const totals: string[] = [];
  for (const verb of ['added', 'removed', 'changed', 'audited'] as const) {
    const n = new RegExp(`\\b${verb} (\\d+) packages?\\b`).exec(text)?.[1];
    if (n !== undefined) totals.push(`${verb} ${packages(n)}`);
  }
  const duration = /\bin ([\d.]+(?:ms|s|m))\b/.exec(text)?.[1];
  const audit = auditLine(text);
  const auditOnly = !failed && totals.length === 0 && audit !== undefined;
  if (!failed && totals.length === 0 && !auditOnly && !/\bup to date\b/.test(text)) return undefined;

  const header = failed
    ? `npm install: FAILED${code ? ` (${code})` : ''}`
    : auditOnly
      ? `npm audit: ${audit.replace(/^audit: /, '')}`
      : `npm install: OK — ${[
          /\bup to date\b/.test(text) ? 'up to date' : '',
          ...totals,
        ]
          .filter(Boolean)
          .join(', ')}${duration ? ` in ${duration}` : ''}`;

  const sections: Section[] = [{ priority: 100, text: header }];

  if (failed) {
    const meaningful = errorBodies.filter(
      (b) =>
        b.trim() !== '' &&
        !/^code \S+$/.test(b) &&
        !/^\d{3}$/.test(b.trim()) &&
        !/^\d{3} (?:Note that|tarball,)/.test(b) &&
        !b.startsWith("A complete log of this run") &&
        !b.startsWith("For a full report see:") &&
        !/^\/\S*\.npm\/_logs\//.test(b),
    );
    let rendered: string[];
    if (code === 'ERESOLVE' || meaningful.some((b) => b.includes('Could not resolve dependency'))) {
      const peers = meaningful.filter((b) => /^peer .+ from /.test(b));
      rendered = [
        ...meaningful.filter(
          (b) =>
            b.startsWith("While resolving:") ||
            b.startsWith("Found:") ||
            b.includes('Could not resolve dependency'),
        ),
        ...peers.slice(0, 3).map((b) => `  ${b}`),
        ...(peers.length > 3 ? [`  … ${String(peers.length - 3)} more peer conflicts in log`] : []),
        ...meaningful.filter((b) => b.startsWith("Fix the upstream")).slice(0, 1),
      ];
      const elided = meaningful.length - rendered.length;
      if (elided > 0) rendered.push(`… ${String(elided)} tree lines in log`);
    } else {
      rendered = dedupe(meaningful).slice(0, 6);
    }
    let errorText = rendered.map((l) => clip(l, 200)).join('\n');
    if (errorText.length > MAX_ERROR_CHARS)
      errorText = `${errorText.slice(0, MAX_ERROR_CHARS - 1)}…`;
    if (errorText) sections.push({ priority: 90, text: errorText });

    // A failing lifecycle script prints its own errors above the npm error block; keep a few.
    const foreign = dedupe(
      lines.filter(
        (l) =>
          !/^npm (?:error|ERR!|warn|WARN|notice)\b/.test(l) &&
          /\b(?:error|failed|exception)\b/i.test(l) &&
          !/^\d+ packages? are looking for funding/.test(l),
      ),
    ).slice(0, 4);
    if (foreign.length > 0)
      sections.push({
        priority: 70,
        text: `script errors:\n${foreign.map((l) => `  ${clip(l, 200)}`).join('\n')}`,
      });
  }

  const deprecatedNames: string[] = [];
  const deprecatedLines: string[] = [];
  const otherWarnGroups: string[][] = [];
  let group: string[] = [];
  let groupTag = '';
  const flushGroup = (): void => {
    if (group.length > 0) otherWarnGroups.push(group);
    group = [];
    groupTag = '';
  };
  for (const body of warnBodies) {
    const name = DEPRECATED_NAME.exec(body)?.[1];
    if (name) {
      deprecatedLines.push(body);
      if (!deprecatedNames.includes(name)) deprecatedNames.push(name);
      continue;
    }
    const tag = /^(\S+)/.exec(body)?.[1] ?? '';
    if (tag !== groupTag) flushGroup();
    groupTag = tag;
    group.push(body);
  }
  flushGroup();

  if (deprecatedLines.length > 2) {
    sections.push({ priority: 60, text: deprecatedLine(deprecatedNames, deprecatedLines.length) });
  } else if (deprecatedLines.length > 0) {
    sections.push({
      priority: 60,
      text: deprecatedLines.map((l) => `warn: ${clip(l)}`).join('\n'),
    });
  }
  const warnings = otherWarnGroups.slice(0, 5).map((g) => {
    const first = (g[0] ?? '').replace(/\s*\{$/, '');
    const detailOf = (key: string): string | undefined => {
      const line = g.find((l) => l.includes(`${key}:`));
      return line ? line.slice(line.indexOf(`${key}:`)).replace(/,$/, '') : undefined;
    };
    const detail = [detailOf('required'), detailOf('current')].filter(Boolean).join(' ');
    return `warn: ${clip(detail ? `${first} — ${detail}` : first)}`;
  });
  if (warnings.length > 0)
    sections.push({
      priority: 50,
      text: [
        ...dedupe(warnings),
        ...(otherWarnGroups.length > 5
          ? [`… ${String(otherWarnGroups.length - 5)} more warnings in log`]
          : []),
      ].join('\n'),
    });

  if (audit && !auditOnly) sections.push({ priority: 80, text: audit });
  return sections;
}

function pnpmDigest(lines: readonly string[], text: string): Section[] | undefined {
  const code = /\b(ERR_PNPM_\w+)/.exec(text)?.[1];
  const packagesLine = /^Packages: ([+-]\d+(?: [+-]\d+)?)/m.exec(text)?.[1];
  const duration = /Done in ([\d.]+s) using pnpm/.exec(text)?.[1];
  const failed = code !== undefined;
  if (!failed && !packagesLine && !duration) return undefined;

  const totals: string[] = [];
  if (packagesLine) {
    for (const part of packagesLine.split(' ')) {
      const n = part.slice(1);
      totals.push(`${part.startsWith('+') ? 'added' : 'removed'} ${packages(n)}`);
    }
  } else {
    const added = /added (\d+), done/.exec(text)?.[1];
    if (added !== undefined) totals.push(`added ${packages(added)}`);
  }
  const header = failed
    ? `pnpm install: FAILED (${code})`
    : `pnpm install: OK — ${totals.join(', ')}${duration ? ` in ${duration}` : ''}`;
  const sections: Section[] = [{ priority: 100, text: header }];

  if (failed) {
    const idx = lines.findIndex((l) => l.includes(code));
    const block: string[] = [];
    // The explanation follows after blank lines; scan past them, stop at new PM activity.
    for (let i = idx; i >= 0 && i < lines.length && i < idx + 10 && block.length < 4; i++) {
      const line = lines[i] ?? '';
      if (i > idx && /^Progress:|^WARN\s/.test(line)) break;
      if (line.trim() !== '')
        block.push(
          clip(
            line.replace(
              /(direct dependency of )\/\S+/,
              (_m, pre: string) => `${pre}this project`,
            ),
            200,
          ),
        );
    }
    if (block.length > 0) sections.push({ priority: 90, text: block.join('\n') });
  }

  const deprecatedNames: string[] = [];
  let deprecatedCount = 0;
  const warnings: string[] = [];
  for (const line of lines) {
    const warn = /^WARN\s+(.*)$/.exec(line)?.[1];
    if (warn === undefined) continue;
    const sub = /^(\d+) deprecated subdependencies found: (.+)$/.exec(warn);
    if (sub) {
      deprecatedCount += Number(sub[1]);
      for (const entry of (sub[2] ?? '').split(', ')) {
        const name = DEPRECATED_NAME.exec(`deprecated ${entry}`)?.[1] ?? entry.split('@')[0];
        if (name && !deprecatedNames.includes(name)) deprecatedNames.push(name);
      }
      continue;
    }
    const name = DEPRECATED_NAME.exec(warn)?.[1];
    if (name) {
      deprecatedCount += 1;
      if (!deprecatedNames.includes(name)) deprecatedNames.push(name);
      continue;
    }
    warnings.push(warn);
  }
  const peers = lines.filter((l) => l.includes('✕ unmet peer')).slice(0, 3);
  if (deprecatedCount > 0)
    sections.push({ priority: 60, text: deprecatedLine(deprecatedNames, deprecatedCount) });
  const warnLines = [...dedupe(warnings).slice(0, 5), ...peers.map((l) => clip(l))];
  if (warnLines.length > 0)
    sections.push({ priority: 50, text: warnLines.map((l) => `warn: ${clip(l)}`).join('\n') });

  const direct: string[] = [];
  let inDeps = false;
  for (const line of lines) {
    if (/^(?:dev)?dependencies:$/.test(line)) inDeps = true;
    else if (inDeps && line.trim() === '') inDeps = false;
    else if (inDeps) {
      const m = /^\+ (\S+) (\S+)/.exec(line);
      if (m) direct.push(`${m[1]}@${m[2]}`);
    }
  }
  if (direct.length > 0)
    sections.push({
      priority: 40,
      text: `direct: ${direct.slice(0, 8).join(', ')}${direct.length > 8 ? `, … +${String(direct.length - 8)} more` : ''}`,
    });
  return sections;
}

function yarnDigest(lines: readonly string[], text: string): Section[] | undefined {
  const verb = /^yarn (install|add|remove|upgrade) v[\d.]+/m.exec(text)?.[1] ?? 'install';
  const errorLines = lines.filter((l) => l.startsWith("error "));
  const duration = /^Done in ([\d.]+s)\./m.exec(text)?.[1];
  const saved = /success Saved (\d+) new dependencies/.exec(text)?.[1];
  const failed = errorLines.length > 0;
  if (!failed && !duration && !saved) return undefined;

  const header = failed
    ? `yarn ${verb}: FAILED`
    : `yarn ${verb}: OK${saved ? ` — saved ${packages(saved)}` : ''}${duration ? ` in ${duration}` : ''}`;
  const sections: Section[] = [{ priority: 100, text: header }];

  if (failed)
    sections.push({
      priority: 90,
      text: dedupe(errorLines.map((l) => clip(l.replace(/^error /, ''), 200)))
        .slice(0, 3)
        .join('\n'),
    });

  const retries = lines.filter((l) => l.includes('Retrying...')).length;
  const warnings = dedupe(
    lines
      .map((l) => /^warning (.*)$/.exec(l)?.[1])
      .filter((w): w is string => w !== undefined),
  ).slice(0, 5);
  const warnText = [
    ...(retries >= 2 ? [`network trouble: retried ${String(retries)}x`] : []),
    ...warnings.map((w) => `warn: ${clip(w)}`),
  ];
  if (warnText.length > 0) sections.push({ priority: 50, text: warnText.join('\n') });

  const direct: string[] = [];
  let inDirect = false;
  for (const line of lines) {
    if (line.startsWith("info Direct dependencies")) inDirect = true;
    else if (inDirect && line.startsWith("info ")) inDirect = false;
    else if (inDirect) {
      const m = /[├└]─ ((?:@[\w.-]+\/)?[\w.-]+)@(\S+)/.exec(line);
      if (m) direct.push(`${m[1]}@${m[2]}`);
    }
  }
  if (direct.length > 0)
    sections.push({
      priority: 40,
      text: `direct: ${direct.slice(0, 8).join(', ')}${direct.length > 8 ? `, … +${String(direct.length - 8)} more` : ''}`,
    });
  return sections;
}

function yarnBerryDigest(lines: readonly string[], text: string): Section[] | undefined {
  const entries = lines
    .map((l) => /➤ YN(\d{4}): (.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null);
  if (entries.length === 0) return undefined;
  const problems = entries.filter((m) => m[1] !== '0000');
  const duration = /(?:Done|Completed) in ([\d.]+s(?: \d+ms)?)/.exec(text)?.[1];
  const failed = problems.some((m) => m[1] === '0001') || text.includes('with errors');
  const header = failed
    ? 'yarn install: FAILED'
    : `yarn install: OK${duration ? ` — done in ${duration}` : ''}`;
  const sections: Section[] = [{ priority: 100, text: header }];
  const rendered = dedupe(
    problems.map((m) => clip((m[2] ?? '').replace(/^│\s*/, ''), 200)),
  ).slice(0, 5);
  if (rendered.length > 0)
    sections.push({ priority: failed ? 90 : 50, text: rendered.join('\n') });
  return sections;
}

const DIGESTERS: Record<Pm, (lines: readonly string[], text: string) => Section[] | undefined> = {
  npm: npmDigest,
  pnpm: pnpmDigest,
  yarn: yarnDigest,
  'yarn-berry': yarnBerryDigest,
};

function render(sections: readonly Section[], logId: string): string {
  const kept = [...sections].sort((a, b) => b.priority - a.priority);
  const assemble = (list: readonly Section[]): string =>
    [...list]
      .sort((a, b) => sections.indexOf(a) - sections.indexOf(b))
      .map((s) => s.text)
      .join('\n');
  let text = assemble(kept);
  while (text.length > MAX_DIGEST_CHARS && kept.length > 1) {
    kept.pop();
    text = assemble(kept);
  }
  const footer = `\nread_log id="${logId}"`;
  if (text.length + footer.length > MAX_DIGEST_CHARS)
    text = `${text.slice(0, MAX_DIGEST_CHARS - footer.length - 1)}…`;
  return `${text}${footer}`;
}

/**
 * Package-manager digest (≤ 1200 chars) plus the read_log id, or undefined when the output is
 * not package-manager shaped, is a test run (testDigest owns those, including compound
 * install+test commands), or is too small to be worth digesting. Callers then use trimOutput.
 */
export function installDigest(output: string, logId: string): string | undefined {
  if (output.length < MIN_RAW_CHARS) return undefined;
  const lines = cleanLines(output);
  const text = lines.join('\n');
  const pm = detectPm(text);
  if (!pm) return undefined;
  if (testSummary(text)) return undefined;
  const sections = DIGESTERS[pm](lines, text);
  if (!sections || sections.length === 0) return undefined;
  return render(sections, logId);
}
