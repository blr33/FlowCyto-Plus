#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT_ERROR, runCli } from './commands.js';

export * from './commands.js';
export * from './agent-configs.js';
export * from './png.js';

function resolveRealPathSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const isDirectMain =
  Boolean(process.argv[1]) &&
  resolveRealPathSafe(process.argv[1]) === resolveRealPathSafe(fileURLToPath(import.meta.url));

if (isDirectMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err) => {
      const code = err instanceof CliError ? err.exitCode : EXIT_ERROR;
      const msg = err instanceof Error ? err.message : String(err);
      if (process.argv.includes('--json')) {
        process.stdout.write(JSON.stringify({ error: msg, exitCode: code }, null, 2) + '\n');
      } else {
        process.stderr.write(`flowcyto error: ${msg}\n`);
      }
      process.exit(code);
    });
}
