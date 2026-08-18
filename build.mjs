import { build } from 'esbuild';
import { chmodSync, mkdirSync } from 'node:fs';

mkdirSync('dist', { recursive: true });

/**
 * Node can run the TypeScript sources directly via type stripping, so bundling is
 * only about distribution: one file per entry point, no dependency on the consumer
 * having a TS-aware Node.
 *
 * sqlite-vec, mongodb and @huggingface/transformers stay external — they carry
 * native binaries and platform-specific optional dependencies that a bundler
 * cannot inline correctly.
 */
const EXTERNAL = ['sqlite-vec', 'mongodb', '@huggingface/transformers', '@modelcontextprotocol/sdk', 'zod'];

// The CLI, MCP server and hook entrypoints already carry a shebang in source, so
// esbuild must not add its own — two shebangs is a syntax error on line 2.
const entries = [
  ['src/cli.ts', 'dist/cli.js', true],
  ['src/mcp/server.ts', 'dist/mcp.js', true],
  ['src/worker/server.ts', 'dist/worker.js', false],
  ['src/hooks/dispatch.ts', 'dist/hooks.js', true],
];

for (const [entry, outfile, executable] of entries) {
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: EXTERNAL,
    logLevel: 'warning',
  });
  if (executable) chmodSync(outfile, 0o755);
}
console.log('built dist/');
