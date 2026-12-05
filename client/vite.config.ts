import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'node:path';
import { legacyAssets } from './vite/legacyAssets';

const api = process.env.LATCH_DEV_API ?? 'http://localhost:18089';

export default defineConfig({
  root: __dirname,
  resolve: { alias: { '@latch': resolve(__dirname, '../design') } },
  server: {
    fs: { allow: [resolve(__dirname, '..')] },
    proxy: { '/api': api, '/ws': { target: api, ws: true } },
  },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  plugins: [
    react(),
    legacyAssets(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      // The PNG icons index.html links that the manifest does not list; favicon-cloche.svg comes in with
      // the svg glob below. scripts/render-icons.cjs draws them all.
      includeAssets: ['favicon-cloche-32.png', 'apple-touch-icon-cloche.png'],
      manifest: {
        name: 'Cloche',
        short_name: 'Cloche',
        start_url: '/',
        display: 'standalone',
        background_color: '#FBF6EE',
        theme_color: '#FBF6EE',
        icons: [
          { src: '/icon-cloche-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-cloche-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-cloche-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg}'],
        // The blur bundle loads only when blur is first turned on (plan Task C4b).
        globIgnores: ['crypto-worker.js', 'vendor/obscura/**'],
        navigateFallback: '/index.html',
        // /beta/ is the beta gate's own page (deploy/beta-gate): it must reach the network.
        // /.well-known/ holds security.txt (RFC 9116), which must arrive as the file itself.
        navigateFallbackDenylist: [/^\/api\//, /^\/api$/, /^\/ws/, /^\/healthz$/, /^\/beta\//, /^\/\.well-known\//, /[?]/],
        runtimeCaching: [],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: false,
      },
    }),
  ],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts'],
  },
});
