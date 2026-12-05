#!/usr/bin/env node
// Slice 8 Finding 6: builds the real client (client/vite.config.ts) on React's development
// build, unminified, with the nested-update patch, into the directory given. Mount it as the
// meet-signal STATIC_DIR of a local test stack only; never deploy it.
// Usage: node scripts/slice8/burst/build-dev.mjs <outDir> [traceFrom=8]
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REACT_DOM_DEV, patchReactDom } from './nested-patch.mjs';

const [outDir, traceFrom = '8'] = process.argv.slice(2);
if (!outDir) { console.error('usage: build-dev.mjs <outDir>'); process.exit(2); }
process.env.NODE_ENV = 'development';
const { build } = await import('vite');
const client = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../client');
await build({
  configFile: resolve(client, 'vite.config.ts'),
  mode: 'development',
  logLevel: 'warn',
  define: { 'process.env.NODE_ENV': '"development"' },
  build: { outDir: resolve(outDir), emptyOutDir: true, minify: false, sourcemap: false },
  plugins: [{
    name: 'latch-nested-patch',
    enforce: 'pre',
    transform(code, id) {
      if (REACT_DOM_DEV.test(id)) return patchReactDom(code, Number(traceFrom));
      // StrictMode does nothing in production. In development it runs each effect twice, and
      // the second run of the route's fragment read finds the #fragment already consumed.
      if (id.endsWith('/client/src/main.tsx')) return code.replace(/<StrictMode>/g, '<>').replace(/<\/StrictMode>/g, '</>');
      return null;
    },
  }],
});
console.log(`dev build in ${resolve(outDir)}`);
