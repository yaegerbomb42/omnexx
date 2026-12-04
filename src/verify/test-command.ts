const ENV = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const BIN = String.raw`(?:npx\s+|bunx\s+|pnpm\s+(?:exec\s+)?|yarn(?:\s+dlx)?\s+)?(?:\S*/)?`;
const VITEST = new RegExp(String.raw`^${ENV}${BIN}vitest(?:\.m?js)?(?:\s|$)`);
const JEST = new RegExp(String.raw`^${ENV}${BIN}jest(?:\.m?js)?(?:\s|$)`);
const PYTEST = new RegExp(
  String.raw`^${ENV}(?:(?:uv\s+run|poetry\s+run|pipenv\s+run)\s+)?(?:python3?\s+-m\s+)?(?:\S*/)?pytest(?:\s|$)`,
);
const GO_TEST = new RegExp(String.raw`^${ENV}go\s+test(?:\s|$)`);
const CARGO_TEST = new RegExp(String.raw`^${ENV}cargo\s+test(?:\s|$)`);
const NPM_TEST =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm\s+t|(?:(?:npm|pnpm|yarn)(?:\s+run)?|bun(?:\s+run)?)\s+test(?:[:.-][\w.-]+)?)(?:\s|$)/;

/** `&&`, pipes, and `;` hide which half failed. Redirections (`2>&1`) stay one command. */
const COMPOUND = /&&|\|\||[;\n]|`|\$\(|(?:^|[^>])\||(?:^|[^>&])&(?!&)/;

export type TestCommandKind = 'vitest' | 'jest' | 'pytest' | 'go' | 'cargo' | 'script';

function unquoted(command: string): string {
  return command.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '""');
}

/** Which runner this command is, or a package-manager `test` script. Compound commands are neither. */
export function testCommandKind(command: string): TestCommandKind | undefined {
  const flat = command.trim().replace(/[ \t]+/g, ' ');
  if (!flat || COMPOUND.test(unquoted(flat))) return undefined;
  if (VITEST.test(flat)) return 'vitest';
  if (JEST.test(flat)) return 'jest';
  if (PYTEST.test(flat)) return 'pytest';
  if (GO_TEST.test(flat)) return 'go';
  if (CARGO_TEST.test(flat)) return 'cargo';
  if (NPM_TEST.test(flat)) return 'script';
  return undefined;
}

/** Whether `command` is a single recognized test run (the digest/guard notion of a test gate). */
export function isTestCommand(command: string): boolean {
  return testCommandKind(command) !== undefined;
}
