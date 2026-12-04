import { processIO } from './io.js';
import { runCli } from './program.js';

const exitCode = await runCli(process.argv.slice(2), processIO());
process.exitCode = exitCode;
if (process.argv.some((a) => a === '-p' || a === '--print')) process.exit(exitCode);
