import { describe, expect, it } from 'vitest';
import { RESERVED_SEGMENTS, STATIC_ROUTES, isRoomLocator } from './registry';

describe('route registry', () => {
  it('accepts valid room locators', () => {
    expect(isRoomLocator('demo')).toBe(true);
    expect(isRoomLocator('A_b-9')).toBe(true);
    expect(isRoomLocator('a'.repeat(64))).toBe(true);
  });
  it('rejects malformed and over-long locators', () => {
    expect(isRoomLocator('')).toBe(false);
    expect(isRoomLocator('has space')).toBe(false);
    expect(isRoomLocator('a/b')).toBe(false);
    expect(isRoomLocator('a'.repeat(65))).toBe(false);
  });
  it('never treats reserved segments as rooms', () => {
    for (const s of RESERVED_SEGMENTS) expect(isRoomLocator(s)).toBe(false);
  });
  it('lists the static routes', () => {
    expect(STATIC_ROUTES).toEqual(['/', '/offline']);
  });
});
