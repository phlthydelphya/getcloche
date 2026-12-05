import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

export function legacyAssets(): Plugin {
  const file = resolve(__dirname, '../crypto-worker.js');
  return {
    name: 'latch-legacy-assets',
    configureServer(server) {
      server.middlewares.use('/crypto-worker.js', (_req, res) => {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'crypto-worker.js', source: readFileSync(file) });
    },
  };
}
