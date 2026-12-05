// Slice 8 Finding 6 probe: serves one room tab on React's development build, so a
// "Maximum update depth exceeded" names its component. Never part of the shipped build.
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { REACT_DOM_DEV, patchReactDom } from './nested-patch.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = resolve(here, '../../..');

const nestedProbe = {
  name: 'latch-nested-probe',
  setup(build) {
    build.onLoad({ filter: REACT_DOM_DEV }, async (args) => ({ contents: patchReactDom(await readFile(args.path, 'utf8')), loader: 'js' }));
  },
};

export default defineConfig({
  root: here,
  cacheDir: resolve(tmpdir(), 'latch-slice8-burst-vite'),
  resolve: { alias: { '@latch': resolve(repo, 'design') } },
  server: { fs: { allow: [repo] }, host: '127.0.0.1' },
  optimizeDeps: { force: true, esbuildOptions: { plugins: [nestedProbe] } },
  plugins: [react()],
});
