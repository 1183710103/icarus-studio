import { build } from 'esbuild';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// Bundle test/ivdbg-suite.ts (which imports the TypeScript client) and run it.
const output = '.test-output/ivdbg-suite.mjs';
try {
  await build({
    entryPoints: ['test/ivdbg-suite.ts'],
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
  });
  await import(pathToFileURL(resolve(output)).href);
} finally {
  await rm(output, { force: true });
}
