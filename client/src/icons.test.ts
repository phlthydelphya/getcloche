import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const client = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(client, 'index.html'), 'utf8');
const config = readFileSync(join(client, 'vite.config.ts'), 'utf8');

it('links the favicon, its PNG fallback and the apple-touch-icon, and every one is in public/', () => {
  const links = [...html.matchAll(/<link rel="(icon|apple-touch-icon)" href="\/([^"]+)"/g)].map(m => m[2]);
  expect(links).toEqual(['favicon-cloche-32.png', 'favicon-cloche.svg', 'apple-touch-icon-cloche.png']);
  for (const file of links) expect(existsSync(join(client, 'public', file)), file).toBe(true);
});

it('lists the manifest icons, maskable among them, and every one is in public/', () => {
  const icons = [...config.matchAll(/src: '\/(icon-[a-z0-9-]+\.png)'/g)].map(m => m[1]);
  expect(icons).toEqual(['icon-cloche-192.png', 'icon-cloche-512.png', 'icon-cloche-maskable-512.png']);
  expect(config).toMatch(/icon-cloche-maskable-512\.png', sizes: '512x512', type: 'image\/png', purpose: 'maskable'/);
  for (const file of icons) expect(existsSync(join(client, 'public', file)), file).toBe(true);
});

it('sets the theme colour per colour scheme: the Lines grounds, whipped cream and avocado skin', () => {
  expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#FBF6EE">');
  expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#212A16">');
  expect(config).toContain("background_color: '#FBF6EE'");
  expect(config).toContain("theme_color: '#FBF6EE'");
});

it('draws the favicon from the Lines cloche mark: its dome, plate and knob, on a chocolate disc', () => {
  const mark = readFileSync(join(client, '..', 'design/cloche-ds/marks/cloche.svg'), 'utf8');
  const paths = (svg: string) => [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map(m => m[1]);
  const favicon = readFileSync(join(client, 'public/favicon-cloche.svg'), 'utf8');
  expect(paths(mark)).toHaveLength(3);
  expect(paths(favicon)).toEqual(paths(mark));
  expect(favicon).toContain('<circle cx="12" cy="12" r="12" fill="#2A1E19"/>');
  expect(favicon).toMatch(/stroke="#F28C38"/);
  expect(favicon).not.toMatch(/#D4B89A|#CA8573|#52695A/);
});

// Owner, 2026-12-04: the favicon still showed the arch, from a service worker's precache and the
// browser's favicon cache, both keyed by URL. The arch's file names must never come back.
it('names every icon after the cloche, so no cache keyed on an old URL can show the arch', () => {
  for (const old of ['favicon.svg', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
    expect(existsSync(join(client, 'public', old)), old).toBe(false);
    expect(html + config).not.toContain(`/${old}`);
  }
});
