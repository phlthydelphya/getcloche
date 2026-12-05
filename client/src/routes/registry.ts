export const STATIC_ROUTES = ['/', '/offline'] as const;

// Keep in sync with `reserved` in meet-signal/internal/site/spa.go.
export const RESERVED_SEGMENTS = [
  'api', 'ws', 'healthz', 'assets', 'offline', 'sw.js', 'manifest.webmanifest', 'index.html',
] as const;

export const ROOM_LOCATOR = /^[A-Za-z0-9_-]{1,64}$/;

export function isPublicPage(pathname: string): boolean {
  return /^\/(?:(?:how-it-works|transparency|uses|look-inside)\/?)?$/i.test(pathname);
}

export function isRoomLocator(segment: string): boolean {
  return ROOM_LOCATOR.test(segment) && !(RESERVED_SEGMENTS as readonly string[]).includes(segment);
}
